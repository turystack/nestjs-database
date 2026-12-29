import { createHash } from 'node:crypto'

import { generateId, isId } from '@turystack/fields/id'
import { maxCursorLength, resolveDateRange } from '@turystack/query-dsl'

import {
	CREATED_BY_COLUMN,
	UPDATED_BY_COLUMN,
	withAuditActor,
} from '@/audit.context.js'
import {
	IS_TEST_COLUMN,
	isInTestContext,
	reachableMark,
	refuseTestMarker,
	withTestMarker,
} from '@/test-context.js'
import { withoutUndefined } from '@/write-data.js'

import type {
	DynamoPage,
	SortCondition,
} from '@/dynamodb/dynamodb.repository.types.js'
import type { DynamoHandle } from '@/dynamodb/dynamodb.transaction.js'
import { ownIdAttributeOf } from '@/dynamodb/schema-builder.dynamodb.js'
import type {
	DynamoAttributeType,
	DynamoTable,
} from '@/dynamodb/schema-builder.types.dynamodb.js'
import { entityTracker, trackLoaded } from '@/repository/entity-tracking.js'
import {
	DatabaseCursorError,
	DatabaseDuplicateKeyError,
	DatabaseStaleRecordError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'

const DEFAULT_LIMIT = 25

/**
 * The attribute the repository keeps as an item's version, the twin of the
 * PostgreSQL `updated_at` column. Declared as a `number` it holds epoch
 * milliseconds; as a `string`, a `toISOString()` instant. Any other type, or
 * no declaration, leaves the table without a version.
 *
 * Kept here rather than imported from `updated-at.ts`, which loads Drizzle —
 * an application on DynamoDB alone does not have it.
 */
const UPDATED_AT_ATTRIBUTE = 'updated_at'

type VersionType = 'number' | 'string'

function versionValue(
	milliseconds: number,
	type: VersionType,
): number | string {
	return type === 'number' ? milliseconds : new Date(milliseconds).toISOString()
}

/**
 * The version an entity was loaded with, as the item stores it: an entity
 * that turned the attribute into a `Date` is compared by the value its type
 * writes. Anything else is no version, and the write is last-writer-wins.
 */
function storedVersion(
	value: unknown,
	type: VersionType,
): number | string | undefined {
	if (value instanceof Date) {
		const time = value.getTime()

		return Number.isNaN(time) ? undefined : versionValue(time, type)
	}

	if (typeof value === 'number' || typeof value === 'string') {
		return value
	}

	return undefined
}

/**
 * The version `update(entity)` writes: the clock, and at least one
 * millisecond past the version it is conditioned on — so, the condition
 * holding, the item's version strictly increases and `(key, updated_at)`
 * names exactly one write. DynamoDB has no `greatest()` in an update
 * expression, so it is taken here, from the version read; the condition is
 * what makes it the version the item held.
 */
function nextVersion(
	loaded: number | string | undefined,
	type: VersionType,
): number | string {
	const now = Date.now()
	const previous =
		typeof loaded === 'number'
			? loaded
			: typeof loaded === 'string'
				? Date.parse(loaded)
				: Number.NaN
	const next = Number.isFinite(previous)
		? Math.max(now, Math.floor(previous) + 1)
		: now

	return versionValue(next, type)
}

/** A stored version as `nextVersion` reads it: a number or a string, or none. */
function asVersion(value: unknown): number | string | undefined {
	return typeof value === 'number' || typeof value === 'string'
		? value
		: undefined
}

/**
 * The version `update(entity)` conditions on: the attribute exactly as the
 * item stored it when the entity was hydrated, so an entity that turned it
 * into a `Date` is not compared by a re-serialization — an item written in
 * another ISO form (`+00:00`, no milliseconds) would never equal its
 * `toISOString()`. The raw value is taken only while it is still the one the
 * entity's snapshot holds; otherwise the snapshot's value, in the form the
 * table writes.
 */
function loadedVersion(
	raw: unknown,
	persisted: unknown,
	type: VersionType,
): number | string | undefined {
	const stored = asVersion(raw)

	if (stored !== undefined) {
		const same =
			persisted instanceof Date
				? (typeof stored === 'number' ? stored : Date.parse(stored)) ===
					persisted.getTime()
				: persisted === stored

		if (same) {
			return stored
		}
	}

	return storedVersion(persisted, type)
}

/**
 * The version attribute each hydrated entity was built from, as the item
 * held it — what `update(entity)` conditions on. Keyed by the entity, so it
 * goes when the entity does.
 */
const hydratedVersions = new WeakMap<object, unknown>()

/**
 * How many times a write that moves the version reads it again after the
 * engine refused its condition — another write landed in between. Each
 * retry is one consistent read and one write; past the last the write
 * gives up with `DatabaseStaleRecordError` rather than loop under
 * contention.
 */
const VERSION_RETRIES = 5

function isConditionRefusal(error: unknown): boolean {
	return (
		(
			error as
				| {
						name?: string
				  }
				| undefined
		)?.name === 'ConditionalCheckFailedException'
	)
}

/** The parts of one `UpdateItem`, before they are joined into its input. */
type UpdateParts = {
	condition?: string
	key: Record<string, unknown>
	names: Record<string, string>
	removes: string[]
	sets: string[]
	values: Record<string, unknown>
}

const BATCH_WRITE_MAX = 25
/** The least a page reads on by, where test items may be left out. */
const READ_ON_MIN = 100
const BATCH_GET_MAX = 100

/**
 * How long a batch keeps resending what the engine left unprocessed.
 *
 * DynamoDB answers a throttled batch with success and a list of what it did
 * not do. Resending at once only meets the same throttle, so the wait doubles
 * — with full jitter, so concurrent callers do not retry in lockstep — and
 * stops at a deadline rather than looping on a table that stays throttled.
 * The deadline is per batch call (100 keys or 25 writes), not per method call.
 */
const BATCH_BACKOFF_BASE_MILLISECONDS = 50
const BATCH_BACKOFF_CAP_MILLISECONDS = 2_000
const BATCH_DEADLINE_MILLISECONDS = 30_000

type Row = Record<string, unknown>

function sortExpression(condition: SortCondition, values: Row): string {
	if ('beginsWith' in condition) {
		values[':sort'] = condition.beginsWith
		return `begins_with(#sort, :sort)`
	}

	if ('between' in condition) {
		values[':sortFrom'] = condition.between[0]
		values[':sortTo'] = condition.between[1]
		return `#sort BETWEEN :sortFrom AND :sortTo`
	}

	const [operator, value] = Object.entries(condition)[0] as [
		string,
		number | string,
	]
	const symbols: Record<string, string> = {
		equal: '=',
		greaterThan: '>',
		greaterThanOrEqual: '>=',
		lessThan: '<',
		lessThanOrEqual: '<=',
	}

	values[':sort'] = value

	return `#sort ${symbols[operator] ?? '='} :sort`
}

/**
 * Keeps one entry per item key: the last value, at the first position.
 *
 * A batch that names the same key twice is refused whole by the engine
 * (`ValidationException`), and a transaction likewise — so a repeated key is
 * collapsed here instead of failing the call.
 */
function uniqueBy<T>(items: T[], keyOf: (item: T) => string): T[] {
	return [
		...new Map(
			items.map((item) => [
				keyOf(item),
				item,
			]),
		).values(),
	]
}

function chunk<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = []

	for (let index = 0; index < items.length; index += size) {
		chunks.push(items.slice(index, index + size))
	}

	return chunks
}

/** Items still waiting in an unprocessed map, whatever the request shape. */
function pending(unprocessed: Record<string, unknown> | undefined): number {
	return Object.values(unprocessed ?? {}).reduce<number>((total, request) => {
		const isItemList = Array.isArray(request)

		if (isItemList) {
			return total + request.length
		}

		const keys =
			(
				request as {
					Keys?: unknown[]
				}
			).Keys ?? []

		return total + keys.length
	}, 0)
}

/**
 * Sends one batch, then whatever the engine hands back as unprocessed, until
 * nothing is left.
 *
 * `send` returns the unprocessed half of its reply: `UnprocessedItems` for a
 * write, `UnprocessedKeys` for a read — the same shape as the request, which
 * is what lets the reply be sent straight back.
 */
