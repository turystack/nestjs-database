import { isId } from '@turystack/fields/id'
import type { DateValue, Search, SearchMode } from '@turystack/query-dsl'
import { maxCursorLength, resolveDateRange } from '@turystack/query-dsl'
import {
	and,
	arrayContains,
	arrayOverlaps,
	type Column,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	not,
	notInArray,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from 'drizzle-orm'

import { idColumnPrefixOf } from '@/drizzle/id.column.drizzle.js'
import { SEARCH_RECORD, searchPatterns } from '@/repository/search-term.js'
import { DatabaseCursorError } from '@/repository/table-repository.errors.js'

/**
 * The translation from query-dsl values to SQL, kept apart from the
 * repository: it is pure — columns in, conditions out — so each rule can be
 * read, and tested, without a database or a mock of one.
 */

type Row = Record<string, unknown>
type Columns = Record<string, Column>

export type SortTerm = {
	direction: 'asc' | 'desc'
	field: string
	/**
	 * The value of a term that is no column of the table but one of a relation,
	 * read for the row whose columns it is handed. See `relatedTerms`.
	 */
	related?: (fields: Record<string, unknown>) => RelatedValue
}

/**
 * A column of the one row a to-one relation finds, read by a subquery: what a
 * page sorts by in the place of a column of its own. NULL when there is no
 * such row, so it is never `notNull`, whatever the column says.
 *
 * It answers to what this file asks of a `Column`, and is not one: Drizzle's
 * relational query renames every column it meets to the root table's alias,
 * and leaves a `getSQL()` wrapper as it is.
 */
export class RelatedValue {
	readonly columnType: string
	readonly dataType: string
	readonly notNull = false

	constructor(
		readonly column: Column,
		/** The subquery that reads `value`, an expression over `column`. */
		readonly read: (value: SQLWrapper) => SQL,
	) {
		this.columnType = column.columnType
		this.dataType = column.dataType
	}

	getSQL(): SQL {
		return this.read(this.column)
	}

	getSQLType(): string {
		return this.column.getSQLType()
	}

	mapFromDriverValue(value: unknown): unknown {
		return this.column.mapFromDriverValue(value)
	}

	mapToDriverValue(value: unknown): unknown {
		return this.column.mapToDriverValue(value)
	}

	/** The subquery brings its own parentheses. */
	shouldOmitSQLParens(): boolean {
		return true
	}
}

/** The columns a page's terms are read from: the table's, and the related ones. */
export function sortColumns(
	fields: Record<string, unknown>,
	terms: readonly SortTerm[],
): Columns {
	const related = terms.flatMap((term) =>
		term.related
			? [
					[
						term.field,
						{
							value: term.related(fields),
						},
					],
				]
			: [],
	)

	// Over the fields, not a copy of them: an i18n field is resolved on access.
	return Object.create(fields, Object.fromEntries(related))
}

/** What the date filters resolve against. */
export type DateContext = {
	now: Date
	timeZone: string
}

// ---------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------

type Bounds<T> = {
	greaterThan?: T
	greaterThanOrEqual?: T
	lessThan?: T
	lessThanOrEqual?: T
}

/** A filter value as query-dsl outputs it, its type erased to its shape. */
type FilterValue =
	| boolean
	| ({
			operator: 'range'
	  } & Bounds<unknown>)
	| {
			operator: 'equal'
			value: unknown
	  }
	| {
			operator: 'empty' | 'present'
	  }
	| {
			operator: 'in' | 'not_in' | 'any' | 'all' | 'none'
			values: unknown[]
	  }

/**
 * The column `field` names, or the error that says it names none.
 *
 * Every field a caller hands `findPage` — scope, filter, search, sort — goes
 * through here, so a typo reads the same wherever it was made.
 */
export function column(
	columns: Columns,
	field: string,
	purpose: string,
): Column {
	const found = columns[field]

	if (!found) {
		throw new Error(
			`[TableRepository] ${purpose} names "${field}", which is not a column of this table`,
		)
	}

	return found
}

function isArrayColumn(target: Column): boolean {
	return target.dataType === 'array'
}

/** `Range` and `DateRange` share their ops; the value's shape tells them apart. */
function isDateValue(value: unknown): value is DateValue {
	return typeof value === 'object' && value !== null && 'kind' in value
}

/**
 * A resolved instant, in the form the column's driver mapping expects.
 *
 * A timestamp column in `date` mode maps a `Date` itself; in `string` mode it
 * passes the value through untouched, and node-postgres would print a `Date`
 * in the process's local zone — which a column without a zone stores as if it
 * were UTC. The ISO string keeps both modes on UTC, the convention Drizzle
 * reads them back with.
 */
function instantFor(target: Column, at: Date): unknown {
	return target.dataType === 'date' ? at : at.toISOString()
}

function boundsCondition(target: Column, bounds: Bounds<unknown>): SQL {
	const conditions: SQL[] = []

	if (bounds.greaterThan !== undefined) {
		conditions.push(gt(target, bounds.greaterThan))
	}
	if (bounds.greaterThanOrEqual !== undefined) {
		conditions.push(gte(target, bounds.greaterThanOrEqual))
	}
	if (bounds.lessThan !== undefined) {
		conditions.push(lt(target, bounds.lessThan))
	}
	if (bounds.lessThanOrEqual !== undefined) {
		conditions.push(lte(target, bounds.lessThanOrEqual))
	}

	return and(...conditions) as SQL
}

function dateCondition(
	target: Column,
	range: FilterValue,
	context: DateContext,
): SQL {
	const resolved = resolveDateRange(range as never, context)

	if (resolved.operator !== 'range') {
		return presenceCondition(target, resolved.operator)
	}

	const bounds: Bounds<unknown> = {}

	for (const key of [
		'greaterThan',
		'greaterThanOrEqual',
		'lessThan',
		'lessThanOrEqual',
	] as const) {
		if (resolved[key]) {
			bounds[key] = instantFor(target, resolved[key])
		}
	}

	return boundsCondition(target, bounds)
}

/**
 * `empty` / `present`.
 *
 * On an array column an empty array is as empty as a NULL one — a row with no
 * tags is "without tags" whichever way it was stored.
 */
function presenceCondition(target: Column, presence: 'empty' | 'present'): SQL {
	const isArray = isArrayColumn(target)

	if (!isArray) {
		return presence === 'empty' ? isNull(target) : isNotNull(target)
	}

	return presence === 'empty'
		? (or(isNull(target), sql`cardinality(${target}) = 0`) as SQL)
		: (and(isNotNull(target), sql`cardinality(${target}) > 0`) as SQL)
}

function valueCondition(
	target: Column,
	field: string,
	value: FilterValue,
	context: DateContext,
): SQL {
	if (typeof value === 'boolean') {
		return eq(target, value)
	}

	switch (value.operator) {
		case 'empty':
		case 'present':
			return presenceCondition(target, value.operator)

		case 'equal': {
			const isDate = isDateValue(value.value)

			if (isDate) {
				return dateCondition(target, value, context)
			}

			return eq(target, value.value)
		}

		case 'range': {
			const hasDateBound = [
				value.greaterThan,
				value.greaterThanOrEqual,
				value.lessThan,
				value.lessThanOrEqual,
			].some(isDateValue)

			if (hasDateBound) {
				return dateCondition(target, value, context)
			}

			return boundsCondition(target, value)
		}

		case 'in':
			return inArray(target, value.values)

		// A row with no value is not one of the excluded values: "status is not
		// cancelled" keeps the rows that have no status.
		case 'not_in':
			return or(isNull(target), notInArray(target, value.values)) as SQL

		case 'any':
			return arrayOverlaps(target, value.values)

		case 'all':
			return arrayContains(target, value.values)

		// Same reasoning as `not_in`: a row without tags has none of them.
		case 'none':
			return or(isNull(target), not(arrayOverlaps(target, value.values))) as SQL

		default:
			throw new Error(
				`[TableRepository] filter on "${field}" has an operator this repository does not translate: ${JSON.stringify(value)}`,
			)
	}
}

/** Every filter, ANDed. An absent value filters nothing. */
export function filterCondition(
	columns: Columns,
	filter: Record<string, unknown> | undefined,
	context: DateContext,
): SQL | undefined {
	const conditions: SQL[] = []

	for (const [field, value] of Object.entries(filter ?? {})) {
		if (value === undefined) {
			continue
		}

		conditions.push(
			valueCondition(
				column(columns, field, 'filter'),
				field,
				value as FilterValue,
				context,
			),
		)
	}

	return conditions.length > 0 ? and(...conditions) : undefined
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Makes the term literal inside a LIKE pattern.
 *
 * The backslash goes first: escaping `%` adds backslashes, and escaping those
 * afterwards would undo it.
 */
export function escapeLike(term: string): string {
	return term.replace(/[\\%_]/g, (match) => `\\${match}`)
}

/** Keeps beside a condition what it was built from, for `readQuery`. */
function recorded(condition: SQL, record: Record<string, unknown>): SQL {
	return Object.defineProperty(condition, SEARCH_RECORD, {
		enumerable: false,
		value: record,
	})
}

/**
 * Whether `value` holds the term — or starts with it, or is it — ignoring case
 * and accents: "joao" matches "João" and "João" matches "joao". Everything in
 * the term is literal. The one rule every text search goes through.
 *
 * `value` is a column or any SQL that reads as text, so it also serves a
 * condition `searchCondition` cannot express, or an order by closeness.
 *
 * @example
 * ```ts
 * orderBy: (fields, { sql }) =>
 *   sql`case when ${matchesTerm(fields.name, term, 'exact')} then 0
 *     when ${matchesTerm(fields.name, term, 'starts_with')} then 1 else 2 end`
 * ```
 */
export function matchesTerm(
	value: SQLWrapper,
	term: string,
	mode: SearchMode = 'contains',
): SQL {
	const [first, second] = searchPatterns(term, mode).map(
		(pattern) => sql`${value}::text ~* ${pattern}`,
	)
	const condition = second ? sql`(${first} and ${second})` : sql`${first}`

	return recorded(condition, {
		matchesTerm: [
			value,
			term,
			mode,
		],
	})
}

/** A search with the values the caller resolved its term to, per column. */
export type SearchInput<TField extends string = string> = Search<TField> & {
	matchingValues?: Readonly<Partial<Record<TField, readonly string[]>>>
}

/**
 * The term across the fields, ORed, ignoring case and accents (see
 * `matchesTerm`); a row holding one of `matchingValues` matches too. What
 * `findPage` does with its `search`, exported for a list whose searched
 * columns live in another table: the condition of an `exists`, or of a
 * `query()` with joins.
 *
 * Each column is read as text, so a uuid or a number can be searched with
 * the same rule instead of failing on a missing `~*` operator.
 */
export function searchCondition<TColumns extends Columns>(
	columns: TColumns,
	search: SearchInput<keyof TColumns & string> | undefined,
): SQL | undefined {
	if (!search) {
		return undefined
	}

	const matching: readonly [
		string,
		readonly string[] | undefined,
	][] = Object.entries(search.matchingValues ?? {})

	const matched = matching.flatMap(([field, values]) =>
		values && values.length > 0
			? [
					inArray(column(columns, field, 'search'), [
						...values,
					]),
				]
			: [],
	)
	const conditions = search.fields.map((field) =>
		matchesTerm(column(columns, field, 'search'), search.term, search.mode),
	)
	const condition = or(...conditions, ...matched)

	return (
		condition &&
		recorded(condition, {
			searchCondition: {
				...search,
				fields: search.fields.map((field) => columns[field]),
			},
		})
	)
}

// ---------------------------------------------------------------------------
// Sort
// ---------------------------------------------------------------------------

/**
 * The caller's sort with the primary key appended as the final tie-breaker.
 *
 * Without it, rows that tie on every sort column come back in whatever order
 * the plan produces, and a keyset cursor taken from one of them can skip or
 * repeat its neighbours. No sort at all means the primary key ascending: the
 * keys made by `schema.id` start with their creation instant, so that is
 * insertion order (to the millisecond).
 */
export function sortTerms(
	sort: readonly SortTerm[] | undefined,
	primaryKey: string,
): SortTerm[] {
	const terms = [
		...(sort ?? []),
	]

	const isPrimaryKeySorted = terms.some((term) => term.field === primaryKey)

	if (!isPrimaryKeySorted) {
		terms.push({
			direction: 'asc',
			field: primaryKey,
		})
	}

	return terms
}

/**
 * `ORDER BY` for the terms, NULLs always last in the order the page is read.
 *
 * Walking backwards flips both the direction and the NULLs, so the reversed
 * page is the exact mirror of the forward one.
 */
export function orderBy(
	columns: Columns,
	terms: SortTerm[],
	reverse: boolean,
): SQL[] {
	return terms.map((term) => {
		const target = column(columns, term.field, 'sort')
		const ascending = (term.direction === 'asc') !== reverse

		// A column that cannot hold NULL needs no NULLS clause, and leaving it
		// out keeps the order one a plain index on the column can serve.
		if (target.notNull) {
			return ascending ? sql`${target} asc` : sql`${target} desc`
		}

		return reverse
			? ascending
				? sql`${target} asc nulls first`
				: sql`${target} desc nulls first`
			: ascending
				? sql`${target} asc nulls last`
				: sql`${target} desc nulls last`
	})
}

/**
 * Rows strictly after the boundary in the order being read.
 *
 * Lexicographic over the terms: after on the first, or equal on the first and
 * after on the rest. NULLs sort last when reading forward and first when
 * reading backwards, so "after a NULL" and "after a value" each need their
 * own case — a plain `>` would treat every NULL as never after anything.
 */
export function keysetCondition(
	columns: Columns,
	terms: SortTerm[],
	values: unknown[],
	reverse: boolean,
	inclusive = false,
): SQL {
	const same = (target: Column, value: unknown): SQL =>
		value === null && !target.notNull
			? isNull(target)
			: compare(target, '=', value)
	const build = (index: number): SQL | undefined => {
		const term = terms[index]

		if (!term) {
			return undefined
		}

		const target = column(columns, term.field, 'sort')
		const value = values[index]
		const ascending = (term.direction === 'asc') !== reverse
		const nullsLast = !reverse

		const beyond = () => compare(target, ascending ? '>' : '<', value)
		const after = target.notNull
			? beyond()
			: value === null
				? nullsLast
					? undefined
					: isNotNull(target)
				: nullsLast
					? or(beyond(), isNull(target))
					: beyond()
		const tied = same(target, value)
		const rest = build(index + 1)

		if (!rest) {
			return after
		}

		return after ? or(after, and(tied, rest)) : and(tied, rest)
	}

	const strict = build(0) ?? sql`false`

	if (!inclusive) {
		return strict
	}

	// The boundary row itself too. The key is the last term, so a tie on
	// every term is that one row.
	return or(
		strict,
		and(
			...terms.map((term, index) =>
				same(column(columns, term.field, 'sort'), values[index]),
			),
		),
	) as SQL
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/**
 * What a cursor carries: where it was issued, and the boundary row — by its
 * sort values (`values`, a value cursor) or by its key (`reference`, a reference
 * cursor).
 * Exactly one of the two.
 */
type CursorPayload = {
	/**
	 * `1` when the boundary row belongs to the page read from it. Only a
	 * turn-around cursor carries it — see {@link inclusiveCursor}.
	 */
	inclusive?: 1
	reference?: unknown
	signature: string
	table: string
	values?: unknown[]
	version: 1
}

/** What a cursor resolves to before the read. */
export type DecodedCursor = {
	inclusive: boolean
} & (
	| {
			/** The boundary row's key: its sort values are read back by it. */
			reference: unknown
			values?: undefined
	  }
	| {
			reference?: undefined
			values: unknown[]
	  }
)

function signature(terms: SortTerm[]): string {
	return terms.map((term) => `${term.field}:${term.direction}`).join(',')
}

/** The column kinds a cursor carries as text: every date and timestamp. */
const TEXT_CARRIED = new Set([
	'PgDate',
	'PgDateString',
	'PgTimestamp',
	'PgTimestampString',
])

/**
 * Whether the cursor carries this column as text the database rendered.
 *
 * A `timestamp` holds microseconds; Drizzle's `date` mode reads it back into
 * a `Date`, which holds milliseconds. A boundary taken from that `Date` sits
 * up to a millisecond before the row it came from, so `>` keeps the row and
 * `=` never ties — a walk over rows written in one statement repeats them
 * forever, or ends early. A `date` in `date` mode is a `Date` too, and its
 * driver mapping cannot take the string JSON turns it into. The text, cast
 * back to the column's type on the way in, is the value the row holds.
 */
export function carriesText(target: Column): boolean {
	return TEXT_CARRIED.has(target.columnType)
}

/**
 * The column's value as text, for the cursor of a text-carried column.
 *
 * Rendered with `to_char`, not `::text`: a cast follows the session's
 * `DateStyle`, so under `SQL, DMY` a timestamp reads `01/02/2026 …` and the
 * cursor stops matching what it has to parse back. The ISO pattern holds
 * under any setting, microseconds included. A `timestamptz` is rendered in
 * UTC, so the same row gives the same cursor whatever the session's zone.
 * `infinity` has no `to_char` form and stays the cast, which is the same
 * word under every `DateStyle`.
 */
export function cursorText(target: Column | RelatedValue): SQL {
	if (target instanceof RelatedValue) {
		return target.read(cursorText(target.column))
	}

	const isDate = target.columnType.startsWith('PgDate')
	const pattern = isDate
		? `'YYYY-MM-DD'`
		: (
					target as Column & {
						withTimezone?: boolean
					}
				).withTimezone
			? `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`
			: `'YYYY-MM-DD"T"HH24:MI:SS.US'`
	const value = (
		target as Column & {
			withTimezone?: boolean
		}
	).withTimezone
		? sql`${target} at time zone 'UTC'`
		: sql`${target}`

	return sql`case when isfinite(${target}) then to_char(${value}, ${sql.raw(pattern)}) else ${target}::text end`
}

/** `target <comparison> value`, casting a text-carried value to the column's type. */
export function compare(
	target: Column,
	comparison: '<' | '=' | '>',
	value: unknown,
): SQL {
	const isTextCarried = carriesText(target)

	if (isTextCarried && typeof value === 'string') {
		return sql`${target} ${sql.raw(comparison)} ${value}::${sql.raw(target.getSQLType())}`
	}

	return comparison === '>'
		? gt(target, value)
		: comparison === '<'
			? lt(target, value)
			: eq(target, value)
}

/** JSON has no `bigint`; tagged, it comes back as itself. */
function encodeValue(value: unknown): unknown {
	if (value instanceof Date) {
		return value.toISOString()
	}
	if (typeof value === 'bigint') {
		return {
			$b: value.toString(),
		}
	}
	return value ?? null
}

const INFINITE = /^-?infinity$/
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/
const TIMESTAMP_TEXT =
	/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/
const UUID_TEXT =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC_TEXT = /^(-?\d+(\.\d+)?|NaN|-?Infinity)$/

/** The integer columns, by the range Postgres stores them in. */
const INTEGER_RANGE: Record<
	string,
	[
		number,
		number,
	]
> = {
	PgBigInt53: [
		Number.MIN_SAFE_INTEGER,
		Number.MAX_SAFE_INTEGER,
	],
	PgBigSerial53: [
		Number.MIN_SAFE_INTEGER,
		Number.MAX_SAFE_INTEGER,
	],
	PgInteger: [
		-2_147_483_648,
		2_147_483_647,
	],
	PgSerial: [
		-2_147_483_648,
		2_147_483_647,
	],
	PgSmallInt: [
		-32_768,
		32_767,
	],
	PgSmallSerial: [
		-32_768,
		32_767,
	],
}

function textOf(value: unknown, pattern: RegExp, kind: string): string {
	if (typeof value !== 'string') {
		throw new Error(`not a ${kind}`)
	}

	const matches = pattern.test(value)

	if (!matches) {
		throw new Error(`not a ${kind}`)
	}
	return value
}

/**
 * A decoded value, checked against the column it will be compared with.
 *
 * Postgres would refuse a mismatched value too, but as a driver error the
 * request reports as a failure of the server. Checked here, a forged or
 * garbled cursor is the caller's mistake, said as one. What still slips past
 * — a 13th month in a well-formed timestamp — is the database's to refuse,
 * and {@link cursorRefusal} turns that refusal into the same answer.
 */
function decodeValue(sorted: Column | RelatedValue, value: unknown): unknown {
	if (value === null) {
		if (sorted.notNull) {
			throw new Error('null for a column that holds no NULL')
		}
		return null
	}

	const target = sorted instanceof RelatedValue ? sorted.column : sorted

	const isTextCarried = carriesText(target)

	if (isTextCarried) {
		if (typeof value === 'string') {
			const isInfinite = INFINITE.test(value)

			if (isInfinite) {
				return value
			}
		}

		const isDate = target.columnType.startsWith('PgDate')

		if (isDate) {
			return textOf(value, DATE_TEXT, 'date')
		}

		return textOf(value, TIMESTAMP_TEXT, 'timestamp')
	}

	const range = INTEGER_RANGE[target.columnType]

	if (range) {
		if (typeof value !== 'number') {
			throw new Error('not an integer the column holds')
		}

		const isInteger = Number.isInteger(value)

		if (!isInteger || value < range[0] || value > range[1]) {
			throw new Error('not an integer the column holds')
		}
		return value
	}

	switch (target.columnType) {
		case 'PgUUID':
			return textOf(value, UUID_TEXT, 'uuid')
		case 'PgNumeric':
			return textOf(value, NUMERIC_TEXT, 'numeric')
		case 'PgEnumColumn':
		case 'PgEnumObjectColumn': {
			const isEnumValue = (target.enumValues ?? []).includes(value as string)

			if (!isEnumValue) {
				throw new Error('not a value of the enum')
			}
			return value
		}
		default:
			break
	}

	const idPrefix = idColumnPrefixOf(target)

	if (idPrefix !== undefined) {
		// An id column is text to the database, which would take any string
		// and answer an empty page; a forged value is the caller's mistake.
		const isOwnId = isId(value, idPrefix)

		if (!isOwnId) {
			throw new Error(`not an id of prefix "${idPrefix}"`)
		}
		return value
	}

	switch (target.dataType) {
		case 'bigint': {
			const tagged = value as {
				$b?: unknown
			}

			if (typeof tagged?.$b !== 'string') {
				throw new Error('not a bigint')
			}

			const isDigits = /^-?\d+$/.test(tagged.$b)

			if (!isDigits) {
				throw new Error('not a bigint')
			}
			return BigInt(tagged.$b)
		}
		case 'boolean':
			if (typeof value !== 'boolean') {
				throw new Error('not a boolean')
			}
			return value
		case 'number': {
			if (typeof value !== 'number') {
				throw new Error('not a number')
			}

			const isFiniteNumber = Number.isFinite(value)

			if (!isFiniteNumber) {
				throw new Error('not a number')
			}
			return value
		}
		default:
			if (typeof value !== 'string') {
				throw new Error('not a string')
			}
			return value
	}
}

function invalidCursor(detail?: string): DatabaseCursorError {
	return new DatabaseCursorError(
		'database.invalid_cursor',
		`cursor is not a cursor this table issued${detail ? ` (${detail})` : ''}`,
	)
}

/**
 * The refusal a read from a cursor met, as the caller's mistake — or
 * `undefined` when it was not one.
 *
 * SQLSTATE class 22 is "data exception": the database could not take a value
 * the statement carried. A read from a cursor carries the cursor's values,
 * so that refusal is a bad cursor, not a broken server. Any other failure —
 * a dropped connection, a missing table — is left as it is.
 */
export function cursorRefusal(error: unknown): DatabaseCursorError | undefined {
	for (
		let current: unknown = error, depth = 0;
		current && depth < 5;
		current = (
			current as {
				cause?: unknown
			}
		).cause,
			depth += 1
	) {
		const code = (
			current as {
				code?: unknown
			}
		).code

		if (typeof code !== 'string') {
			continue
		}

		const isDataException = code.startsWith('22')

		if (isDataException) {
			return Object.assign(
				invalidCursor(
					`the database refused one of its values, SQLSTATE ${code}`,
				),
				{
					cause: error,
				},
			)
		}
	}

	return undefined
}

function toToken(payload: CursorPayload): string {
	return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/**
 * Whether the token fits query-dsl's cap with room to spare for the `inclusive: 1`
 * a turn-around adds to it later — so the turned cursor fits too.
 */
function fits(payload: CursorPayload): boolean {
	return (
		toToken({
			...payload,
			inclusive: 1,
		}).length <= maxCursorLength
	)
}

/**
 * The boundary row as an opaque, URL-safe token.
 *
 * Not signed, and not secret: it holds sort values the caller already has on
 * screen. Forging one only moves the page boundary, and the page is still
 * bounded by the `where` scope and the filters, which never come from it. What
 * is checked is that it belongs here — the table and the sort it was issued
 * for, and a value of the right type per column — because a cursor replayed
 * against another sort reads as a valid position and silently returns the
 * wrong rows. Every refusal is a `DatabaseCursorError` (a `BadRequestError`).
 *
 * Never longer than query-dsl's `maxCursorLength`, because a cursor this
 * server issued must pass the query schema it comes back through. A text
 * sort value has no length bound, so when the values would not fit, the
 * cursor names the boundary row by its key instead (`reference`, a reference
 * cursor) and the read looks the values up — see {@link decodeCursor}.
 *
 * `row` holds the boundary's values by field, a text-carried column as its
 * database text.
 */
export function encodeCursor(
	table: string,
	terms: SortTerm[],
	row: Row,
	primaryKey: string,
): string {
	const valueCursor: CursorPayload = {
		signature: signature(terms),
		table,
		values: terms.map((term) => encodeValue(row[term.field])),
		version: 1,
	}

	const valuesFit = fits(valueCursor)

	if (valuesFit) {
		return toToken(valueCursor)
	}

	const referenceCursor: CursorPayload = {
		reference: encodeValue(row[primaryKey]),
		signature: valueCursor.signature,
		table,
		version: 1,
	}

	// Only a key or a sort signature of thousands of characters gets here:
	// both are the schema's, not the caller's, so this is the developer's to
	// fix, said before a cursor the API would refuse is handed out.
	const referenceFits = fits(referenceCursor)

	if (!referenceFits) {
		throw new Error(
			`[TableRepository] "${table}" cannot issue a cursor of at most ${maxCursorLength} characters: even its "${primaryKey}" key and sort "${valueCursor.signature}" do not fit`,
		)
	}

	return toToken(referenceCursor)
}

/**
 * The same boundary, with the boundary row inside the page read from it.
 *
 * A page that comes back empty hands its own cursor back the other way, so
 * the caller can turn around. Read as it was issued, that cursor excludes its
 * boundary — the last row of the page before — and the turn would come back
 * one row short and one row early. Inclusive, it comes back as exactly the
 * page the caller left.
 */
export function inclusiveCursor(cursor: string): string {
	const payload = JSON.parse(
		Buffer.from(cursor, 'base64url').toString('utf8'),
	) as CursorPayload

	return Buffer.from(
		JSON.stringify({
			...payload,
			inclusive: 1,
		}),
		'utf8',
	).toString('base64url')
}

/**
 * The cursor back, checked against what issued it.
 *
 * A value cursor resolves to its boundary values. A reference cursor
 * resolves to the boundary row's key, checked against the key column; the
 * caller reads the row back by it, inside the same scope as the page.
 */
export function decodeCursor(
	table: string,
	terms: SortTerm[],
	cursor: string,
	columns: Columns,
	primaryKey: string,
): DecodedCursor {
	let payload: CursorPayload

	try {
		payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
	} catch {
		throw invalidCursor()
	}

	// JSON has no `undefined`, so a key that is absent reads as one.
	const isValueList = Array.isArray(payload?.values)
	const byValue = isValueList && payload?.reference === undefined
	const byReference =
		payload?.values === undefined && payload?.reference !== undefined

	if (
		payload?.version !== 1 ||
		!(byValue || byReference) ||
		(payload.inclusive !== undefined && payload.inclusive !== 1)
	) {
		throw invalidCursor()
	}
	if (payload.table !== table) {
		throw new DatabaseCursorError(
			'database.invalid_cursor',
			`cursor was issued for table "${String(payload.table)}", not "${table}"`,
		)
	}
	const expectedSignature = signature(terms)

	if (payload.signature !== expectedSignature) {
		throw new DatabaseCursorError(
			'database.cursor_sort_mismatch',
			`cursor was issued for sort "${String(payload.signature)}", not "${signature(terms)}"`,
		)
	}
	const inclusive = payload.inclusive === 1

	if (byReference) {
		try {
			return {
				inclusive,
				reference: decodeValue(
					column(columns, primaryKey, 'sort'),
					payload.reference,
				),
			}
		} catch (error) {
			throw invalidCursor(`${primaryKey}: ${(error as Error).message}`)
		}
	}

	const boundaryValues = payload.values as unknown[]

	if (boundaryValues.length !== terms.length) {
		throw invalidCursor()
	}

	return {
		inclusive,
		values: terms.map((term, index) => {
			try {
				return decodeValue(
					column(columns, term.field, 'sort'),
					boundaryValues[index],
				)
			} catch (error) {
				throw invalidCursor(`${term.field}: ${(error as Error).message}`)
			}
		}),
	}
}

/**
 * A reference cursor whose boundary row the page's scope no longer holds:
 * removed, soft deleted, or never inside that scope. One answer for all
 * three, so the cursor says nothing about a row the caller cannot read.
 */
export function expiredCursor(): DatabaseCursorError {
	return new DatabaseCursorError('database.cursor_expired')
}