async function drainBatch(
	table: string,
	kind: 'read' | 'write',
	requestItems: Record<string, unknown>,
	send: (
		requestItems: Record<string, unknown>,
	) => Promise<Record<string, unknown> | undefined>,
): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MILLISECONDS
	let remaining: Record<string, unknown> | undefined = requestItems

	for (let attempt = 0; pending(remaining) > 0; attempt += 1) {
		if (attempt > 0) {
			const isPastDeadline = Date.now() >= deadline

			if (isPastDeadline) {
				throw new Error(
					`[DynamoRepository] ${pending(remaining)} items on "${table}" were still unprocessed after ${BATCH_DEADLINE_MILLISECONDS / 1000}s of retries — the table is throttling${kind === 'write' ? '; what was processed before this stays written' : ''}`,
				)
			}

			const ceiling = Math.min(
				BATCH_BACKOFF_CAP_MILLISECONDS,
				BATCH_BACKOFF_BASE_MILLISECONDS * 2 ** (attempt - 1),
			)

			// Never past the deadline: a wait that ends after it would only add
			// latency to the error the next check is about to throw.
			const wait = Math.min(Math.random() * ceiling, deadline - Date.now())

			await new Promise((resolve) => setTimeout(resolve, wait))
		}

		remaining = await send(remaining as Record<string, unknown>)
	}
}

type PageSignature = {
	direction: 'asc' | 'desc'
	/** The filter, as sent: a resume key outside it is an engine error. */
	filter: string
	index: string | null
	/** The partition: a resume key from another one is an engine error. */
	partition: number | string
	table: string
}

function invalidPageCursor(detail?: string): DatabaseCursorError {
	return new DatabaseCursorError(
		'database.invalid_cursor',
		`cursor is not a cursor this table issued${detail ? ` (${detail})` : ''}`,
	)
}

/**
 * The refusal a read from a cursor met, as the caller's mistake — or
 * `undefined` when it was not one.
 *
 * A cursor's key is checked for shape and type before it is sent, but not
 * against the key condition: a sort value outside the filtered range carries
 * a valid digest and still reaches the engine, which answers with a
 * `ValidationException`. A read from a cursor carries the cursor's key, so
 * that refusal is a bad cursor, not a broken server. Any other failure — a
 * throttle, a missing table — is left as it is.
 */
function cursorRefusal(error: unknown): DatabaseCursorError | undefined {
	const failure = error as {
		message?: unknown
		name?: unknown
	}

	if (failure?.name !== 'ValidationException') {
		return undefined
	}

	return Object.assign(
		invalidPageCursor(
			`the engine refused its key: ${String(failure.message ?? '')}`,
		),
		{
			cause: error,
		},
	)
}

/** Whether a decoded key value is of the attribute's declared type. */
function matchesDeclaredType(
	value: unknown,
	type: DynamoAttributeType | undefined,
): boolean {
	switch (type) {
		case 'string':
			return typeof value === 'string'
		case 'number': {
			if (typeof value !== 'number') {
				return false
			}

			const isFiniteNumber = Number.isFinite(value)

			return isFiniteNumber
		}
		default:
			// A binary key does not survive JSON, and nothing else may key an
			// item: a cursor naming one is not one this table issued.
			return false
	}
}

/**
 * What a cursor was issued for, as a fixed-length digest.
 *
 * The cursor only has to be checked against the request it comes back with,
 * never read on its own, so it carries no copy of the partition or the
 * filter — both are the caller's to size, and a copy of each would let them
 * push the cursor past query-dsl's cap. A digest of all five is the same
 * check at 43 characters.
 */
function signatureDigest(signature: PageSignature): string {
	return createHash('sha256')
		.update(
			JSON.stringify([
				signature.table,
				signature.index,
				signature.direction,
				signature.partition,
				signature.filter,
			]),
		)
		.digest('base64url')
}

/**
 * A page cursor: the resume key, plus a digest of what it was issued for.
 *
 * The resume key is only meaningful on the table, index, order, partition
 * and filter it came from; replayed elsewhere it resumes at an unrelated
 * item. So the digest travels with it and is checked on the way back.
 *
 * The key leaves out the partition attribute of the path read: every item a
 * Query returns holds the partition it was asked for, so the request puts it
 * back. What stays is the sort key, and on an index the table's own key —
 * DynamoDB bounds those (1024 bytes a sort key, 2048 a partition key), but
 * not under the cap once an index adds a table key to the index sort key.
 * Such a cursor is refused here, before it is handed out, rather than
 * issued and then rejected by the query schema it would come back through.
 */
function encodePageCursor(
	key: Row,
	signature: PageSignature,
	partitionAttribute: string,
): string {
	const { [partitionAttribute]: _, ...rest } = key
	const cursor = Buffer.from(
		JSON.stringify({
			key: rest,
			signature: signatureDigest(signature),
			version: 1,
		}),
		'utf8',
	).toString('base64url')

	if (cursor.length > maxCursorLength) {
		throw new Error(
			`[DynamoRepository] the resume key of an item on "${signature.index ?? signature.table}" encodes to ${cursor.length} characters, past the ${maxCursorLength} a cursor may have — keep its key attributes shorter`,
		)
	}

	return cursor
}

/**
 * A cursor with no resume key: read from the far end of the path, in the
 * direction it is walked.
 *
 * It is what an empty page hands back to turn around with. A resume key is
 * exclusive — the engine has no "from this item, inclusive" — so handing back
 * the key the empty page was read from would return one item short and one
 * item early: the item it names is the last of the page the caller came from,
 * and nothing lies past it. With nothing past it, "the items up to it" and
 * "the items at the end of the path" are the same items, and the end needs
 * no key.
 */
function encodeEdgeCursor(signature: PageSignature): string {
	return Buffer.from(
		JSON.stringify({
			edge: 1,
			signature: signatureDigest(signature),
			version: 1,
		}),
		'utf8',
	).toString('base64url')
}

/**
 * The resume key back, checked against what issued it and against the shape
 * it must have: exactly `attributes` but the path's partition, each of the
 * type the table declares for it. Anything else would reach the engine as a
 * `ValidationException` — a server error for what is the caller's mistake.
 * The partition comes back from the request. An edge cursor comes back with
 * no key.
 */
function decodePageCursor(
	cursor: string,
	signature: PageSignature,
	attributes: string[],
	partitionAttribute: string,
	types: Record<
		string,
		{
			__type: DynamoAttributeType
		}
	>,
): {
	edge: boolean
	key?: Row
} {
	let payload: {
		edge?: unknown
		key?: unknown
		signature?: unknown
		version?: unknown
	}

	try {
		payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
	} catch {
		throw invalidPageCursor()
	}

	const edge = payload?.edge === 1 && payload.key === undefined

	if (payload?.version !== 1 || (payload.edge !== undefined && !edge)) {
		throw invalidPageCursor()
	}

	if (!edge) {
		if (typeof payload.key !== 'object' || payload.key === null) {
			throw invalidPageCursor()
		}

		const isKeyArray = Array.isArray(payload.key)

		if (isKeyArray) {
			throw invalidPageCursor()
		}
	}

	const expectedDigest = signatureDigest(signature)

	if (payload.signature !== expectedDigest) {
		throw new DatabaseCursorError(
			'database.cursor_sort_mismatch',
			'cursor was issued for another table, index, order, partition or filter',
		)
	}

	if (edge) {
		return {
			edge,
		}
	}

	const key = payload.key as Row
	const names = Object.keys(key).sort()

	const carriedNames = names.join(',')
	const expectedNames = attributes
		.filter((name) => name !== partitionAttribute)
		.sort()
		.join(',')

	if (carriedNames !== expectedNames) {
		throw invalidPageCursor()
	}

	const isEveryValueTyped = names.every((name) =>
		matchesDeclaredType(key[name], types[name]?.__type),
	)

	if (!isEveryValueTyped) {
		throw invalidPageCursor()
	}

	return {
		edge,
		key: {
			...key,
			[partitionAttribute]: signature.partition,
		},
	}
}

type KeyBounds = {
	greaterThan?: number | string
	greaterThanOrEqual?: number | string
	lessThan?: number | string
	lessThanOrEqual?: number | string
}

const ISO_STEP_MILLISECONDS = 1

/**
 * A query-dsl `Range` or `DateRange` on the sort key, as a key condition.
 *
 * A key condition holds one comparison or one inclusive `BETWEEN`. Dates
 * resolve to instants and compare as `toISOString()` text, which orders like
 * time only when the sort key is stored in that exact form — so an exclusive
 * bound becomes the inclusive one a millisecond inside it, and every date
 * range fits. A number range with both ends must have both inclusive
 * (`>=10;<=20`): a number has no "one step inside", so `>=10;<20` is refused.
 */
function sortKeyCondition(
	sortKey: string | undefined,
	filter: Record<string, unknown> | undefined,
	context: {
		now: Date
		timeZone: string
	},
): SortCondition | undefined {
	const entries = Object.entries(filter ?? {}).filter(
		([, value]) => value !== undefined,
	)

	if (entries.length === 0) {
		return undefined
	}

	const [field, value] = entries[0] as [
		string,
		{
			operator: string
		} & Record<string, unknown>,
	]

	if (entries.length > 1 || field !== sortKey) {
		throw new Error(
			`[DynamoRepository] findPage filters the sort key of the path it reads ("${sortKey ?? 'none'}") and nothing else — got ${entries.map(([name]) => `"${name}"`).join(', ')}`,
		)
	}

	const isDate = [
		value.value,
		value.greaterThan,
		value.greaterThanOrEqual,
		value.lessThan,
		value.lessThanOrEqual,
	].some((bound) => typeof bound === 'object' && bound !== null)

	if (value.operator !== 'equal' && value.operator !== 'range') {
		throw new Error(
			`[DynamoRepository] filter "${value.operator}" on the sort key has no key condition`,
		)
	}

	if (!isDate) {
		if (value.operator === 'equal') {
			return {
				equal: value.value as number,
			}
		}

		return boundsCondition(value as KeyBounds, false)
	}

	const resolved = resolveDateRange(value as never, context)

	if (resolved.operator !== 'range') {
		throw new Error(
			`[DynamoRepository] "${resolved.operator}" on the sort key has no key condition — every item in the path has one`,
		)
	}

	const bounds: KeyBounds = {}

	if (resolved.greaterThan) {
		bounds.greaterThanOrEqual = new Date(
			resolved.greaterThan.getTime() + ISO_STEP_MILLISECONDS,
		).toISOString()
	}
	if (resolved.greaterThanOrEqual) {
		bounds.greaterThanOrEqual = resolved.greaterThanOrEqual.toISOString()
	}
	if (resolved.lessThan) {
		bounds.lessThanOrEqual = new Date(
			resolved.lessThan.getTime() - ISO_STEP_MILLISECONDS,
		).toISOString()
	}
	if (resolved.lessThanOrEqual) {
		bounds.lessThanOrEqual = resolved.lessThanOrEqual.toISOString()
	}

	return boundsCondition(bounds, true)
}

function boundsCondition(bounds: KeyBounds, dates: boolean): SortCondition {
	const lower = bounds.greaterThan ?? bounds.greaterThanOrEqual
	const upper = bounds.lessThan ?? bounds.lessThanOrEqual

	if (lower !== undefined && upper !== undefined) {
		if (
			bounds.greaterThanOrEqual === undefined ||
			bounds.lessThanOrEqual === undefined
		) {
			throw new Error(
				`[DynamoRepository] a ${dates ? 'date' : 'number'} range on the sort key with an exclusive end has no key condition — a key condition is one comparison or an inclusive BETWEEN`,
			)
		}

		return {
			between: [
				bounds.greaterThanOrEqual,
				bounds.lessThanOrEqual,
			],
		}
	}

	// Only the four bound keys: the query-dsl value also carries `operator`.
	const [operator, bound] = (
		[
			'greaterThan',
			'greaterThanOrEqual',
			'lessThan',
			'lessThanOrEqual',
		] as const
	)
		.filter((key) => bounds[key] !== undefined)
		.map((key) => [
			key,
			bounds[key],
		])[0] as [
		keyof KeyBounds,
		number | string,
	]

	return {
		[operator]: bound,
	} as SortCondition
}

/**
 * A table on DynamoDB.
 *
 * Every read goes through a declared key path and every write addresses one
 * item, because those are the two things the engine does well. What it would
 * only fake — a relational read, a write by predicate, a table-wide count — is
 * absent from the type rather than present and expensive.
 */
/**
 * DynamoDB has no row lock: an item read inside a transaction is not held,
 * and the write is only sent at commit. A `lock` that reached a read around
 * the type is refused rather than read without one — a condition on the
 * write, or `@turystack/nestjs-lock`, is what serializes here.
 */
function refuseRowLock(method: string, input: object): void {
	if ('lock' in input) {
		throw new Error(
			`[DynamoRepository] ${method} cannot take a lock: DynamoDB has no row lock — guard the write with a condition, or serialize with @turystack/nestjs-lock`,
		)
	}
}

/**
 * A reader filters rows by a predicate, and a DynamoDB read is a key path:
 * the filter would be paid for after the read. A `reader` that reached a call
 * around the type is refused rather than ignored — ignoring it would hand
 * back rows the caller believed filtered. Scope the key path instead (the
 * organization in the partition).
 */
function refuseReader(method: string, input: object): void {
	if ('reader' in input) {
		throw new Error(
			`[DynamoRepository] ${method} cannot take a reader: DynamoDB tables declare no readers — a read here is a key path, so scope it by its partition instead`,
		)
	}
}

export class DynamoRepository {
	/** Where the table keeps its own id, when it declares `t.id(prefix)`. */
	private readonly _ownId?: {
		attribute: string
		prefix: string
	}
	private readonly _entity?: new (
		row: Row,
	) => object

	constructor(
		private readonly _getHandle: () => DynamoHandle,
		private readonly _table: DynamoTable,
		registration: {
			entity?: new (row: never) => object
			readers?: unknown
			softDelete?: string
		} = {},
	) {
		if (registration.readers) {
			throw new Error(
				`[DynamoRepository] table "${_table.name}" registered readers, which DynamoDB tables do not support — a reader filters by predicate, and a read here is a key path; scope it by its partition instead`,
			)
		}

		if (registration.softDelete) {
			throw new Error(
				`[DynamoRepository] table "${_table.name}" registered softDelete, which DynamoDB tables do not support — a filter here is paid for after the read, so removed items would still cost every query`,
			)
		}

		this._entity = registration.entity as typeof this._entity
		this._ownId = ownIdAttributeOf(_table)
	}

	async findById(key: Row): Promise<Row | undefined> {
		const item = await this._get(key)

		return item && this._reaches(item, 'read') ? this.toEntity(item) : undefined
	}

	async findByIdOrThrow(key: Row, error: Error | (() => Error)): Promise<Row> {
		const found = await this.findById(key)

		if (!found) {
			throw typeof error === 'function' ? error() : error
		}

		return found
	}

	async findManyByKeys(keys: Row[]): Promise<Row[]> {
		return (await this._getMany(keys))
			.filter((item) => this._reaches(item, 'read'))
			.map((item) => this.toEntity(item))
	}

	private async _getMany(
		keys: Row[],
		options: {
			isConsistent?: boolean
		} = {},
	): Promise<Row[]> {
		const handle = this._getHandle()
		const table = this._tableName(handle)
		const found: Row[] = []
		const unique = uniqueBy(keys, (key) => this._keyString(key))

		for (const batch of chunk(unique, BATCH_GET_MAX)) {
			await drainBatch(
				table,
				'read',
				{
					[table]: {
						...(options.isConsistent && {
							ConsistentRead: true,
						}),
						Keys: batch,
					},
				},
				async (requestItems) => {
					const result = await handle.client.send(
						new handle.sdk.BatchGetCommand({
							RequestItems: requestItems,
						}),
					)
					const responses = result.Responses as
						| Record<string, Row[]>
						| undefined

					found.push(...(responses?.[table] ?? []))

					return result.UnprocessedKeys as Record<string, unknown> | undefined
				},
			)
		}

		return found
	}

	async exists(key: Row): Promise<boolean> {
		const item = await this._get(key)

		return item !== undefined && this._reaches(item, 'read')
	}

	/**
	 * One page of a key path, in the engine's own terms.
	 *
	 * The cursor is the same envelope `findPage` hands out — the resume key
	 * without the partition, plus a digest of the table, index, order,
	 * partition and sort condition it was issued for — so it is bounded by
	 * query-dsl's cap and checked on the way back, never sent to the engine
	 * as the caller wrote it. The digest is over `query:` and the sort
	 * condition, so a `findPage` cursor is not one this method issued.
	 */
	async query(input: {
		cursor?: string
		direction?: 'asc' | 'desc'
		index?: string
		limit?: number
		partition: number | string
		sort?: SortCondition
	}): Promise<DynamoPage<Row>> {
		refuseRowLock('query', input)
		refuseReader('query', input)

		const handle = this._getHandle()
		const limit = input.limit ?? DEFAULT_LIMIT
		const signature: PageSignature = {
			direction: input.direction ?? 'asc',
			filter: `query:${JSON.stringify(input.sort ?? null)}`,
			index: input.index ?? null,
			partition: input.partition,
			table: this._table.name,
		}
		const partitionAttribute = this._keyFor(input.index).partition
		const decoded = input.cursor
			? decodePageCursor(
					input.cursor,
					signature,
					this._resumeAttributes(input.index),
					partitionAttribute,
					this._table.attributes,
				)
			: undefined

		// This method never issues an edge cursor: one that comes back is
		// forged from a digest it did issue.
		if (decoded?.edge) {
			throw invalidPageCursor()
		}

		const result = await this._queryFromCursor(
			handle,
			{
				...this._readable(this._keyCondition(input)),
				...(decoded?.key
					? {
							ExclusiveStartKey: decoded.key,
						}
					: {}),
				...(input.index
					? {
							IndexName: input.index,
						}
					: {}),
				Limit: limit,
				ScanIndexForward: input.direction !== 'desc',
				TableName: this._tableName(handle),
			},
			decoded?.key !== undefined,
		)

		const last = result.LastEvaluatedKey as Row | undefined

		return {
			has_more: last !== undefined,
			items: ((result.Items ?? []) as Row[]).map((item) => this.toEntity(item)),
			...(last
				? {
						next_cursor: encodePageCursor(last, signature, partitionAttribute),
					}
				: {}),
		}
	}

	/**
	 * One page in query-dsl's envelope, cursor mode only.
	 *
	 * There is no page mode because there is no honest `total_items` here —
	 * counting a partition walks it. `filter` reaches the sort key of the path
	 * read and nothing else, translated into the key condition; anything a key
	 * condition cannot express is refused rather than turned into a filter
	 * expression, which would be paid for after the read.
	 */
	async findPage(input: {
		direction?: 'asc' | 'desc'
		filter?: Record<string, unknown>
		index?: string
		now?: Date
		pagination: {
			cursor?: {
				direction: 'next' | 'previous'
				value: string
			}
			limit: number
			mode: string
		}
		partition: number | string
		timeZone?: string
	}): Promise<{
		data: Row[]
		meta: Record<string, unknown>
	}> {
		refuseRowLock('findPage', input)
		refuseReader('findPage', input)

		const { pagination } = input

		if (pagination.mode !== 'cursor') {
			throw new Error(
				`[DynamoRepository] findPage pages by cursor only — "${pagination.mode}" mode would need a count of the partition, which this engine can only get by reading all of it`,
			)
		}

		const handle = this._getHandle()
		const direction = input.direction ?? 'asc'
		const reverse = pagination.cursor?.direction === 'previous'
		const signature: PageSignature = {
			direction: direction,
			filter: JSON.stringify(input.filter ?? {}),
			index: input.index ?? null,
			partition: input.partition,
			table: this._table.name,
		}
		const partitionAttribute = this._keyFor(input.index).partition
		const decoded = pagination.cursor
			? decodePageCursor(
					pagination.cursor.value,
					signature,
					this._resumeAttributes(input.index),
					partitionAttribute,
					this._table.attributes,
				)
			: undefined
		const boundary = decoded?.key
		const edge = decoded?.edge ?? false
		const sort = sortKeyCondition(
			this._keyFor(input.index).sort,
			input.filter,
			{
				now: input.now ?? new Date(),
				timeZone: input.timeZone ?? 'UTC',
			},
		)

		// One item past the page says whether another follows. A read returns
		// fewer than `Limit` when it stops at 1 MB or when test items were left
		// out, and says so with a `LastEvaluatedKey`. Reading on from it until the
		// page is full or the path ends is what keeps a large item, or a run of
		// test ones, from ending the listing early.
		const fetched: Row[] = []
		const readOn = this._skipsTestItems() ? READ_ON_MIN : 1
		let limit = pagination.limit + 1
		let startKey: Row | undefined = boundary

		do {
			// Only the first read carries the cursor's key; every later one
			// resumes from a key the engine itself handed back.
			const result = await this._queryFromCursor(
				handle,
				{
					...this._readable(
						this._keyCondition({
							index: input.index,
							partition: input.partition,
							sort,
						}),
					),
					...(startKey
						? {
								ExclusiveStartKey: startKey,
							}
						: {}),
					...(input.index
						? {
								IndexName: input.index,
							}
						: {}),
					Limit: limit,
					ScanIndexForward: (direction === 'asc') !== reverse,
					TableName: this._tableName(handle),
				},
				startKey !== undefined && startKey === boundary,
			)

			fetched.push(...((result.Items ?? []) as Row[]))
			startKey = result.LastEvaluatedKey as Row | undefined
			// `Limit` counts the items left out too: past the first read, a small
			// one would cost a request per test item.
			limit = Math.max(readOn, pagination.limit + 1 - fetched.length)
		} while (startKey && fetched.length <= pagination.limit)

		const more = fetched.length > pagination.limit
		const items = fetched.slice(0, pagination.limit)

		if (reverse) {
			items.reverse()
		}

		const cursorOf = (item: Row | undefined) =>
			item
				? encodePageCursor(
						this._resumeKey(item, input.index),
						signature,
						partitionAttribute,
					)
				: undefined
		// An empty page from a cursor hands back an edge cursor the other way,
		// so the caller turns around onto exactly the page it came from — see
		// `encodeEdgeCursor`. A page read from an edge is the end of the walk
		// on that side: the empty page said nothing lies there.
		const turn = encodeEdgeCursor(signature)
		const next = reverse
			? edge
				? undefined
				: (cursorOf(items[items.length - 1]) ?? turn)
			: more
				? cursorOf(items[items.length - 1])
				: undefined
		const previous = reverse
			? more
				? cursorOf(items[0])
				: undefined
			: boundary
				? (cursorOf(items[0]) ?? turn)
				: undefined

		return {
			data: items.map((item) => this.toEntity(item)),
			meta: {
				has_more: next !== undefined,
				limit: pagination.limit,
				mode: 'cursor',
				...(next
					? {
							next_cursor: next,
						}
					: {}),
				...(previous
					? {
							previous_cursor: previous,
						}
					: {}),
			},
		}
	}

	async count(input: {
		index?: string
		partition: number | string
		sort?: SortCondition
	}): Promise<number> {
		refuseReader('count', input)

		const handle = this._getHandle()
		const result = await handle.client.send(
			new handle.sdk.QueryCommand({
				...this._readable(this._keyCondition(input)),
				...(input.index
					? {
							IndexName: input.index,
						}
					: {}),
				Select: 'COUNT',
				TableName: this._tableName(handle),
			}),
		)

		return (result.Count as number | undefined) ?? 0
	}

	/**
	 * Writes an item that must not exist yet.
	 *
	 * The condition is on the partition key: an item with this full key either
	 * has it or does not exist, so `attribute_not_exists` on it is how the
	 * engine says "new key". A duplicate is a `ConflictError`, not an overwrite
	 * — overwriting is `upsert`. Inside a transaction the condition travels
	 * with the buffered put, and a duplicate cancels the whole batch.
	 */
	async insert(data: Row): Promise<Row> {
		const item = this._stampInsert(data)

		try {
			return this.toEntity(
				await this._put(item, {
					ConditionExpression: 'attribute_not_exists(#partition)',
					ExpressionAttributeNames: {
						'#partition': this._table.key.partition,
					},
				}),
			)
		} catch (error) {
			if (
				(
					error as {
						name?: string
					}
				).name === 'ConditionalCheckFailedException'
			) {
				throw new DatabaseDuplicateKeyError(this._table.name, this._keyOf(item))
			}

			throw error
		}
	}

	/**
	 * Writes the item whether its key exists or not, as one `UpdateItem`.
	 *
	 * A put would also be one call, and would hand `created_by` to whoever
	 * overwrote the item last. An update can write one attribute only when it
	 * is absent (`if_not_exists`), so the item keeps who created it and
	 * `updated_by` names who wrote it last — on the first write too, since one
	 * expression cannot tell the two apart. Every other declared attribute is
	 * replaced, as a put would: set when the data has it, removed when not.
	 * A `created_by` the caller passes is written as given. `is_test` is kept
	 * the same way, always: the first write's test context decides it, and an
	 * upsert from outside a test run never unmarks a test item.
	 *
	 * A declared `updated_at` moves strictly past the stored one, as on every
	 * other update — see `_sendVersioned`. A caller's `updated_at` is written
	 * only when the key is new (an import keeps its history) and restamped
	 * over an existing item, as a PostgreSQL upsert's conflict set does.
	 * Inside a transaction the version is read first (one consistent read)
	 * and the queued update is conditioned on it, so a write that lands in
	 * between cancels the batch instead of being overwritten by an older
	 * version.
	 */
	async upsert(data: Row): Promise<Row> {
		const handle = this._getHandle()
		const item = this._stamp(this._stampInsert(data), UPDATED_BY_COLUMN)
		const key = this._keyOf(item)
		const type = this._versionType()
		const given = type ? asVersion(data[UPDATED_AT_ATTRIBUTE]) : undefined
		const kept = new Set(
			[
				data[CREATED_BY_COLUMN] === undefined ? CREATED_BY_COLUMN : '',
				this._table.attributes[IS_TEST_COLUMN] ? IS_TEST_COLUMN : '',
			].filter(Boolean),
		)
		const names: Record<string, string> = {}
		const values: Row = {}
		const sets: string[] = []
		const removes: string[] = []

		for (const attribute of new Set([
			...Object.keys(this._table.attributes),
			...Object.keys(item),
		])) {
			const value = item[attribute]
			const index = Object.keys(names).length

			// The version is added by whichever write sends it — it depends on
			// what the item holds.
			if (
				attribute in key ||
				(value === undefined && kept.has(attribute)) ||
				(type && attribute === UPDATED_AT_ATTRIBUTE)
			) {
				continue
			}

			names[`#a${index}`] = attribute

			if (value === undefined) {
				removes.push(`#a${index}`)
				continue
			}

			values[`:v${index}`] = value
			sets.push(
				kept.has(attribute)
					? `#a${index} = if_not_exists(#a${index}, :v${index})`
					: `#a${index} = :v${index}`,
			)
		}

		const parts: UpdateParts = {
			key,
			names,
			removes,
			sets,
			values,
		}

		if (!type) {
			// Inside a transaction there is nothing to read back until the
			// flush: the item is what was sent, `created_by` as if it were new.
			if (handle.enqueue) {
				handle.enqueue({
					Update: this._updateInput(handle, parts),
				})

				return this.toEntity(item)
			}

			return this.toEntity((await this._sendUpdate(handle, parts)) ?? item)
		}

		if (handle.enqueue) {
			const current = await this._get(key, true)
			const version = current
				? nextVersion(asVersion(current[UPDATED_AT_ATTRIBUTE]), type)
				: (given ?? versionValue(Date.now(), type))

			handle.enqueue({
				Update: this._updateInput(
					handle,
					this._versionedParts(
						parts,
						version,
						this._versionGuard(current, current?.[UPDATED_AT_ATTRIBUTE]),
					),
				),
			})

			return this.toEntity({
				...item,
				[UPDATED_AT_ATTRIBUTE]: version,
			})
		}

		return this.toEntity(
			await this._sendVersioned(handle, type, parts, {
				given,
			}),
		)
	}

	/**
	 * Twenty-five per `BatchWriteItem`. A batch write takes no condition, so
	 * unlike `insert` this overwrites an item that already exists — it is the
	 * bulk path for seeds and imports, not a uniqueness check.
	 */
	async insertMany(rows: Row[]): Promise<Row[]> {
		const handle = this._getHandle()
		const data = uniqueBy(
			rows.map((row) => this._stampInsert(row)),
			(item) => this._keyString(item),
		)

		if (handle.enqueue) {
			for (const item of data) {
				handle.enqueue({
					Put: {
						Item: item,
						TableName: this._tableName(handle),
					},
				})
			}

			return data.map((item) => this.toEntity(item))
		}

		await this._batchWrite(
			handle,
			data.map((item) => ({
				PutRequest: {
					Item: item,
				},
			})),
		)

		return data.map((item) => this.toEntity(item))
	}

	async updateById(key: Row, data: Row): Promise<Row> {
		const handle = this._getHandle()

		if (handle.enqueue) {
			throw new Error(
				'[DynamoRepository] updateById cannot run inside @Transactional: the write is only sent at commit, so there is no resulting item to return. Use insert/upsert, or move the update outside the transaction.',
			)
		}

		refuseTestMarker(data, this._table.attributes, this._table.name)

		const stamped: Row = this._stamp(data, UPDATED_BY_COLUMN)

		if (Object.keys(stamped).length === 0) {
			throw new Error(
				'[DynamoRepository] updateById needs at least one attribute',
			)
		}

		const type = this._versionType()

		// As on PostgreSQL: the repository stamps the version on every update,
		// and a value set by hand could move it backwards — or back onto one
		// an entity was loaded at, which would then pass its condition.
		if (type && stamped[UPDATED_AT_ATTRIBUTE] !== undefined) {
			throw new Error(
				`[DynamoRepository] "${this._table.name}" got an ${UPDATED_AT_ATTRIBUTE} to write — the repository stamps it on every update (strictly increasing, to the millisecond); leave it out`,
			)
		}

		const names: Record<string, string> = {}
		const values: Row = {}
		const sets: string[] = []

		for (const [attribute, value] of Object.entries(stamped)) {
			names[`#${attribute}`] = attribute
			values[`:${attribute}`] = value
			sets.push(`#${attribute} = :${attribute}`)
		}

		// A missing key is created here, and what a test creates is a test's.
		if (this._table.attributes[IS_TEST_COLUMN] && isInTestContext()) {
			names[`#${IS_TEST_COLUMN}`] = IS_TEST_COLUMN
			values[`:${IS_TEST_COLUMN}`] = true
			sets.push(
				`#${IS_TEST_COLUMN} = if_not_exists(#${IS_TEST_COLUMN}, :${IS_TEST_COLUMN})`,
			)
		}

		const parts: UpdateParts = {
			key,
			names,
			removes: [],
			sets,
			values,
		}

		// The version moves strictly past the stored one with every write, so
		// an `update(entity)` of an entity read before this one is refused
		// instead of overwriting it.
		if (type) {
			return this.toEntity(await this._sendVersioned(handle, type, parts))
		}

		return this.toEntity((await this._sendUpdate(handle, parts)) as Row)
	}

	/**
	 * Writes back an entity this repository loaded: only the attributes that
	 * differ from what was read — `SET` for a value, `REMOVE` for one cleared
	 * to `null`/`undefined`. With none dirty nothing is written — `updated_at`
	 * included — and the entity comes back as it is; `touch` writes the
	 * version anyway, for an aggregate that changed through another table.
	 *
	 * The write is conditioned on the item existing and, when the table
	 * declares `updated_at` and the entity carries it, on the version it was
	 * loaded with — so an item another write changed since is refused
	 * (`DatabaseStaleRecordError`) instead of overwritten, and a missing one
	 * is `RecordNotFoundError`, never created. The entity comes back with the
	 * item as written, `updated_at` restamped, and a fresh snapshot.
	 *
	 * Refused inside `@Transactional`, like `updateById`: the write is only
	 * sent at commit, so there is no item to refresh the entity from, and a
	 * stale version would surface as a cancelled batch instead.
	 */
	async update(
		entity: object,
		options?: {
			touch?: boolean
		},
	): Promise<unknown> {
		const tracker = this._trackerFor(entity)
		const dirty = tracker.dirtyFields(entity)

		if (dirty.length === 0 && !options?.touch) {
			return entity
		}

		const handle = this._getHandle()

		if (handle.enqueue) {
			throw new Error(
				'[DynamoRepository] update cannot run inside @Transactional: the write is only sent at commit, so there is no written item to refresh the entity from. Move the update outside the transaction.',
			)
		}

		const current = entity as Row
		const key = this._keyOf(current)

		for (const [attribute, value] of Object.entries(key)) {
			if (value === undefined || value === null) {
				throw new Error(
					`[DynamoRepository] update on "${this._table.name}" got an entity without its key attribute "${attribute}" — the entity's fields must carry the item key under the attribute names`,
				)
			}
		}

		const data: Row = {}

		for (const field of dirty) {
			if (field in key || field === UPDATED_AT_ATTRIBUTE) {
				throw new Error(
					`[DynamoRepository] update on "${this._table.name}" got ${field} changed on the entity — the key never changes and the repository stamps ${UPDATED_AT_ATTRIBUTE}`,
				)
			}

			if (!this._table.attributes[field]) {
				throw new Error(
					`[DynamoRepository] update on "${this._table.name}" got "${field}" changed, which is not a declared attribute of the table`,
				)
			}

			// A field cleared to `undefined` is cleared in the item: a write
			// skips `undefined`, and the change would be lost.
			data[field] = current[field] ?? null
		}

		refuseTestMarker(data, this._table.attributes, this._table.name)

		const type = this._versionType()
		const loaded = type
			? loadedVersion(
					hydratedVersions.get(entity),
					tracker.persisted(entity, UPDATED_AT_ATTRIBUTE),
					type,
				)
			: undefined
		const patch = this._stamp(data, UPDATED_BY_COLUMN)

		if (type && loaded !== undefined) {
			patch[UPDATED_AT_ATTRIBUTE] = nextVersion(loaded, type)
		}

		const names: Record<string, string> = {}
		const values: Row = {}
		const sets: string[] = []
		const removes: string[] = []

		for (const [index, [attribute, value]] of Object.entries(patch).entries()) {
			names[`#a${index}`] = attribute

			if (value === null) {
				removes.push(`#a${index}`)
				continue
			}

			values[`:a${index}`] = value
			sets.push(`#a${index} = :a${index}`)
		}

		// An entity that does not carry `updated_at` cannot be checked, and is
		// last-writer-wins on its dirty attributes — as on PostgreSQL. The
		// version still moves strictly past the stored one, so an entity that
		// does carry it, read before this write, is refused.
		if (type && loaded === undefined) {
			return this._refresh(
				entity,
				await this._sendVersioned(
					handle,
					type,
					{
						key,
						names,
						removes,
						sets,
						values,
					},
					{
						mustExist: true,
					},
				),
				tracker,
			)
		}

		// `touch` on a table with no version and no actor to stamp: nothing to
		// write, and the item is read back as it is — as an empty set reads
		// the row back on PostgreSQL.
		if (sets.length === 0 && removes.length === 0) {
			const item = await this._get(key)

			if (!item || !this._reaches(item, 'write')) {
				throw new RecordNotFoundError(this._table.name)
			}

			return this._refresh(entity, item, tracker)
		}

		// The item exists, so the update never creates one; and, with a
		// version loaded, it is still the one the entity was read at.
		names['#key'] = this._table.key.partition

		const conditions = [
			'attribute_exists(#key)',
		]

		if (loaded !== undefined) {
			names['#version'] = UPDATED_AT_ATTRIBUTE
			values[':version'] = loaded
			conditions.push('#version = :version')
		}

		const guard = this._writeGuard()

		if (guard) {
			Object.assign(names, guard.names)
			Object.assign(values, guard.values)
			conditions.push(`(${guard.condition})`)
		}

		const expression = [
			sets.length > 0 ? `SET ${sets.join(', ')}` : '',
			removes.length > 0 ? `REMOVE ${removes.join(', ')}` : '',
		]
			.filter(Boolean)
			.join(' ')

		let written: Row

		try {
			const result = await handle.client.send(
				new handle.sdk.UpdateCommand({
					ConditionExpression: conditions.join(' AND '),
					ExpressionAttributeNames: names,
					...(Object.keys(values).length > 0
						? {
								ExpressionAttributeValues: values,
							}
						: {}),
					Key: key,
					ReturnValues: 'ALL_NEW',
					TableName: this._tableName(handle),
					UpdateExpression: expression,
				}),
			)

			written = result.Attributes as Row
		} catch (error) {
			if (!isConditionRefusal(error)) {
				throw error
			}

			const current = await this._get(key)

			throw current === undefined || !this._reaches(current, 'write')
				? new RecordNotFoundError(this._table.name)
				: new DatabaseStaleRecordError(this._table.name)
		}

		return this._refresh(entity, written, tracker)
	}

	async deleteById(key: Row): Promise<Row> {
		const handle = this._getHandle()

		if (handle.enqueue) {
			throw new Error(
				'[DynamoRepository] deleteById cannot run inside @Transactional: the write is only sent at commit, so the deleted item cannot be returned. Move the delete outside the transaction.',
			)
		}

		const guard = this._writeGuard()
		let removed: Row | undefined

		try {
			const result = await handle.client.send(
				new handle.sdk.DeleteCommand({
					...(guard && {
						ConditionExpression: guard.condition,
						ExpressionAttributeNames: guard.names,
						ExpressionAttributeValues: guard.values,
					}),
					Key: key,
					ReturnValues: 'ALL_OLD',
					TableName: this._tableName(handle),
				}),
			)

			removed = result.Attributes as Row | undefined
		} catch (error) {
			if (!isConditionRefusal(error)) {
				throw error
			}
		}

		if (!removed) {
			throw new RecordNotFoundError(this._table.name)
		}

		return this.toEntity(removed)
	}

	async deleteManyByKeys(input: Row[]): Promise<void> {
		const handle = this._getHandle()
		const keys = await this._writableKeys(
			uniqueBy(input, (key) => this._keyString(key)),
		)

		// Inside a transaction the deletes join the atomic batch like any other
		// write; nothing is returned, so there is nothing to wait for.
		if (handle.enqueue) {
			for (const key of keys) {
				handle.enqueue({
					Delete: {
						Key: key,
						TableName: this._tableName(handle),
					},
				})
			}

			return
		}

		await this._batchWrite(
			handle,
			keys.map((key) => ({
				DeleteRequest: {
					Key: key,
				},
			})),
		)
	}

	/**
	 * Builds the entity from an item, or hands the item back when the table
	 * registered none.
	 */
	toEntity(row: Row): Row {
		// An item written before the attribute existed, or by something other
		// than this repository, has no `is_test`: absent reads as `false`, so
		// the row matches its type and a reader never has to ask.
		const read =
			row &&
			this._table.attributes[IS_TEST_COLUMN] &&
			row[IS_TEST_COLUMN] === undefined
				? {
						...row,
						[IS_TEST_COLUMN]: false,
					}
				: row

		// The class is the erased runtime; what an application sees is typed by
		// `Repository<'name'>`, which knows whether this is an entity. A
		// `TrackedEntity` is snapshotted as its persisted state, so
		// `update(entity)` knows what changed — every read and write lands here.
		if (!this._entity) {
			return read
		}

		const entity = trackLoaded(new this._entity(read)) as Row

		this._rememberVersion(entity, read)

		return entity
	}

	/**
	 * The tracker an `update(entity)` reads, once the entity is known to be
	 * this table's and loaded by a repository.
	 */
	private _trackerFor(entity: object) {
		const tracker = entityTracker()

		if (!this._entity || !(entity instanceof this._entity)) {
			throw new Error(
				`[DynamoRepository] update on "${this._table.name}" takes the entity this table registered${this._entity ? ` (${this._entity.name})` : ', and it registered none'}`,
			)
		}

		if (!tracker?.isTracked(entity)) {
			throw new Error(
				`[DynamoRepository] update on "${this._table.name}" got a ${this._entity.name} no repository loaded — built with new, rebuilt by superjson, or not a TrackedEntity of @turystack/entity — so what changed is unknown; load it first`,
			)
		}

		return tracker
	}

	/**
	 * Takes the written item onto the entity the caller holds — same
	 * instance, every field it has refreshed — and snapshots it again, so
	 * its `changes()` start over from what the item now holds.
	 */
	private _refresh(
		entity: object,
		item: Row,
		tracker: NonNullable<ReturnType<typeof entityTracker>>,
	): object {
		const current = entity as Row
		const written = this.toEntity(item)

		for (const field of Object.keys(written)) {
			if (typeof written[field] !== 'function' && field in current) {
				current[field] = written[field]
			}
		}

		tracker.track(entity)
		this._rememberVersion(entity, item)

		return entity
	}

	/**
	 * Keeps the version attribute exactly as the item held it, for
	 * `update(entity)` to condition on — the entity may hold it as a `Date`.
	 */
	private _rememberVersion(entity: object, item: Row | undefined): void {
		const version = item?.[UPDATED_AT_ATTRIBUTE]

		if (version === undefined) {
			hydratedVersions.delete(entity)
		} else {
			hydratedVersions.set(entity, version)
		}
	}

	/**
	 * One `UpdateItem` input from its parts. An empty `SET` or `REMOVE` is
	 * left out, and so is a name or value map nothing refers to — the engine
	 * refuses an unused one.
	 */
	/** Whether the operation reaches an item, by its mark; absent reads as `false`. */
	private _reaches(item: Row, access: 'read' | 'write'): boolean {
		const reachable = this._table.attributes[IS_TEST_COLUMN]
			? reachableMark(access)
			: undefined

		return (
			reachable === undefined || (item[IS_TEST_COLUMN] === true) === reachable
		)
	}

	private _skipsTestItems(): boolean {
		return (
			this._table.attributes[IS_TEST_COLUMN] !== undefined &&
			reachableMark('read') === false
		)
	}

	/** A key condition with the test items left out, outside a test. */
	private _readable(condition: Row): Row {
		if (!this._skipsTestItems()) {
			return condition
		}

		return {
			...condition,
			ExpressionAttributeNames: {
				...(condition.ExpressionAttributeNames as Row),
				'#is_test': IS_TEST_COLUMN,
			},
			ExpressionAttributeValues: {
				...(condition.ExpressionAttributeValues as Row),
				':is_test': true,
			},
			FilterExpression:
				'attribute_not_exists(#is_test) OR #is_test <> :is_test',
		}
	}

	/**
	 * What a write is conditioned on: outside a test, that the item is not a
	 * test's; inside, that it is one or does not exist yet.
	 */
	private _writeGuard():
		| {
				condition: string
				names: Record<string, string>
				values: Row
		  }
		| undefined {
		if (!this._table.attributes[IS_TEST_COLUMN]) {
			return undefined
		}

		const partition = `#is_test__${this._table.key.partition}`
		const values = {
			':is_test': true,
		}

		return reachableMark('write')
			? {
					condition: `attribute_not_exists(${partition}) OR #is_test = :is_test`,
					names: {
						'#is_test': IS_TEST_COLUMN,
						[partition]: this._table.key.partition,
					},
					values,
				}
			: {
					condition: 'attribute_not_exists(#is_test) OR #is_test <> :is_test',
					names: {
						'#is_test': IS_TEST_COLUMN,
					},
					values,
				}
	}

	/**
	 * The keys a batch delete may remove: a batch takes no condition, so the
	 * items are read first. The mark never changes, so the answer holds.
	 */
	private async _writableKeys(keys: Row[]): Promise<Row[]> {
		if (!this._table.attributes[IS_TEST_COLUMN]) {
			return keys
		}

		const items = await this._getMany(keys, {
			isConsistent: true,
		})
		const writable = new Set(
			items
				.filter((item) => this._reaches(item, 'write'))
				.map((item) => this._keyString(item)),
		)

		return keys.filter((key) => writable.has(this._keyString(key)))
	}

	/** One update with no version: an item across the mark is not found. */
	private async _sendUpdate(
		handle: DynamoHandle,
		parts: UpdateParts,
	): Promise<Row | undefined> {
		try {
			const result = await handle.client.send(
				new handle.sdk.UpdateCommand({
					...this._updateInput(handle, parts),
					ReturnValues: 'ALL_NEW',
				}),
			)

			return result.Attributes as Row | undefined
		} catch (error) {
			throw isConditionRefusal(error)
				? new RecordNotFoundError(this._table.name)
				: error
		}
	}

	private _updateInput(handle: DynamoHandle, input: UpdateParts): Row {
		const guard = this._writeGuard()
		const parts: UpdateParts = guard
			? {
					...input,
					condition: input.condition
						? `(${input.condition}) AND (${guard.condition})`
						: guard.condition,
					names: {
						...input.names,
						...guard.names,
					},
					values: {
						...input.values,
						...guard.values,
					},
				}
			: input
		const expression = [
			parts.sets.length > 0 ? `SET ${parts.sets.join(', ')}` : '',
			parts.removes.length > 0 ? `REMOVE ${parts.removes.join(', ')}` : '',
		]
			.filter(Boolean)
			.join(' ')

		return {
			...(parts.condition
				? {
						ConditionExpression: parts.condition,
					}
				: {}),
			...(Object.keys(parts.names).length > 0
				? {
						ExpressionAttributeNames: parts.names,
					}
				: {}),
			...(Object.keys(parts.values).length > 0
				? {
						ExpressionAttributeValues: parts.values,
					}
				: {}),
			Key: parts.key,
			TableName: this._tableName(handle),
			...(expression
				? {
						UpdateExpression: expression,
					}
				: {}),
		}
	}

	/**
	 * The parts with the version written as `version`, under `guard`'s
	 * condition — plus `attribute_exists` of the key when the item must
	 * already exist.
	 */
	private _versionedParts(
		parts: UpdateParts,
		version: number | string,
		guard: {
			condition: string
			names?: Record<string, string>
			values?: Row
		},
		mustExist = false,
	): UpdateParts {
		const names: Record<string, string> = {
			...parts.names,
			...guard.names,
			'#version': UPDATED_AT_ATTRIBUTE,
		}

		if (mustExist) {
			names['#key'] = this._table.key.partition
		}

		return {
			...parts,
			condition: mustExist
				? `attribute_exists(#key) AND (${guard.condition})`
				: guard.condition,
			names,
			sets: [
				...parts.sets,
				'#version = :version',
			],
			values: {
				...parts.values,
				...guard.values,
				':version': version,
			},
		}
	}

	/**
	 * The condition that holds while the item is still as it was read: absent
	 * (`current` undefined), present without a version, or holding exactly
	 * `version`. Compared as the item stored it — whatever its form — so a
	 * version in another ISO form, or of another type, still matches.
	 */
	private _versionGuard(
		current: Row | undefined,
		version: unknown,
	): {
		condition: string
		names?: Record<string, string>
		values?: Row
	} {
		if (!current) {
			return {
				condition: 'attribute_not_exists(#key)',
				names: {
					'#key': this._table.key.partition,
				},
			}
		}

		if (version === undefined) {
			return {
				condition: 'attribute_not_exists(#version)',
			}
		}

		return {
			condition: '#version = :current',
			values: {
				':current': version,
			},
		}
	}

	/**
	 * Sends an `UpdateItem` that also moves the version strictly past the one
	 * the item holds, without reading it first in the common case.
	 *
	 * DynamoDB has no `greatest()` in an update expression, so the version is
	 * taken here: first the clock, conditioned on the stored version being
	 * older (`attribute_not_exists(#version) OR #version < :version`). A
	 * refusal means a write in the same millisecond, a clock behind another
	 * writer's, or a version stored in another form; then the version is read
	 * (consistently) and the write retried with `max(now, stored + 1 ms)`,
	 * conditioned on the item still holding exactly what was read — up to
	 * `VERSION_RETRIES` times, then `DatabaseStaleRecordError`. So no write
	 * ever leaves the version where an entity could have been loaded at, and
	 * `update(entity)` on a stale entity is always refused.
	 *
	 * `given` is a caller's version for an item that does not exist yet —
	 * `upsert` keeps it on a new key, as an insert does; on an existing key it
	 * is restamped. `mustExist` refuses a missing item with
	 * `RecordNotFoundError` instead of creating it.
	 */
	private async _sendVersioned(
		handle: DynamoHandle,
		type: VersionType,
		parts: UpdateParts,
		options?: {
			given?: number | string
			mustExist?: boolean
		},
	): Promise<Row> {
		const mustExist = options?.mustExist ?? false
		const attempt = async (
			version: number | string,
			guard: Parameters<DynamoRepository['_versionedParts']>[2],
		): Promise<Row | undefined> => {
			try {
				const result = await handle.client.send(
					new handle.sdk.UpdateCommand({
						...this._updateInput(
							handle,
							this._versionedParts(parts, version, guard, mustExist),
						),
						ReturnValues: 'ALL_NEW',
					}),
				)

				return result.Attributes as Row
			} catch (error) {
				if (!isConditionRefusal(error)) {
					throw error
				}

				return undefined
			}
		}

		if (options?.given !== undefined && !mustExist) {
			const written = await attempt(
				options.given,
				this._versionGuard(undefined, undefined),
			)

			if (written) {
				return written
			}
		}

		const now = versionValue(Date.now(), type)
		const fast = await attempt(now, {
			condition: 'attribute_not_exists(#version) OR #version < :version',
		})

		if (fast) {
			return fast
		}

		for (let retry = 0; retry < VERSION_RETRIES; retry += 1) {
			const current = await this._get(parts.key, true)

			if (current ? !this._reaches(current, 'write') : mustExist) {
				throw new RecordNotFoundError(this._table.name)
			}

			const stored = current?.[UPDATED_AT_ATTRIBUTE]
			const written = await attempt(
				nextVersion(asVersion(stored), type),
				this._versionGuard(current, stored),
			)

			if (written) {
				return written
			}
		}

		throw new DatabaseStaleRecordError(this._table.name)
	}

	/** The declared type of the version attribute, when it is one. */
	private _versionType(): VersionType | undefined {
		const type = (
			this._table.attributes[UPDATED_AT_ATTRIBUTE] as
				| {
						__type?: string
				  }
				| undefined
		)?.__type

		return type === 'number' || type === 'string' ? type : undefined
	}

	/**
	 * Stamps the version on an insert that does not set it, when the table
	 * declares one. A caller's value is kept, as on a PostgreSQL insert. An
	 * update never comes here: `updateById`, `upsert` and `update(entity)`
	 * move it strictly past the stored one (`_sendVersioned`).
	 */
	private _stampVersion(data: Row): Row {
		const type = this._versionType()

		if (!type || data[UPDATED_AT_ATTRIBUTE] !== undefined) {
			return data
		}

		return {
			...data,
			[UPDATED_AT_ATTRIBUTE]: versionValue(Date.now(), type),
		}
	}

	/**
	 * Sends one `Query`. When its start key came from a caller's cursor, an
	 * engine refusal is that cursor's fault and is answered as a bad request
	 * — see `cursorRefusal`. Every other failure is left as it is.
	 */
	private async _queryFromCursor(
		handle: DynamoHandle,
		command: Row,
		fromCursor: boolean,
	): Promise<Row> {
		try {
			return (await handle.client.send(
				new handle.sdk.QueryCommand(command),
			)) as Row
		} catch (error) {
			if (!fromCursor) {
				throw error
			}

			const refusal = cursorRefusal(error)

			throw refusal || error
		}
	}

	private async _get(key: Row, consistent = false): Promise<Row | undefined> {
		const handle = this._getHandle()
		const result = await handle.client.send(
			new handle.sdk.GetCommand({
				...(consistent
					? {
							ConsistentRead: true,
						}
					: {}),
				Key: key,
				TableName: this._tableName(handle),
			}),
		)

		return result.Item as Row | undefined
	}

	/** Twenty-five requests per call, the engine's own ceiling. */
	private async _batchWrite(
		handle: DynamoHandle,
		requests: Row[],
	): Promise<void> {
		const table = this._tableName(handle)

		for (const batch of chunk(requests, BATCH_WRITE_MAX)) {
			await drainBatch(
				table,
				'write',
				{
					[table]: batch,
				},
				async (requestItems) => {
					const result = await handle.client.send(
						new handle.sdk.BatchWriteCommand({
							RequestItems: requestItems,
						}),
					)

					return result.UnprocessedItems as Record<string, unknown> | undefined
				},
			)
		}
	}

	/**
	 * Stamps the acting principal, when the table declared the attribute.
	 *
	 * The same helper the SQL repository uses: it is pure record work, so the
	 * only engine-specific part is what counts as a declared column — here, the
	 * declared attributes.
	 */
	private _stamp(data: Row, attribute: string): Row {
		return withAuditActor(
			withoutUndefined(data),
			this._table.attributes,
			attribute,
		)
	}

	/**
	 * Every item an insert writes — `insert`, `insertMany`, `upsert` — goes
	 * through here: a caller's `is_test` is refused, then the test marker,
	 * `created_by` and, when the table declares it, `updated_at` are stamped.
	 */
	private _stampInsert(data: Row): Row {
		refuseTestMarker(data, this._table.attributes, this._table.name)

		return this._stampVersion(
			this._stamp(
				withTestMarker(this._withOwnId(data), this._table.attributes),
				CREATED_BY_COLUMN,
			),
		)
	}

	/**
	 * The table's own id (`t.id(prefix)`): made here when the item leaves it
	 * out, refused when the item carries one that is not of the prefix — the
	 * same rule as the PostgreSQL repository.
	 */
	private _withOwnId(data: Row): Row {
		if (!this._ownId) {
			return data
		}

		const { attribute, prefix } = this._ownId
		const value = data[attribute]

		if (value === undefined || value === null) {
			return {
				...data,
				[attribute]: generateId(prefix),
			}
		}

		const isOwnId = isId(value, prefix)

		if (!isOwnId) {
			throw new Error(
				`[DynamoRepository] insert on "${this._table.name}" got ${JSON.stringify(value)} as "${attribute}", which is not an id of prefix "${prefix}" — leave it out and the repository makes one`,
			)
		}

		return data
	}

	private async _put(data: Row, condition?: Row): Promise<Row> {
		const handle = this._getHandle()

		if (handle.enqueue) {
			handle.enqueue({
				Put: {
					...condition,
					Item: data,
					TableName: this._tableName(handle),
				},
			})

			return data
		}

		await handle.client.send(
			new handle.sdk.PutCommand({
				...condition,
				Item: data,
				TableName: this._tableName(handle),
			}),
		)

		return data
	}

	/** The table key attributes of an item, and nothing else. */
	private _keyOf(item: Row): Row {
		const key: Row = {
			[this._table.key.partition]: item[this._table.key.partition],
		}

		if (this._table.key.sort) {
			key[this._table.key.sort] = item[this._table.key.sort]
		}

		return key
	}

	/** A stable string for an item's table key, for de-duplication. */
	private _keyString(item: Row): string {
		return JSON.stringify([
			item[this._table.key.partition],
			this._table.key.sort ? item[this._table.key.sort] : null,
		])
	}

	/** The attributes of a resume key on the path read. */
	private _resumeAttributes(index?: string): string[] {
		const paths = [
			this._table.key,
			...(index
				? [
						this._keyFor(index),
					]
				: []),
		]

		return [
			...new Set(
				paths.flatMap((path) =>
					path.sort
						? [
								path.partition,
								path.sort,
							]
						: [
								path.partition,
							],
				),
			),
		]
	}

	/**
	 * Where a page read resumes: the table key, plus the index key when the
	 * read walks an index — the shape `ExclusiveStartKey` takes there.
	 */
	private _resumeKey(item: Row, index?: string): Row {
		const key = this._keyOf(item)

		if (index) {
			const path = this._keyFor(index)

			key[path.partition] = item[path.partition]

			if (path.sort) {
				key[path.sort] = item[path.sort]
			}
		}

		return key
	}

	private _keyCondition(input: {
		index?: string
		partition: number | string
		sort?: SortCondition
	}): Row {
		const key = this._keyFor(input.index)
		const names: Record<string, string> = {
			'#partition': key.partition,
		}
		const values: Row = {
			':partition': input.partition,
		}
		let expression = '#partition = :partition'

		if (input.sort) {
			if (!key.sort) {
				throw new Error(
					`[DynamoRepository] "${input.index ?? this._table.name}" has no sort key, so a sort condition cannot be applied`,
				)
			}

			names['#sort'] = key.sort
			expression = `${expression} AND ${sortExpression(input.sort, values)}`
		}

		return {
			ExpressionAttributeNames: names,
			ExpressionAttributeValues: values,
			KeyConditionExpression: expression,
		}
	}

	/** The key path a read walks: the table's own, or a declared index's. */
	private _keyFor(index?: string) {
		if (!index) {
			return this._table.key
		}

		const declared = this._table.indexes?.[index]

		if (!declared) {
			throw new Error(
				`[DynamoRepository] table "${this._table.name}" declares no index "${index}"`,
			)
		}

		return declared
	}

	private _tableName(handle: DynamoHandle): string {
		return `${handle.tablePrefix}${this._table.name}`
	}
}
