import { generateId, isId } from '@turystack/fields/id'
import {
	and,
	between,
	type Column,
	count as countRows,
	eq,
	exists,
	getTableColumns,
	getTableUniqueName,
	gt,
	gte,
	ilike,
	inArray,
	is,
	isNotNull,
	isNull,
	like,
	lt,
	lte,
	ne,
	not,
	notBetween,
	notExists,
	notIlike,
	notInArray,
	notLike,
	One,
	or,
	type Relation,
	SQL,
	sql,
	Table,
	type TablesRelationalConfig,
} from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'

import {
	CREATED_BY_COLUMN,
	UPDATED_BY_COLUMN,
	withAuditActor,
} from '@/audit.context.js'
import type { TableRegistrationInput } from '@/database.adapter.interface.js'
import {
	acrossTestMark,
	IS_TEST_COLUMN,
	reachableMark,
	refuseTestMarker,
	withTestMarker,
} from '@/test-context.js'
import { getCurrentTransaction } from '@/transaction.context.js'
import { withoutUndefined } from '@/write-data.js'

import {
	type AggregateMeasures,
	aggregateOrder,
	aggregateSelection,
} from './aggregate.js'
import { enclosed } from './enclosed.js'
import { entityTracker, trackLoaded } from './entity-tracking.js'
import {
	carriesText,
	column,
	cursorRefusal,
	cursorText,
	type DateContext,
	decodeCursor,
	encodeCursor,
	expiredCursor,
	filterCondition,
	inclusiveCursor,
	keysetCondition,
	orderBy,
	type SortTerm,
	searchCondition,
	sortColumns,
	sortTerms,
} from './find-page.js'
import { type RelatedSortMap, relatedTerms } from './related-sort.js'
import {
	keepingTables,
	type RelatedSource,
	type RelatedTarget,
	repositoryOperators,
	sealed,
	WHERE_OPERATORS,
} from './related-tables.js'
import {
	anyDeclaredReaders,
	READER_KINDS,
	RESERVED_READER_PREFIX,
	refuseMalformedReader,
	resolveReaders,
} from './table-readers.js'
import {
	DatabaseRelationMissingError,
	DatabaseStaleRecordError,
	RecordNotCreatedError,
	RecordNotFoundError,
} from './table-repository.errors.js'
import type {
	NotFoundError,
	RepositoryOperators,
	WhereOperators,
} from './table-repository.types.js'
import { markCondition } from './test-mark.js'
import {
	firstUpdatedAt,
	nextUpdatedAt,
	refuseCoarseUpdatedAt,
	refuseUpdatedAt,
	sameUpdatedAt,
	UPDATED_AT_COLUMN,
} from './updated-at.js'

import { idColumnPrefixOf, ownIdPrefixOf } from '@/drizzle/id.column.drizzle.js'
import { type I18nTableMeta, i18nMetaOf } from '@/i18n/i18n.column.js'
import { queryLocale, readLocale } from '@/i18n/i18n.locale.js'
import {
	carryContentLocales,
	EXCLUDED_I18N,
	i18nInsertData,
	i18nReturningKeys,
	i18nUpdateSet,
	localizedName,
	localizeFields,
	needsTranslation,
	projectRow,
	refuseManagedI18nKeys,
	writesI18n,
} from '@/i18n/i18n.repository.js'
import {
	type I18nPublish,
	type I18nRuntime,
	publishAfterCommit,
} from '@/i18n/i18n.runtime.js'

/** Prefix of the extras a cursor page reads its text-carried values into. */
const CURSOR_EXTRA = '__cursor_'

/**
 * PostgreSQL's ceiling on bind parameters in one statement. A multi-row
 * insert spends one per value, so a seed past it fails as a whole unless it is
 * split first.
 */
const MAX_BIND_PARAMETERS = 65_535

// ---------------------------------------------------------------------------
// Internal proxy types (Drizzle runtime shapes)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>

/**
 * The relations a read asked for, set on the entity its row became. An
 * entity's constructor copies the columns it declares and nothing else, so
 * without this every relation read in the same statement was dropped. A
 * relation named like a field or method of the entity would shadow it, and
 * is refused rather than overwritten.
 */
function carryRelations(
	entity: object,
	row: Row,
	config: ReadConfig | undefined,
): object {
	const relations = config?.with as Record<string, unknown> | undefined

	for (const [name, value] of Object.entries(relations ?? {})) {
		if (!value || !(name in row)) {
			continue
		}

		if (name in entity) {
			throw new Error(
				`[TableRepository] relation "${name}" collides with a member of ${entity.constructor.name}`,
			)
		}

		Object.defineProperty(entity, name, {
			configurable: true,
			enumerable: true,
			value: row[name],
			writable: false,
		})
	}

	carryContentLocales(entity, row)

	return entity
}

/** A relation the read marked `required` always has its row. */
function refuseMissing(table: string, name: string, config: ReadConfig): void {
	if (config.required) {
		throw new DatabaseRelationMissingError(table, name)
	}
}

/** A Drizzle relational `where`: a condition, or a callback that builds one. */
type RelationalWhere =
	| SQL
	| ((fields: never, operators: never) => unknown)
	| undefined

type ReadConfig = Record<string, unknown> & {
	columns?: Record<string, boolean>
	lock?: unknown
	reader?: unknown
	unscoped?: boolean
	where?: RelationalWhere
	withDeleted?: boolean
}

/** The column a `one` relation to a table with readers carries its visibility in. */
const READER_VISIBLE = '__reader_visible'

/** `query` and `raw` on a table with readers: the opt-out, written out. */
type OpenOptions = {
	unscoped?: boolean
}

/** A table's filter for one reader kind, its types erased. */
type ReaderFilterFn = (
	fields: Record<string, unknown>,
	reader: unknown,
	operators: RepositoryOperators,
) => SQL | undefined

/** The call's reader, bound: its condition over the columns it is handed. */
type ReaderScope = (fields: Record<string, unknown>) => SQL | undefined

/** The relational config Drizzle keeps on the client. */
type RelationalConfig = {
	schema: TablesRelationalConfig
	tableNamesMap: Record<string, string>
}

interface QueryProxy {
	findMany: (config?: unknown) => Promise<Row[]>
	findFirst: (config?: unknown) => Promise<Row | undefined>
}

/** A built statement: awaited it runs, `toSQL()` shows what it would bind. */
type BuiltQuery = Promise<Row[]> & {
	toSQL: () => {
		params: unknown[]
	}
}

interface InsertChain {
	returning: (fields?: Record<string, unknown>) => BuiltQuery
	onConflictDoUpdate: (options: ConflictOptions) => InsertChain
}

/** Drizzle's `onConflictDoUpdate` config, as the repository builds it. */
type ConflictOptions = {
	target: unknown[]
	set: Record<string, unknown>
	setWhere?: SQL
	targetWhere?: SQL
}

interface MutationChain {
	where: (condition: SQL) => {
		returning: (fields?: Record<string, unknown>) => Promise<Row[]>
	}
}

interface SelectChain extends Promise<Row[]> {
	where: (condition: SQL) => SelectChain
	limit: (n: number) => SelectChain
	groupBy: (...columns: unknown[]) => SelectChain
	orderBy: (...columns: unknown[]) => SelectChain
	for: (strength: 'update') => Promise<Row[]>
}

interface DatabaseProxy {
	execute: (query: SQL) => Promise<{
		rows: Row[]
	}>
	query: Record<string, QueryProxy>
	insert: (table: Table) => {
		values: (data: unknown) => InsertChain
	}
	update: (table: Table) => {
		set: (data: unknown) => MutationChain
	}
	delete: (table: Table) => MutationChain
	/** On a transaction handle, a savepoint. */
	transaction: <T>(work: (transaction: unknown) => Promise<T>) => Promise<T>
	select: (fields?: Record<string, unknown>) => {
		from: (table: Table) => SelectChain
	}
}

// ---------------------------------------------------------------------------
// TableRepository
// ---------------------------------------------------------------------------

/** Whether a read of the table leaves its test rows out. */
function marksReads(table: Table): boolean {
	return markCondition(getTableColumns(table), 'read') !== undefined
}

/** What {@link keepBoundary} needs of Drizzle's select builder. */
type OpenSelect = Record<string, (...input: unknown[]) => unknown> & {
	config: {
		where?: SQL
	}
}

/** The joins that keep a row of the joined table with no row before it. */
const KEEPING_JOINS = [
	'fullJoin',
	'rightJoin',
]
const OPEN_JOINS = [
	...KEEPING_JOINS,
	'innerJoin',
	'leftJoin',
]

/**
 * Keeps an open select on this side of the test mark, whatever the caller
 * chains. Every table's mark joins the `where`, and the `on` of the joins it
 * decides. `is not true`, not `= false`: a side an outer join left empty has
 * no mark, and its row stays. Drizzle replaces the `where` of the call before,
 * so the builder's own methods are wrapped.
 */
function keepBoundary(query: unknown, table: Table): unknown {
	const select = query as OpenSelect
	const where = select.where.bind(select)
	const marks: SQL[] = []
	let own: SQL | undefined

	/** The mark of a joined table; a subquery or raw SQL is the caller's. */
	const markOf = (joined: unknown): SQL | undefined => {
		const mark = is(joined, Table)
			? getTableColumns(joined)[IS_TEST_COLUMN]
			: undefined

		return mark && reachableMark('read') === false
			? sql`${mark} is not true`
			: undefined
	}
	const keep = (mark: SQL | undefined) => {
		if (mark) {
			marks.push(mark)
			select.config.where = and(own, ...marks)
		}
	}

	keep(markOf(table))
	select.where = (condition) => {
		where(condition)
		own = enclosed(select.config.where)
		select.config.where = and(own, ...marks)

		return select
	}

	for (const name of OPEN_JOINS) {
		const join = select[name].bind(select)

		select[name] = (joined, on) => {
			const mark = markOf(joined)
			const before = KEEPING_JOINS.includes(name) ? marks : []
			const guards = [
				...before,
				...(mark
					? [
							mark,
						]
					: []),
			]

			if (guards.length === 0) {
				return join(joined, on)
			}

			join(
				joined,
				typeof on === 'function'
					? (fields: unknown) => and(enclosed(on(fields)), ...guards)
					: and(enclosed(on as SQL), ...guards),
			)
			keep(mark)

			return select
		}
	}

	const crossJoin = select.crossJoin.bind(select)

	select.crossJoin = (joined) => {
		crossJoin(joined)
		keep(markOf(joined))

		return select
	}

	return select
}

export class TableRepository {
	private readonly _pkColumn: string
	private readonly _pkHasDefault: boolean
	/** The prefix the key is made with, when it is `schema.id(prefix)`. */
	private readonly _idPrefix?: string
	/**
	 * The prefix every value of the key carries — `schema.id`'s, or an
	 * `idRef` key's (a 1:1 extension keyed by its parent's id).
	 */
	private readonly _keyPrefix?: string
	private readonly _entity?: new (
		row: Row,
	) => object
	private readonly _softDelete?: string
	/** The table's i18n fields, when it declares any (`schema.i18nText`). */
	private readonly _i18n?: I18nTableMeta
	/** What `related` resolves a relation and its soft delete through. */
	private readonly _related: RelatedSource = {
		config: () => this._relationalConfig() as RelationalConfig,
		relation: (table, name) => this._relation(table, name),
		softDelete: (table) => this._registrations[table]?.softDelete,
	}
	/** The filter per reader kind, when the table registered `readers`. */
	private readonly _readers?: Readonly<Record<string, ReaderFilterFn>>
	/**
	 * Whether any table can carry readers: this one, one of the
	 * registration, or any declared in the process. Read on each call, so a
	 * declaration imported after boot counts.
	 */
	private get _anyReaders(): boolean {
		return (
			this._readers !== undefined ||
			anyDeclaredReaders() ||
			Object.values(this._registrations).some(
				(entry) => entry?.readers !== undefined,
			)
		)
	}

	/**
	 * @param registrations every table's registration, by schema key — what
	 * `with` reads to filter a soft-delete child and hydrate its entity.
	 * @param _i18nRuntime how an i18n write requests its translation; a table
	 * with i18n fields refuses to write them without one.
	 */
	constructor(
		private readonly _getDatabase: () => unknown,
		private readonly _tableName: string,
		private readonly _table: Table,
		registration: TableRegistrationInput = {},
		private readonly _registrations: Record<
			string,
			TableRegistrationInput
		> = {},
		private readonly _i18nRuntime?: I18nRuntime,
	) {
		const columns = getTableColumns(this._table)
		const pk = Object.entries(columns).find(
			([_, col]) =>
				(
					col as unknown as {
						primary: boolean
					}
				).primary,
		)

		if (!pk) {
			throw new Error(
				`[TableRepository] table "${_tableName}" has no primary key`,
			)
		}

		if (registration.softDelete && !columns[registration.softDelete]) {
			throw new Error(
				`[TableRepository] table "${_tableName}" has no "${registration.softDelete}" column to soft delete with`,
			)
		}

		refuseCoarseUpdatedAt(columns, _tableName)

		for (const [key, column] of Object.entries(columns)) {
			const names = [
				key,
				(
					column as unknown as {
						name: string
					}
				).name,
			]

			if (names.some((name) => name.startsWith(RESERVED_READER_PREFIX))) {
				throw new Error(
					`[TableRepository] table "${_tableName}" has a column "${key}", and names starting with "${RESERVED_READER_PREFIX}" are the repository's — rename it`,
				)
			}
		}

		this._pkColumn = pk[0]
		this._pkHasDefault = (
			pk[1] as unknown as {
				hasDefault: boolean
			}
		).hasDefault
		this._idPrefix = ownIdPrefixOf(pk[1] as Column)
		this._keyPrefix = idColumnPrefixOf(pk[1] as Column)
		this._entity = registration.entity as typeof this._entity
		this._softDelete = registration.softDelete
		this._i18n = i18nMetaOf(this._table)

		for (const field of Object.keys(registration.i18n ?? {})) {
			if (!this._i18n?.fields[field]) {
				throw new Error(
					`[TableRepository] table "${_tableName}" registers i18n hints for "${field}", which is not declared with schema.i18nText`,
				)
			}
		}

		// Readers travel with the table: the ones the register passed, else
		// the ones defineReaders declared for it — never none when some were.
		const readers = resolveReaders(
			this._table,
			registration.readers,
			_tableName,
		)

		if (readers) {
			this._readers = this._checkReaders(readers)
		}
	}

	/** The Drizzle table, for `query` joins and conditions. */
	get table(): Table {
		return this._table
	}

	// -----------------------------------------------------------------------
	// Queries
	// -----------------------------------------------------------------------

	async findMany(config?: ReadConfig): Promise<unknown[]> {
		return this._findMany('findMany', this._readerConfig('findMany', config))
	}

	async findFirst(config?: ReadConfig): Promise<unknown> {
		return this._findFirst('findFirst', this._readerConfig('findFirst', config))
	}

	/** `findMany` once the reader is folded into the `where`. */
	private async _findMany(
		method: string,
		config: ReadConfig | undefined,
	): Promise<unknown[]> {
		await this._lockRows(method, config)

		const rows = await this._readRows(config)

		return rows.map((row) => this._hydrate(row, config))
	}

	/**
	 * `findFirst` once the reader is folded into the `where` — also what the
	 * repository's own refetch after a write reads with: the row it just
	 * wrote is not a read on anyone's behalf.
	 */
	private async _findFirst(
		method: string,
		config: ReadConfig | undefined,
	): Promise<unknown> {
		await this._lockRows(method, config)

		const database = this._database()
		const row = await database.query[this._tableName].findFirst(
			this._readConfig(config),
		)

		if (!row) {
			return row
		}

		this._settleRelations(this._tableName, row, config)

		return this._hydrate(row, config)
	}

	// -----------------------------------------------------------------------
	// findPage
	// -----------------------------------------------------------------------

	async findPage(options: {
		filter?: Record<string, unknown>
		now?: Date
		pagination:
			| {
					limit: number
					mode: 'page'
					page: number
			  }
			| {
					cursor?: {
						direction: 'next' | 'previous'
						value: string
					}
					limit: number
					mode: 'cursor'
			  }
		search?: {
			fields: readonly string[]
			mode: 'contains' | 'exact' | 'starts_with'
			term: string
		}
		reader?: unknown
		relatedSort?: RelatedSortMap
		sort?: readonly SortTerm[]
		timeZone?: string
		where?: unknown
		with?: Record<string, unknown>
		withDeleted?: boolean
	}): Promise<{
		data: unknown[]
		meta: Record<string, unknown>
	}> {
		// Refused before anything is built: a page read on a table that
		// declares readers is filtered by one, and the filter is ANDed into
		// every statement below — the page, its count, the cursor's boundary.
		const readerScope = this._readerScope(
			'findPage',
			options.reader,
			options.with !== undefined || options.relatedSort !== undefined,
		)
		const pageScope = (fields: Record<string, unknown>, operators: unknown) =>
			and(
				this._scope(options.where, fields, operators),
				sealed(readerScope?.(this._localized(fields))),
			)

		options = this._localizedPage({
			...options,
			sort: relatedTerms(options.sort, options.relatedSort, {
				readerFilter: (name, target) =>
					this._relatedReader(name, target, options.reader),
				source: this._related,
				table: this._tableName,
				withDeleted: options.withDeleted,
			}),
		})
		const { pagination } = options
		const columns = getTableColumns(this._table)
		const terms = sortTerms(options.sort, this._pkColumn)
		const sorted = sortColumns(columns, terms)

		for (const term of terms) {
			const type = column(sorted, term.field, 'sort').dataType

			// A JSON or array value has no order a cursor could resume from.
			if (type === 'json' || type === 'array') {
				throw new Error(
					`[TableRepository] findPage cannot sort by "${term.field}": a ${type} column has no order to page by`,
				)
			}
		}

		// Sort values read alongside the row: the ones the cursor carries as
		// database text, so the boundary is the value the row holds — see
		// `carriesText` — and the ones of a relation, which the row does not have.
		const carried = terms.filter(
			(term) => term.related || carriesText(sorted[term.field] as never),
		)
		const extras = (fields: Record<string, unknown>) => {
			const values = sortColumns(fields, terms)

			return Object.fromEntries(
				carried.map((term) => {
					const name = `${CURSOR_EXTRA}${term.field}`
					const value = values[term.field] as Column

					return [
						name,
						(carriesText(value) ? cursorText(value) : sql`${value}`).as(name),
					]
				}),
			)
		}
		const context: DateContext = {
			now: options.now ?? new Date(),
			timeZone: options.timeZone ?? 'UTC',
		}
		const search = options.search && {
			...options.search,
			fields: [
				...options.search.fields,
			],
		}
		const scope = (fields: Record<string, unknown>, operators: unknown) =>
			and(
				pageScope(fields, operators),
				filterCondition(fields as never, options.filter, context),
				searchCondition(fields as never, search),
			)
		const read = (where: typeof scope, limit: number, reverse: boolean) => ({
			...(carried.length > 0 && pagination.mode === 'cursor'
				? {
						extras,
					}
				: {}),
			limit,
			orderBy: (fields: Record<string, unknown>) =>
				orderBy(sortColumns(fields, terms), terms, reverse),
			reader: options.reader,
			where,
			with: options.with,
			withDeleted: options.withDeleted,
		})

		if (pagination.mode === 'page') {
			// Built before either statement starts. Building it is where a bad
			// call is refused — an undefined scope value, a column the table
			// does not have — and a refusal thrown while the page read is
			// already in flight leaves that read's rejection with nobody to
			// catch it, which takes the process down.
			const condition = scope(
				columns,
				this._operators(this._tableName, columns),
			)

			// Two statements, not a `count(*) over ()` on the page: a page past
			// the last one has no row to carry the window's total, and the total
			// is still owed. Started together, so the count adds no round trip
			// on a pool. Under READ COMMITTED each statement still reads its own
			// snapshot, so a write landing between them can make the total and
			// the page disagree by that write — the price of not locking.
			const [rows, total] = await Promise.all([
				this._readRows({
					...read(scope, pagination.limit, false),
					offset: (pagination.page - 1) * pagination.limit,
				}),
				this._countWhere(condition, options.withDeleted),
			])

			return {
				data: rows.map((row) =>
					this._hydrate(row, {
						with: options.with,
					}),
				),
				meta: {
					limit: pagination.limit,
					mode: 'page',
					page: pagination.page,
					total_items: total,
					total_pages: Math.ceil(total / pagination.limit),
				},
			}
		}

		const reverse = pagination.cursor?.direction === 'previous'
		const decoded = pagination.cursor
			? decodeCursor(
					this._tableName,
					terms,
					pagination.cursor.value,
					sorted,
					this._pkColumn,
				)
			: undefined
		const sortValue = (row: Row, term: SortTerm) => {
			if (!carried.includes(term)) {
				return row[term.field]
			}

			const value = row[`${CURSOR_EXTRA}${term.field}`]
			const target = sorted[term.field] as Column

			// An extra comes as the driver read it, a column's value as Drizzle did.
			return value === null || carriesText(target)
				? value
				: target.mapFromDriverValue(value)
		}

		// A reference cursor names the boundary row by its key. Its sort values
		// are read back under the page's own `where` scope, reader and
		// soft-delete rule, so the key of a row outside that scope — or one the
		// reader cannot see — moves no boundary: it is the same "expired" as a
		// row removed since. Filters and search are left out on purpose — a
		// value cursor ignores them too, and a row edited out of the filter
		// still marks a valid position.
		let boundary = decoded?.values

		if (decoded?.reference !== undefined) {
			const reference = decoded.reference
			let found: Row[]

			try {
				found = await this._readRows({
					columns: Object.fromEntries(
						terms
							.filter((term) => !term.related)
							.map((term) => [
								term.field,
								true,
							]),
					),
					...(carried.length > 0
						? {
								extras,
							}
						: {}),
					limit: 1,
					where: (fields: Record<string, unknown>, operators: unknown) =>
						and(
							pageScope(fields, operators),
							eq(fields[this._pkColumn] as never, reference),
						),
					withDeleted: options.withDeleted,
				})
			} catch (error) {
				const refusal = cursorRefusal(error)

				throw refusal || error
			}

			const row = found[0]

			if (!row) {
				throw expiredCursor()
			}

			boundary = terms.map((term) => sortValue(row, term))
		}

		const inclusive = decoded?.inclusive ?? false
		const where = boundary
			? (fields: Record<string, unknown>, operators: unknown) =>
					and(
						scope(fields, operators),
						keysetCondition(
							sortColumns(fields, terms),
							terms,
							boundary,
							reverse,
							inclusive,
						),
					)
			: scope

		// One row past the page says whether another page follows, without a
		// count. A value the database refuses here came from the cursor, so
		// that refusal is the caller's — see `cursorRefusal`.
		let fetched: Row[]

		try {
			fetched = await this._readRows(read(where, pagination.limit + 1, reverse))
		} catch (error) {
			if (!boundary) {
				throw error
			}

			const refusal = cursorRefusal(error)

			throw refusal || error
		}
		const more = fetched.length > pagination.limit
		const rows = fetched.slice(0, pagination.limit)

		if (reverse) {
			rows.reverse()
		}

		const cursorOf = (row: Row | undefined) =>
			row
				? encodeCursor(
						this._tableName,
						terms,
						{
							...row,
							...Object.fromEntries(
								carried.map((term) => [
									term.field,
									sortValue(row, term),
								]),
							),
						},
						this._pkColumn,
					)
				: undefined

		// Walking forward, a page after exists when the extra row came back,
		// and a page before exists whenever this one started from a cursor.
		// Walking back is the mirror: the page after is the one just left.
		//
		// A page that came back empty — its boundary is past everything left,
		// the rows after it gone since — hands the incoming cursor back the
		// other way, inclusive, so turning around returns exactly the page the
		// caller came from. A page read from that inclusive cursor is the end
		// of the walk on the side it was turned from: nothing lay there.
		let turn: string | undefined

		if (pagination.cursor) {
			turn = inclusiveCursor(pagination.cursor.value)
		}
		const next = reverse
			? inclusive
				? undefined
				: (cursorOf(rows[rows.length - 1]) ?? turn)
			: more
				? cursorOf(rows[rows.length - 1])
				: undefined
		const previous = reverse
			? more
				? cursorOf(rows[0])
				: undefined
			: boundary && !inclusive
				? (cursorOf(rows[0]) ?? turn)
				: undefined

		for (const row of rows) {
			for (const term of carried) {
				delete row[`${CURSOR_EXTRA}${term.field}`]
			}
		}

		return {
			data: rows.map((row) =>
				this._hydrate(row, {
					with: options.with,
				}),
			),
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

	async findFirstOrThrow(
		config: ReadConfig,
		error: NotFoundError,
	): Promise<unknown> {
		return this._orThrow(await this.findFirst(config), error)
	}

	async findById(id: unknown, options?: ReadConfig): Promise<unknown> {
		return this._findFirst(
			'findById',
			this._readerConfig('findById', {
				...options,
				where: this._pkEq(id),
			}),
		)
	}

	async findByIdOrThrow(
		id: unknown,
		error: NotFoundError,
		options?: ReadConfig,
	): Promise<unknown> {
		return this._orThrow(await this.findById(id, options), error)
	}

	async findManyByIds(
		ids: unknown[],
		options?: ReadConfig,
	): Promise<unknown[]> {
		// The reader is checked even for an empty list: whether a call is
		// refused cannot depend on how many ids it happened to carry.
		this._readerScope('findManyByIds', options?.reader)

		// `IN ()` is not SQL. An empty list matches nothing, and saying so here
		// costs no round trip.
		if (ids.length === 0) {
			return []
		}

		return this._findMany(
			'findManyByIds',
			this._readerConfig('findManyByIds', {
				...options,
				where: this._pkIn(ids),
			}),
		)
	}

	async count(options?: {
		reader?: unknown
		where?: unknown
		withDeleted?: boolean
	}): Promise<number> {
		const readerScope = this._readerScope('count', options?.reader)
		const database = this._database()
		const query = database
			.select({
				count: countRows(),
			})
			.from(this._table)
		const condition = this._live(
			this._withReader(this._evaluateWhere(options?.where), readerScope),
			options?.withDeleted,
		)

		const result = condition ? await query.where(condition) : await query

		return Number(result[0].count)
	}

	async exists(options: {
		reader?: unknown
		where: unknown
		withDeleted?: boolean
	}): Promise<boolean> {
		const readerScope = this._readerScope('exists', options.reader)
		const database = this._database()
		const condition = this._evaluateWhere(options.where)

		if (!condition) {
			throw new Error(
				'[TableRepository] where condition is required for exists',
			)
		}

		const result = await database
			.select({
				_: sql`1`,
			})
			.from(this._table)
			.where(
				this._live(
					this._withReader(condition, readerScope),
					options.withDeleted,
				) as SQL,
			)
			.limit(1)

		return result.length > 0
	}

	/**
	 * Rows per value of `by`, under `findPage`'s predicate minus the filter on
	 * `by` itself — one `GROUP BY` statement, every value keyed.
	 */
	async countBy(options: {
		by: string
		filter?: Record<string, unknown>
		now?: Date
		search?: {
			fields: readonly string[]
			mode: 'contains' | 'exact' | 'starts_with'
			term: string
		}
		reader?: unknown
		timeZone?: string
		where?: unknown
		withDeleted?: boolean
	}): Promise<{
		by: Record<string, number>
		total: number
	}> {
		const readerScope = this._readerScope('countBy', options.reader)

		options = this._localizedPage(options)
		const columns = getTableColumns(this._table)
		const target = column(columns as never, options.by, 'countBy')
		const values = this._countByValues(options.by, target)
		// Every tab keeps its number while one of them is selected: the filter
		// on the counted column is the one filter a count by it ignores.
		const { [options.by]: _ignored, ...filter } = options.filter ?? {}
		const live = this._listCondition(
			{
				...options,
				filter,
			},
			readerScope,
		)
		const query = this._database()
			.select({
				count: countRows(),
				value: target,
			})
			.from(this._table)
		const rows = await (live ? query.where(live) : query).groupBy(target)

		const by = Object.fromEntries(
			values.map((value) => [
				value,
				0,
			]),
		) as Record<string, number>
		let total = 0

		for (const row of rows) {
			const count = Number(row.count)

			total += count

			// NULL is no value of the set: the row counts in `total` only.
			if (row.value === null || row.value === undefined) {
				continue
			}

			by[String(row.value)] = count
		}

		return {
			by,
			total,
		}
	}

	/**
	 * Counts, sums, averages and extremes per group, under `findPage`'s
	 * predicate — one `GROUP BY` statement; with no `by`, one row over every
	 * row that matches.
	 */
	async aggregate(
		options: AggregateMeasures & {
			filter?: Record<string, unknown>
			limit?: number
			now?: Date
			reader?: unknown
			search?: {
				fields: readonly string[]
				mode: 'contains' | 'exact' | 'starts_with'
				term: string
			}
			sort?: readonly {
				direction: 'asc' | 'desc'
				field: string
			}[]
			timeZone?: string
			where?: unknown
			withDeleted?: boolean
		},
	): Promise<Row[]> {
		const readerScope = this._readerScope('aggregate', options.reader)
		const columns = getTableColumns(this._table)
		const operators = this._operators(this._tableName, columns)
		const { fields, groups, positions } = aggregateSelection(
			this._localized(columns),
			options,
			{
				condition: (where) => this._scope(where, columns, operators),
				timeZone: options.timeZone,
			},
		)
		const { filter, search } = this._localizedPage({
			filter: options.filter,
			search: options.search,
		})
		const live = this._listCondition(
			{
				...options,
				filter,
				search,
			},
			readerScope,
		)
		const query = this._database().select(fields).from(this._table)

		if (live) {
			query.where(live)
		}

		// With no group there is one row, and nothing to order or cut.
		if (groups.length === 0) {
			return query
		}

		query.groupBy(...groups).orderBy(...aggregateOrder(positions, options.sort))

		return options.limit === undefined ? query : query.limit(options.limit)
	}

	// -----------------------------------------------------------------------
	// Open builders
	// -----------------------------------------------------------------------

	query(
		fieldsOrOptions?: ((columns: Record<string, unknown>) => Row) | OpenOptions,
		options?: OpenOptions,
	): unknown {
		const fields =
			typeof fieldsOrOptions === 'function' ? fieldsOrOptions : undefined

		this._refuseUnscoped(
			'query',
			typeof fieldsOrOptions === 'function' ? options : fieldsOrOptions,
		)

		const database = this._database()

		return keepBoundary(
			fields
				? database
						.select(fields(getTableColumns(this._table)))
						.from(this._table)
				: database.select().from(this._table),
			this._table,
		)
	}

	async raw(query: SQL, options?: OpenOptions): Promise<Row[]> {
		this._refuseUnscoped('raw', options)

		const result = await this._database().execute(query)

		return result.rows
	}

	/**
	 * The open builders apply no reader. On a table that declares readers
	 * they are refused unless the call says so — `{ unscoped: true }` — so
	 * reading past the filter is a decision written where it is made.
	 */
	private _refuseUnscoped(method: string, options: OpenOptions | undefined) {
		if (this._readers && options?.unscoped !== true) {
			throw new Error(
				`[TableRepository] ${method} on "${this._tableName}" reads past its readers (${Object.keys(this._readers).join(', ')}) — use a filtered read with a reader, or pass { unscoped: true } to say this one is meant to read every row`,
			)
		}
	}

	/**
	 * Builds the entity from a row, or hands the row back when the table
	 * registered none — a pivot or a log has no domain shape to become.
	 */
	toEntity(row: Row): unknown {
		const projected = this._project(row)

		if (!this._entity) {
			return projected
		}

		const entity = trackLoaded(new this._entity(projected))

		carryContentLocales(entity, projected)

		return entity
	}

	// -----------------------------------------------------------------------
	// Mutations
	// -----------------------------------------------------------------------

	async insert(
		data: Row,
		options?: {
			reader?: unknown
			unscoped?: boolean
			returning?: Record<string, boolean>
			with?: Record<string, unknown>
		},
	): Promise<unknown> {
		const check = this._writeCheck(
			'insert',
			options?.reader,
			options?.with,
			options?.unscoped,
		)
		const publish = await this._i18nPublisher([
			data,
		])
		const createData = this._stampInsert(this._autoGeneratePk(data))

		if (options?.with) {
			const [inserted] = await this._checkedWrite('insert', check, (database) =>
				database.insert(this._table).values(createData).returning(),
			)

			if (inserted) {
				this._requestTranslations(
					[
						inserted,
					],
					publish,
					undefined,
				)
			}

			// By the key the database returned: a pk filled by a column default
			// was never in `createData`.
			const result = await this._refetch(inserted?.[this._pkColumn], {
				columns: options?.returning,
				reader: options?.reader,
				with: options?.with,
			})

			if (!result) {
				throw new RecordNotCreatedError(this._tableName)
			}
			return result
		}

		const returning = this._i18nReturning(options?.returning, publish)
		const rows = this._dropCheckKey(
			this._requestTranslations(
				await this._checkedWrite('insert', check, (database) => {
					const chain = database.insert(this._table).values(createData)

					return returning
						? chain.returning(
								this._mapReturning(this._withKey(returning, check)),
							)
						: chain.returning()
				}),
				publish,
				options?.returning,
			),
			options?.returning,
			check,
		)

		if (!rows[0]) {
			throw new RecordNotCreatedError(this._tableName)
		}
		return this._written(rows[0], options?.returning)
	}

	async insertMany(
		data: Row[],
		options?: {
			chunkSize?: number
			reader?: unknown
			unscoped?: boolean
			returning?: Record<string, boolean>
		},
	): Promise<unknown[]> {
		const chunkSize = options?.chunkSize ?? this._defaultChunkSize()

		const isInteger = Number.isInteger(chunkSize)

		if (!isInteger || chunkSize < 1) {
			throw new Error(
				`[TableRepository] chunkSize must be a positive integer, got ${chunkSize}`,
			)
		}

		const check = this._writeCheck(
			'insertMany',
			options?.reader,
			undefined,
			options?.unscoped,
		)
		const publish = await this._i18nPublisher(data)
		const returning = this._i18nReturning(options?.returning, publish)
		const rows = data.map((d) => this._stampInsert(this._autoGeneratePk(d)))
		const inserted = await this._checkedWrite(
			'insertMany',
			check,
			async (database) => {
				const written: Row[] = []

				for (let index = 0; index < rows.length; index += chunkSize) {
					const chain = database
						.insert(this._table)
						.values(rows.slice(index, index + chunkSize))

					written.push(
						...(returning
							? await chain.returning(
									this._mapReturning(this._withKey(returning, check)),
								)
							: await chain.returning()),
					)
				}

				return written
			},
		)

		return this._dropCheckKey(
			this._requestTranslations(inserted, publish, options?.returning),
			options?.returning,
			check,
		).map((row) => this._written(row, options?.returning))
	}

	async updateMany(options: {
		where: unknown
		data: Row
		reader?: unknown
		returning?: Record<string, boolean>
	}): Promise<unknown[]> {
		const where = this._scopedWrite('updateMany', options.where, options.reader)
		const publish = await this._i18nPublisher([
			options.data,
		])
		const rows = this._requestTranslations(
			await this._update({
				data: options.data,
				returning: this._i18nReturning(options.returning, publish),
				where,
			}),
			publish,
			options.returning,
		)

		return rows.map((row) => this._written(row, options.returning))
	}

	async updateById(
		id: unknown,
		data: Row,
		options?: {
			reader?: unknown
			returning?: Record<string, boolean>
			with?: Record<string, unknown>
		},
	): Promise<unknown> {
		const where = this._byKey(
			'updateById',
			this._pkEq(id),
			options?.reader,
			options?.with !== undefined,
		)

		this._refuseWith(options?.with, options?.reader)

		const publish = await this._i18nPublisher([
			data,
		])

		if (options?.with) {
			const updated = this._requestTranslations(
				await this._update({
					data,
					where,
				}),
				publish,
				undefined,
			)

			if (!updated[0]) {
				throw new RecordNotFoundError(this._tableName)
			}

			const result = await this._refetch(id, {
				columns: options?.returning,
				reader: options?.reader,
				with: options?.with,
			})

			if (!result) {
				throw new RecordNotFoundError(this._tableName)
			}
			return result
		}

		const rows = this._requestTranslations(
			await this._update({
				data,
				returning: this._i18nReturning(options?.returning, publish),
				where,
			}),
			publish,
			options?.returning,
		)

		if (!rows[0]) {
			throw new RecordNotFoundError(this._tableName)
		}
		return this._written(rows[0], options?.returning)
	}

	/**
	 * Writes back an entity this repository loaded: only the fields that
	 * differ from what was read. With none dirty nothing is written —
	 * `updated_at` included — and the entity comes back as it is; `touch`
	 * writes the version anyway, for an aggregate that changed through another
	 * table.
	 *
	 * The write is conditioned on the `updated_at` the entity was loaded with,
	 * so a row another write changed since is refused
	 * (`DatabaseStaleRecordError`) instead of overwritten — the `before` of the
	 * entity's `changes()` is then always what the row held. The entity comes
	 * back with the row as written, `updated_at` restamped, and a fresh
	 * snapshot.
	 */
	async update(
		entity: object,
		options?: {
			reader?: unknown
			touch?: boolean
		},
	): Promise<unknown> {
		const readerScope = this._readerScope('update', options?.reader)
		const tracker = this._trackerFor(entity)
		const columns = getTableColumns(this._table) as Record<string, Column>
		const dirty = tracker.dirtyFields(entity)

		if (dirty.length === 0 && !options?.touch) {
			return entity
		}

		const current = entity as Row
		const data: Row = {}

		for (const field of dirty) {
			if (field === this._pkColumn || field === UPDATED_AT_COLUMN) {
				throw new Error(
					`[TableRepository] update on "${this._tableName}" got ${field} changed on the entity — the key never changes and the repository stamps ${UPDATED_AT_COLUMN}`,
				)
			}

			if (!columns[field]) {
				throw new Error(
					`[TableRepository] update on "${this._tableName}" got "${field}" changed, which is not a column of the table`,
				)
			}

			// A field cleared to `undefined` is cleared in the row: a write
			// skips `undefined`, and the change would be lost.
			data[field] = current[field] ?? null
		}

		const version = columns[UPDATED_AT_COLUMN]
		const loaded = version
			? tracker.persisted(entity, UPDATED_AT_COLUMN)
			: undefined
		// The loaded version, as the column reads it: a `Date`, or the stored
		// text in `string` mode. An entity that does not carry `updated_at`
		// cannot be checked, and is last-writer-wins on its dirty fields.
		const key = this._withReader(
			this._pkEq(current[this._pkColumn]),
			readerScope,
		) as SQL
		const condition =
			version && (loaded instanceof Date || typeof loaded === 'string')
				? and(key, sameUpdatedAt(version, loaded))
				: key
		const publish = await this._i18nPublisher([
			data,
		])
		const [row] = this._requestTranslations(
			await this._update({
				data,
				touch: true,
				where: condition,
			}),
			publish,
			undefined,
		)

		if (!row) {
			// Read under the same reader: a row it cannot see is not found,
			// never "stale" — that would say the row exists. A plain select,
			// not the relational query, whose alias rewrite would reach into a
			// reader's subquery.
			const [exists] = await this._database()
				.select({
					[this._pkColumn]: getTableColumns(this._table)[this._pkColumn],
				})
				.from(this._table)
				.where(this._live(key, false, 'write') as SQL)
				.limit(1)

			throw exists === undefined
				? new RecordNotFoundError(this._tableName)
				: new DatabaseStaleRecordError(this._tableName)
		}

		const written = this.toEntity(row) as Row

		for (const field of Object.keys(written)) {
			if (typeof written[field] !== 'function' && field in current) {
				current[field] = written[field]
			}
		}

		tracker.track(entity)

		return entity
	}

	async deleteMany(options: {
		where: unknown
		reader?: unknown
		returning?: Record<string, boolean>
	}): Promise<unknown[]> {
		this._refuseOnSoftDelete('deleteMany')

		const rows = await this._delete(
			this._scopedWrite('deleteMany', options.where, options.reader),
			'delete',
			options.returning,
		)

		return rows.map((row) => this._written(row, options.returning))
	}

	async deleteById(
		id: unknown,
		options?: {
			reader?: unknown
		},
	): Promise<unknown> {
		this._refuseOnSoftDelete('deleteById')

		const rows = await this._delete(
			this._byKey('deleteById', this._pkEq(id), options?.reader),
			'delete',
		)

		if (!rows[0]) {
			throw new RecordNotFoundError(this._tableName)
		}
		return this.toEntity(rows[0])
	}

	async deleteManyByIds(
		ids: unknown[],
		options?: {
			reader?: unknown
		},
	): Promise<number> {
		this._refuseOnSoftDelete('deleteManyByIds')

		const readerScope = this._readerScope('deleteManyByIds', options?.reader)

		if (ids.length === 0) {
			return 0
		}

		if (!readerScope) {
			return this._deleteCount(this._pkIn(ids), 'delete')
		}

		// With a reader, all or nothing: an id the reader cannot see — another
		// tenant's, or none at all — is the same not found, and undoes the
		// rest. A repeated id counts once.
		const unique = [
			...new Set(ids),
		]
		const condition = this._withMark(
			this._withReader(this._pkIn(unique), readerScope),
			'write',
		) as SQL

		return this._database().transaction(async (transaction) => {
			const removed = await (transaction as DatabaseProxy)
				.delete(this._table)
				.where(condition)
				.returning({
					[this._pkColumn]: getTableColumns(this._table)[this._pkColumn],
				})

			if (removed.length !== unique.length) {
				throw new RecordNotFoundError(this._tableName)
			}

			return removed.length
		})
	}

	async upsert(options: {
		data: Row
		target: string[]
		set?: Row
		targetWhere?: unknown
		where?: unknown
		reader?: unknown
		returning?: Record<string, boolean>
		with?: Record<string, unknown>
	}): Promise<unknown> {
		if (options.target.length === 0) {
			throw new Error(
				'[TableRepository] upsert needs at least one target column — ON CONFLICT () is not SQL',
			)
		}

		const readerScope = this._readerScope(
			'upsert',
			options.reader,
			options.with !== undefined,
		)
		const check = readerScope?.(this._localized(getTableColumns(this._table)))

		this._refuseWith(options.with, options.reader)

		const publish = await this._i18nPublisher([
			options.data,
			options.set ?? {},
		])
		const createData = this._stampInsert(this._autoGeneratePk(options.data))
		const conflictOptions = this._conflict(
			options,
			options.set ?? this._defaultSet(options),
			readerScope,
		)
		const chain = (database: DatabaseProxy) =>
			database
				.insert(this._table)
				.values(createData)
				.onConflictDoUpdate(conflictOptions)

		if (options.with) {
			const [written] = await this._checkedWrite('upsert', check, (database) =>
				chain(database).returning(),
			)

			if (written) {
				this._requestTranslations(
					[
						written,
					],
					publish,
					undefined,
				)
			}

			if (!written) {
				throw this._upsertSkipped('upsert', 0, 1, readerScope)
			}

			// By the key the database returned: on a conflict it is the existing
			// row's, not the one generated for the insert.
			const result = await this._refetch(written[this._pkColumn], {
				columns: options.returning,
				reader: options.reader,
				with: options.with,
			})

			if (!result) {
				throw new RecordNotCreatedError(this._tableName)
			}
			return result
		}

		const returning = this._i18nReturning(options.returning, publish)
		const rows = this._dropCheckKey(
			this._requestTranslations(
				await this._checkedWrite('upsert', check, (database) =>
					returning
						? chain(database).returning(
								this._mapReturning(this._withKey(returning, check)),
							)
						: chain(database).returning(),
				),
				publish,
				options.returning,
			),
			options.returning,
			check,
		)

		if (!rows[0]) {
			throw this._upsertSkipped('upsert', 0, 1, readerScope)
		}
		return this._written(rows[0], options.returning)
	}

	async upsertMany(options: {
		data: Row[]
		target: string[]
		set?: Row
		targetWhere?: unknown
		where?: unknown
		reader?: unknown
		returning?: Record<string, boolean>
	}): Promise<unknown[]> {
		if (options.target.length === 0) {
			throw new Error(
				'[TableRepository] upsertMany needs at least one target column — ON CONFLICT () is not SQL',
			)
		}

		const readerScope = this._readerScope('upsertMany', options.reader)
		const check = readerScope?.(this._localized(getTableColumns(this._table)))

		if (options.data.length === 0) {
			return []
		}

		const publish = await this._i18nPublisher([
			...options.data,
			options.set ?? {},
		])
		const returning = this._i18nReturning(options.returning, publish)
		const rows = options.data.map((row) =>
			this._stampInsert(this._autoGeneratePk(row)),
		)

		this._refuseRepeatedTarget(rows, options.target)
		const conflictOptions = this._conflict(
			options,
			options.set ?? this._defaultSetMany(options.data, options.target),
			readerScope,
		)
		const write = async (database: DatabaseProxy): Promise<Row[]> => {
			const chain = database
				.insert(this._table)
				.values(rows)
				.onConflictDoUpdate(conflictOptions)
			const query = returning
				? chain.returning(this._mapReturning(this._withKey(returning, check)))
				: chain.returning()
			// Counted on the statement itself — every row's values, the set,
			// `where`, `targetWhere`, the stamped `updated_by` — so a call past
			// the ceiling is this error and not the driver's. Never split
			// instead: a later chunk failing would leave the earlier ones
			// written, and a key repeated across two chunks would be updated
			// twice instead of refused.
			const bound = query.toSQL().params.length

			if (bound > MAX_BIND_PARAMETERS) {
				throw new Error(
					`[TableRepository] upsertMany on "${this._tableName}" would bind ${bound} parameters for ${rows.length} rows, past the ${MAX_BIND_PARAMETERS} one statement may carry; split the rows into several calls`,
				)
			}

			const written = await query

			// A conflicting row the `DO UPDATE … WHERE` left alone returns
			// nothing — a removed row, or one outside `where`. Throwing here
			// rolls the statement back with the transaction it runs in.
			if (written.length !== rows.length) {
				throw this._upsertSkipped(
					'upsertMany',
					written.length,
					rows.length,
					readerScope,
				)
			}

			if (check) {
				await this._refuseUnseen(database, 'upsertMany', written, check)
			}

			return written
		}

		// Only a `DO UPDATE … WHERE` can skip a row, so only then is the
		// statement wrapped — in a savepoint when a transaction is in flight —
		// so the refusal leaves nothing behind. Without one every row lands.
		const written =
			conflictOptions.setWhere || check
				? await this._database().transaction((transaction) =>
						write(transaction as DatabaseProxy),
					)
				: await write(this._database())

		return this._dropCheckKey(
			this._requestTranslations(written as Row[], publish, options.returning),
			options.returning,
			check,
		).map((row) => this._written(row, options.returning))
	}

	// -----------------------------------------------------------------------
	// Soft delete
	// -----------------------------------------------------------------------

	async softDeleteById(
		id: unknown,
		options?: {
			reader?: unknown
		},
	): Promise<unknown> {
		const [row] = await this._markDeleted(
			this._byKey('softDeleteById', this._pkEq(id), options?.reader),
		)

		if (!row) {
			throw new RecordNotFoundError(this._tableName)
		}
		return this.toEntity(row)
	}

	async softDeleteMany(options: {
		reader?: unknown
		where: unknown
	}): Promise<unknown[]> {
		const condition = this._evaluateWhere(
			this._scopedWrite('softDeleteMany', options.where, options.reader),
		)

		if (!condition) {
			throw new Error(
				'[TableRepository] where condition is required for softDeleteMany',
			)
		}

		const rows = await this._markDeleted(condition)

		return rows.map((row) => this.toEntity(row))
	}

	async restoreById(
		id: unknown,
		options?: {
			reader?: unknown
		},
	): Promise<unknown> {
		const column = this._softDeleteColumn('restoreById')
		const key = this._byKey('restoreById', this._pkEq(id), options?.reader)
		const database = this._database()
		const [row] = await database
			.update(this._table)
			.set(
				this._stampUpdate({
					[column]: null,
				}),
			)
			.where(this._withMark(key, 'write') as SQL)
			.returning()

		if (!row) {
			throw new RecordNotFoundError(this._tableName)
		}
		return this.toEntity(row)
	}

	async purgeById(
		id: unknown,
		options?: {
			reader?: unknown
		},
	): Promise<number> {
		this._softDeleteColumn('purgeById')

		return this._deleteCount(
			this._byKey('purgeById', this._pkEq(id), options?.reader),
			'purge',
		)
	}

	async purgeMany(options: {
		reader?: unknown
		where: unknown
	}): Promise<number> {
		this._softDeleteColumn('purgeMany')

		return this._deleteCount(
			this._scopedWrite('purgeMany', options.where, options.reader),
			'purge',
		)
	}

	// -----------------------------------------------------------------------
	// Private helpers
	// -----------------------------------------------------------------------

	private _database(): DatabaseProxy {
		return this._getDatabase() as DatabaseProxy
	}

	// -----------------------------------------------------------------------
	// i18n
	// -----------------------------------------------------------------------

	/**
	 * A stored row as handed out: each i18n field in the reader's locale, or
	 * the reference text inside `readReference` (an edit form).
	 */
	private _project(row: Row): Row {
		return this._i18n ? projectRow(row, this._i18n, readLocale()) : row
	}

	/** The columns as a callback sees them: an i18n field is its column in the reader's locale. */
	private _localized<TFields extends Record<string, unknown>>(
		fields: TFields,
	): TFields {
		return localizeFields(fields, this._i18n, queryLocale, this._tableName)
	}

	/**
	 * The source columns a `columns` selection needs and did not ask for: an
	 * i18n field falls back to its source text, so its source locale is read
	 * with it, and dropped again before the row is handed out.
	 */
	private _addedColumns(config: ReadConfig | undefined): string[] {
		const columns = config?.columns

		if (!this._i18n || !columns) {
			return []
		}

		return Object.values(this._i18n.fields)
			.filter(
				(field) =>
					wantsColumn(columns, field.field) &&
					!wantsColumn(columns, field.source),
			)
			.map((field) => field.source)
	}

	/**
	 * A page's sort, filter and search with every i18n field named by its
	 * generated column in the reader's locale — the column its index is on.
	 * A cursor's signature carries that column, so a cursor issued in one
	 * locale is refused in another (`cursor_sort_mismatch`): the order differs.
	 */
	private _localizedPage<
		TOptions extends {
			filter?: Record<string, unknown>
			search?: {
				fields: readonly string[]
				matchingValues?: Record<string, unknown>
			}
			sort?: readonly SortTerm[]
		},
	>(options: TOptions): TOptions {
		const meta = this._i18n

		if (!meta) {
			return options
		}

		const locale = queryLocale()
		const name = (field: string) =>
			localizedName(meta, field, locale, this._tableName)
		const rename = (record?: Record<string, unknown>) =>
			record &&
			Object.fromEntries(
				Object.entries(record).map(([field, value]) => [
					value === undefined ? field : name(field),
					value,
				]),
			)

		return {
			...options,
			...(options.filter && {
				filter: rename(options.filter),
			}),
			...(options.search && {
				search: {
					...options.search,
					fields: options.search.fields.map(name),
					...(options.search.matchingValues && {
						matchingValues: rename(options.search.matchingValues),
					}),
				},
			}),
			...(options.sort && {
				sort: options.sort.map((term) => ({
					...term,
					field: name(term.field),
				})),
			}),
		}
	}

	/**
	 * The publisher an i18n write requests its translation with, resolved
	 * before the write starts: without one the write is refused, so content
	 * never lands in one language with nobody to translate it.
	 */
	private async _i18nPublisher(data: Row[]): Promise<I18nPublish | undefined> {
		if (!data.some((row) => writesI18n(row, this._i18n))) {
			return undefined
		}

		if (!this._i18nRuntime) {
			throw new Error(
				`[TableRepository] "${this._tableName}" writes i18n fields with no translation runtime — register the table through DatabaseModule`,
			)
		}

		return this._i18nRuntime.publisher()
	}

	/** `returning` widened by what deciding on a translation request reads. */
	private _i18nReturning(
		returning: Record<string, boolean> | undefined,
		publish: I18nPublish | undefined,
	): Record<string, boolean> | undefined {
		if (!returning || !publish || !this._i18n) {
			return returning
		}

		return {
			...returning,
			...Object.fromEntries(
				i18nReturningKeys(this._i18n, this._pkColumn).map((key) => [
					key,
					true,
				]),
			),
		}
	}

	/**
	 * Requests a translation for every written row still missing a locale,
	 * after the commit; then drops what `_i18nReturning` added.
	 */
	private _requestTranslations(
		rows: Row[],
		publish: I18nPublish | undefined,
		returning: Record<string, boolean> | undefined,
	): Row[] {
		if (!publish || !this._i18n) {
			return rows
		}

		const meta = this._i18n

		publishAfterCommit(
			publish,
			rows
				.filter((row) => needsTranslation(row, meta))
				.map((row) => ({
					revision: Number(row[meta.revision]),
					row_id: String(row[this._pkColumn]),
					table: this._tableName,
				})),
		)

		if (returning) {
			for (const row of rows) {
				for (const key of i18nReturningKeys(meta, this._pkColumn)) {
					if (!returning[key]) {
						delete row[key]
					}
				}
			}
		}

		return rows
	}

	/**
	 * A write on a soft-delete table only reaches live rows. A removed row is
	 * absent to every read, and letting an update land on it would change data
	 * nobody can see — `restoreById` first, then write.
	 */
	private async _update(options: {
		where: unknown
		data: Row
		returning?: Record<string, boolean>
		/** Stamps `updated_at` even when `data` sets nothing. */
		touch?: boolean
	}): Promise<Row[]> {
		const database = this._database()
		const condition = this._evaluateWhere(options.where)

		if (!condition) {
			throw new Error(
				'[TableRepository] where condition is required for update',
			)
		}

		const set = this._stampUpdate(options.data, options.touch)
		const live = this._live(condition, false, 'write') as SQL

		// Every key undefined sets nothing: the rows the update would reach
		// come back as they are, which is what an update of nothing answers.
		if (Object.keys(set).length === 0) {
			const read = options.returning
				? database.select(this._mapReturning(options.returning) as never)
				: database.select()

			return read.from(this._table as never).where(live) as Promise<Row[]>
		}

		const chain = database.update(this._table).set(set).where(live)

		return options.returning
			? chain.returning(this._mapReturning(options.returning))
			: chain.returning()
	}

	private async _delete(
		where: unknown,
		verb: 'delete' | 'purge',
		returning?: Record<string, boolean>,
	): Promise<Row[]> {
		const database = this._database()
		const condition = this._evaluateWhere(where)

		if (!condition) {
			throw new Error(
				`[TableRepository] where condition is required for ${verb}`,
			)
		}

		const chain = database
			.delete(this._table)
			.where(this._withMark(condition, 'write') as SQL)

		return returning
			? chain.returning(this._mapReturning(returning))
			: chain.returning()
	}

	/** Counts by returning the key alone, so the rows never cross the wire. */
	private async _deleteCount(
		where: unknown,
		verb: 'delete' | 'purge',
	): Promise<number> {
		const rows = await this._delete(where, verb, {
			[this._pkColumn]: true,
		})

		return rows.length
	}

	/**
	 * Stamps the column with the database's clock, not the process's: every
	 * replica agrees on `now()`, and a retention job compares against the same
	 * clock. Only live rows are marked, so the first removal time survives.
	 */
	private async _markDeleted(condition: SQL): Promise<Row[]> {
		const column = this._softDeleteColumn('softDelete')
		const database = this._database()

		return database
			.update(this._table)
			.set(
				this._stampUpdate({
					[column]: sql`now()`,
				}),
			)
			.where(this._live(condition, false, 'write') as SQL)
			.returning()
	}

	/** The registered soft-delete column, or a loud refusal. */
	private _softDeleteColumn(method: string): string {
		if (!this._softDelete) {
			throw new Error(
				`[TableRepository] ${method} needs a soft-delete table, and "${this._tableName}" registered none`,
			)
		}

		return this._softDelete
	}

	/**
	 * The type already removes these methods from a soft-delete table; this is
	 * the same rule for a caller that reached the class around the type.
	 */
	private _refuseOnSoftDelete(method: string): void {
		if (this._softDelete) {
			throw new Error(
				`[TableRepository] ${method} would remove rows from "${this._tableName}" for good, and it soft deletes — use softDelete* to remove, or purge* when the removal has to be physical`,
			)
		}
	}

	// -----------------------------------------------------------------------
	// Readers
	// -----------------------------------------------------------------------

	/**
	 * A registration's `readers`, checked once at boot: declared for this
	 * table, every kind a known one, every filter a function.
	 */
	private _checkReaders(
		readers: NonNullable<TableRegistrationInput['readers']>,
	): Readonly<Record<string, ReaderFilterFn>> {
		const declaredFor = getTableUniqueName(readers.table as Table)
		const table = getTableUniqueName(this._table)

		if (declaredFor !== table) {
			throw new Error(
				`[TableRepository] table "${this._tableName}" registers readers declared for "${declaredFor}" — pass defineReaders(<this table>, …)`,
			)
		}

		const kinds = Object.keys(readers.filters)

		if (kinds.length === 0) {
			throw new Error(
				`[TableRepository] table "${this._tableName}" registers readers with no kind — every read would be refused`,
			)
		}

		for (const kind of kinds) {
			const isKind = (READER_KINDS as readonly string[]).includes(kind)

			if (!isKind || typeof readers.filters[kind] !== 'function') {
				throw new Error(
					`[TableRepository] table "${this._tableName}" registers the reader "${kind}", which is not a reader kind with a filter function — one of ${READER_KINDS.join(', ')}`,
				)
			}
		}

		return readers.filters as Readonly<Record<string, ReaderFilterFn>>
	}

	/**
	 * The call's reader, checked and bound to its table's filter.
	 *
	 * - A table that declares readers refuses a call without one, and a kind
	 *   it does not declare — never read as "no filter".
	 * - A table that declares none refuses a reader too: the call would look
	 *   filtered and read every row.
	 * - `undefined` only for a table without readers called without one — the
	 *   call then runs exactly as it always did.
	 */
	private _readerScope(
		method: string,
		reader: unknown,
		relationsOnly = false,
	): ReaderScope | undefined {
		const readers = this._readers

		if (!readers) {
			// A root without readers takes one only to filter the relations of
			// its `with`: the root itself is not filtered.
			if (reader !== undefined && relationsOnly) {
				refuseMalformedReader(method, this._tableName, reader)

				return undefined
			}

			if (reader !== undefined) {
				throw new Error(
					`[TableRepository] ${method} on "${this._tableName}" got a reader, and "${this._tableName}" declares no readers — it would filter nothing; declare them with defineReaders, or leave the reader out (a reader here only filters the relations of a with)`,
				)
			}

			return undefined
		}

		if (reader === undefined) {
			throw new Error(
				`[TableRepository] ${method} on "${this._tableName}" needs a reader — the table declares readers (${Object.keys(readers).join(', ')}), so every read and every write by where says who reads`,
			)
		}

		refuseMalformedReader(method, this._tableName, reader)

		const filter = Object.hasOwn(readers, reader.kind)
			? readers[reader.kind]
			: undefined

		if (!filter) {
			throw new Error(
				`[TableRepository] ${method} on "${this._tableName}" got a "${reader.kind}" reader, which the table does not declare (${Object.keys(readers).join(', ')})`,
			)
		}

		return (fields) =>
			enclosed(filter(fields, reader, this._operators(this._tableName, fields)))
	}

	/**
	 * A relational read's config with the reader folded into its `where`, as
	 * a callback so it is built from the columns as the query names them. The
	 * `reader` stays on the config for `_readConfig` to filter the relations
	 * of `with` by; it never reaches Drizzle. Unchanged — the same object — on
	 * a table without readers.
	 */
	private _readerConfig(
		method: string,
		config: ReadConfig | undefined,
	): ReadConfig | undefined {
		const readerScope = this._readerScope(
			method,
			config?.reader,
			config?.with !== undefined,
		)

		this._refuseExtras(method, this._tableName, config, this._readers)

		if (!config || !readerScope) {
			return config
		}

		const { where, ...rest } = config

		return {
			...rest,
			where: ((fields: Record<string, unknown>, operators: never) =>
				and(
					enclosed(
						typeof where === 'function'
							? (where(fields as never, operators) as SQL | undefined)
							: where,
					),
					sealed(readerScope(fields)),
				)) as RelationalWhere,
		}
	}

	/**
	 * `extras` is the caller's SQL, and the reader filters none of it — a
	 * subquery there reads any table. On a table that declares readers it is
	 * refused unless the call says `unscoped: true`.
	 */
	private _refuseExtras(
		method: string,
		table: string,
		config: ReadConfig | undefined,
		readers: unknown,
		unscoped = config?.unscoped === true,
	): void {
		const extras = config?.extras

		if (extras !== undefined && typeof extras === 'object') {
			const reserved = Object.keys(extras as object).find((name) =>
				name.startsWith(RESERVED_READER_PREFIX),
			)

			if (reserved) {
				throw new Error(
					`[TableRepository] ${method} names the extra "${reserved}" on "${table}", and names starting with "${RESERVED_READER_PREFIX}" are the repository's`,
				)
			}
		}

		if (readers && extras !== undefined && !unscoped) {
			throw new Error(
				`[TableRepository] ${method} reads extras on "${table}", which declares readers — extras is SQL the reader does not filter; pass unscoped: true to say this one is meant to`,
			)
		}
	}

	/** A condition over this table's own columns, ANDed with the reader's. */
	private _withReader(
		condition: SQL | undefined,
		readerScope: ReaderScope | undefined,
	): SQL | undefined {
		if (!readerScope) {
			return condition
		}

		return and(
			condition,
			readerScope(this._localized(getTableColumns(this._table))),
		)
	}

	/**
	 * A write by key with the reader's filter ANDed in: on a table with
	 * readers, the row of another tenant is not found — the same
	 * `RecordNotFoundError` as a key that matches nothing.
	 */
	private _byKey(
		method: string,
		condition: SQL,
		reader: unknown,
		relationsOnly = false,
	): SQL {
		return this._withReader(
			condition,
			this._readerScope(method, reader, relationsOnly),
		) as SQL
	}

	/**
	 * Runs a write's `with` through the relation checks before anything is
	 * written: a refusal there — no reader, a kind the related table does not
	 * declare, an unresolved relation — must never come after the row landed.
	 */
	private _refuseWith(
		withConfig: Record<string, unknown> | undefined,
		reader: unknown,
	): void {
		if (withConfig) {
			this._scopeRelations(this._tableName, withConfig, reader, false, false)
		}
	}

	/**
	 * The `WITH CHECK` of an insert: with a reader, on a table that declares
	 * readers, the condition every written row must meet — the reader's
	 * filter over this table's own columns. `undefined` when there is nothing
	 * to check: no reader, or a kind whose filter is none. Also runs the
	 * `with` checks, before any write.
	 */
	private _writeCheck(
		method: string,
		reader: unknown,
		withConfig: Record<string, unknown> | undefined,
		unscoped: boolean | undefined,
	): SQL | undefined {
		// On a table with readers an insert says who writes, as every other
		// write does — or says it is unscoped (a seed, a data migration).
		const readerScope =
			reader === undefined && unscoped === true && this._readers
				? undefined
				: reader === undefined && !this._readers
					? undefined
					: this._readerScope(method, reader, withConfig !== undefined)

		this._refuseWith(withConfig, reader)

		return readerScope?.(this._localized(getTableColumns(this._table)))
	}

	/**
	 * Runs a write; with a check, inside a savepoint, every written row read
	 * back under it — one the reader could not read undoes the whole write
	 * (`RecordNotCreatedError`), so nothing lands that the reader cannot see.
	 */
	private async _checkedWrite(
		method: string,
		check: SQL | undefined,
		write: (database: DatabaseProxy) => Promise<Row[]>,
	): Promise<Row[]> {
		if (!check) {
			return write(this._database())
		}

		return this._database().transaction(async (transaction) => {
			const database = transaction as DatabaseProxy
			const rows = await write(database)

			await this._refuseUnseen(database, method, rows, check)

			return rows
		})
	}

	/** Every written row, by its key, read back under the check. */
	private async _refuseUnseen(
		database: DatabaseProxy,
		method: string,
		rows: Row[],
		check: SQL,
	): Promise<void> {
		const keys = [
			...new Set(rows.map((row) => row[this._pkColumn])),
		]

		if (keys.length === 0) {
			return
		}

		const key = getTableColumns(this._table)[this._pkColumn]
		const seen = await database
			.select({
				[this._pkColumn]: key,
			})
			.from(this._table)
			.where(and(this._pkIn(keys), check) as SQL)

		if (seen.length !== keys.length) {
			throw new RecordNotCreatedError(
				this._tableName,
				`[TableRepository] ${method} on "${this._tableName}" wrote a row the reader cannot see — the write is undone; write only rows the reader may read`,
			)
		}
	}

	/** `returning` widened by the key the check reads the rows back by. */
	private _withKey(
		returning: Record<string, boolean>,
		check: SQL | undefined,
	): Record<string, boolean> {
		return check
			? {
					...returning,
					[this._pkColumn]: true,
				}
			: returning
	}

	/** Drops the key `_withKey` added, when the caller did not ask for it. */
	private _dropCheckKey(
		rows: Row[],
		returning: Record<string, boolean> | undefined,
		check: SQL | undefined,
	): Row[] {
		if (check && returning && !returning[this._pkColumn]) {
			for (const row of rows) {
				delete row[this._pkColumn]
			}
		}

		return rows
	}

	/**
	 * A write's `where` with the reader's filter ANDed in. A `where` that
	 * evaluates to nothing stays nothing, so the method's own "where is
	 * required" refusal still fires — the reader narrows a write, it never
	 * stands in for its predicate.
	 */
	private _scopedWrite(
		method: string,
		where: unknown,
		reader: unknown,
	): unknown {
		const readerScope = this._readerScope(method, reader)

		if (!readerScope) {
			return where
		}

		const condition = this._evaluateWhere(where)

		if (!condition) {
			return undefined
		}

		return this._withReader(condition, readerScope)
	}

	/**
	 * A read's `lock: 'update'`: one `SELECT … FOR UPDATE` on every live row
	 * the read's `where` matches, before the read itself. The rows stay locked
	 * until the transaction ends, so a second transaction locking any of them
	 * waits, and its own read then sees what the first committed. Taken in
	 * primary-key order, so two transactions locking the same rows queue
	 * instead of deadlocking. A lock outside a transaction would end with its
	 * own statement and hold nothing, so it is refused there, as is a strength
	 * the repository does not take.
	 *
	 * The `where` it reads is the one the read runs with, the reader's filter
	 * already in it: a row the reader cannot see is never locked.
	 */
	private async _lockRows(
		method: string,
		config: ReadConfig | undefined,
	): Promise<void> {
		const lock = config?.lock

		if (lock === undefined) {
			return
		}

		if (lock !== 'update') {
			throw new Error(
				`[TableRepository] ${method} takes lock: 'update' and no other strength — got ${JSON.stringify(lock)}`,
			)
		}

		if (!getCurrentTransaction()) {
			throw new Error(
				`[TableRepository] ${method} on "${this._tableName}" asked for lock: 'update' outside a transaction — a row lock lasts until its transaction ends, so here it would hold nothing; read it inside a @Transactional() method`,
			)
		}

		const key = getTableColumns(this._table)[this._pkColumn]
		const condition = this._live(
			this._evaluateWhere(config?.where),
			config?.withDeleted,
		)
		const query = this._database()
			.select({
				[this._pkColumn]: key,
			})
			.from(this._table)

		await (condition ? query.where(condition) : query)
			.orderBy(key)
			.for('update')
	}

	/**
	 * The rows the operation reaches: the live ones of a soft-delete table,
	 * unless the caller asked for removed rows too, on this side of the test
	 * mark (`reachableMark`), which no caller opts out of.
	 */
	private _live(
		condition: SQL | undefined,
		withDeleted?: boolean,
		access: 'read' | 'write' = 'read',
	): SQL | undefined {
		const reachable = this._withMark(condition, access)

		if (!this._softDelete || withDeleted) {
			return reachable
		}

		const live = isNull(getTableColumns(this._table)[this._softDelete])

		return reachable ? and(reachable, live) : live
	}

	private _withMark(
		condition: SQL | undefined,
		access: 'read' | 'write',
	): SQL | undefined {
		const mark = markCondition(getTableColumns(this._table), access)

		return condition && mark ? and(condition, mark) : (condition ?? mark)
	}

	/**
	 * Whether the row a `where` matches is a test's, on either side of the
	 * mark; `undefined` when no row matches. The one question that crosses it,
	 * and it answers nothing else of the row: what arrives from outside with
	 * no mark — a provider's webhook — asks it, then does its work inside
	 * `runInTest` when the row is a test's.
	 */
	async isTestRow(options: { where: unknown }): Promise<boolean | undefined> {
		const mark = getTableColumns(this._table)[IS_TEST_COLUMN]
		const condition = acrossTestMark(() => this._evaluateWhere(options.where))

		if (!condition) {
			throw new Error(
				'[TableRepository] where condition is required for isTestRow',
			)
		}

		const [row] = await this._database()
			.select({
				isTest: mark ?? sql<boolean>`false`,
			})
			.from(this._table)
			.where(condition)
			.limit(1)

		return row ? row.isTest === true : undefined
	}

	/**
	 * Hands Drizzle a read config with the soft-delete filter folded into its
	 * `where`.
	 *
	 * Always as a callback, so the filter is built from the `fields` Drizzle
	 * hands it — the columns as that query names them — and the caller's own
	 * `where` keeps whichever form it was written in.
	 */
	private _readConfig(
		config?: ReadConfig,
	): Record<string, unknown> | undefined {
		const isMarked = marksReads(this._table)

		if (!config) {
			return this._softDelete || isMarked
				? {
						where: this._liveWhere(this._softDelete, undefined, isMarked),
					}
				: undefined
		}

		const { lock: _lock, reader, unscoped, withDeleted, ...rest } = config

		if (this._i18n) {
			if (typeof rest.where === 'function') {
				const where = rest.where as (fields: never, operators: never) => unknown

				rest.where = ((fields: Record<string, unknown>, operators: never) =>
					where(this._localized(fields) as never, operators)) as never
			}

			if (typeof rest.orderBy === 'function') {
				const order = rest.orderBy as (
					fields: never,
					operators: never,
				) => unknown

				rest.orderBy = (fields: Record<string, unknown>, operators: never) =>
					order(this._localized(fields) as never, operators)
			}

			for (const key of this._addedColumns(rest)) {
				rest.columns = selectColumn(
					rest.columns as Record<string, boolean>,
					key,
				)
			}
		}

		if (typeof rest.where === 'function') {
			rest.where = this._withOperators(this._tableName, rest.where)
		}

		this._keepTables(rest, this._table)

		if (rest.with) {
			rest.with = this._scopeRelations(
				this._tableName,
				rest.with as Record<string, unknown>,
				reader,
				withDeleted,
				unscoped === true,
			)
		}

		const softDelete = withDeleted ? undefined : this._softDelete

		if (!softDelete && !isMarked) {
			return rest
		}

		return {
			...rest,
			where: this._liveWhere(softDelete, rest.where, isMarked),
		}
	}

	/** Reads raw rows, relations settled, the root not hydrated yet. */
	private async _readRows(config?: ReadConfig): Promise<Row[]> {
		const rows = await this._database().query[this._tableName].findMany(
			this._readConfig(config),
		)

		for (const row of rows) {
			this._settleRelations(this._tableName, row, config)
		}

		return rows
	}

	/** The root row: the entity, unless `columns` asked for part of it. */
	private _hydrate(row: Row, config?: ReadConfig): unknown {
		this._project(row)

		for (const key of this._addedColumns(config)) {
			delete row[key]
		}

		if (config?.columns || !this._entity) {
			return row
		}

		return carryRelations(trackLoaded(new this._entity(row)), row, config)
	}

	/**
	 * The relation `name` of `table`, resolved through the relational config
	 * the client was built with. `undefined` when there is none to read — a
	 * client without relations, or a mock.
	 */
	private _relation(
		table: string,
		name: string,
	):
		| {
				i18n?: I18nTableMeta
				one: boolean
				relation: Relation
				table: Table
				target: string
		  }
		| undefined {
		const meta = this._relationalConfig()
		const relation = meta?.schema?.[table]?.relations[name]
		let target: string | undefined

		if (relation) {
			const uniqueName = getTableUniqueName(relation.referencedTable)

			target = meta?.tableNamesMap?.[uniqueName]
		}

		return relation && target
			? {
					i18n: i18nMetaOf(relation.referencedTable),
					one: is(relation, One),
					relation,
					table: relation.referencedTable,
					target,
				}
			: undefined
	}

	/** The relational config of the client; a mock may have none. */
	private _relationalConfig(): Partial<RelationalConfig> | undefined {
		return (
			this._database() as {
				_?: Partial<RelationalConfig>
			}
		)._
	}

	/**
	 * The operators of a condition over `table`, `fields` its columns as the
	 * statement names them — what `related` joins the other tables with.
	 */
	private _operators(
		table: string,
		fields: Record<string, unknown>,
		operators?: WhereOperators,
	): RepositoryOperators {
		return repositoryOperators(this._related, table, fields, operators)
	}

	/** A relational `where` handed this package's operators beside Drizzle's. */
	private _withOperators(
		table: string,
		where: (fields: never, operators: never) => unknown,
	): RelationalWhere {
		return ((fields: Record<string, unknown>, operators: WhereOperators) =>
			where(
				fields as never,
				this._operators(table, fields, operators) as never,
			)) as RelationalWhere
	}

	/**
	 * What the caller wrote in SQL, kept on the tables it names. Drizzle takes
	 * every column of a relational read for the table read: a subquery over
	 * another table would compare the row with itself, and say nothing.
	 */
	private _keepTables(config: ReadConfig, table: Table): void {
		const keep = (value: unknown): unknown => {
			if (typeof value === 'function') {
				return (...input: unknown[]) => keep(value(...input))
			}

			if (Array.isArray(value)) {
				return value.map(keep)
			}

			return keepingTables(value, table)
		}
		const { orderBy, where } = config as Record<string, unknown>

		if (where) {
			config.where = keep(where) as RelationalWhere
		}

		if (orderBy) {
			config.orderBy = keep(orderBy)
		}
	}

	/**
	 * The readers of a relation's table, as its own repository resolves them:
	 * registered, else declared — so a relation into a table with readers is
	 * filtered even when this register did not name that table.
	 */
	private _readersOf(
		relation: {
			table: Table
			target: string
		},
		registration: TableRegistrationInput | undefined,
	): TableRegistrationInput['readers'] {
		return resolveReaders(
			relation.table,
			registration?.readers,
			relation.target,
		)
	}

	/**
	 * Scopes the relations of a `with`, at any depth: the live filter on every
	 * `many` relation whose table soft deletes (unless `withDeleted`), and the
	 * reader on every relation whose table declares readers.
	 *
	 * A `one` relation is not filtered by soft delete: the row it points at is
	 * read even when removed, because the record that references it keeps
	 * referencing it — a product of a removed organization still names that
	 * organization. The live filter is for what a read lists, not for what a
	 * row it already found points at. A `one` relation takes no `where` in
	 * Drizzle's relational query, so the reader is settled after the read
	 * (`_settleRelations`), by a sealed extra the same query computes: the
	 * row's visibility to the reader. A relation that does not resolve is
	 * refused once the app declares readers: it could reach one unfiltered.
	 */
	private _scopeRelations(
		table: string,
		relations: Record<string, unknown>,
		reader: unknown,
		withDeleted: boolean | undefined,
		unscoped: boolean,
	): Record<string, unknown> {
		const result: Record<string, unknown> = {}

		for (const [name, value] of Object.entries(relations)) {
			const relation = value ? this._relation(table, name) : undefined

			if (!relation) {
				if (value && this._anyReaders) {
					throw new Error(
						`[TableRepository] with.${name} on "${table}" does not resolve to a relation of the client — with readers declared, a relation that cannot be checked is not read`,
					)
				}

				result[name] = value
				continue
			}

			const child: ReadConfig =
				value === true
					? {}
					: {
							...(value as ReadConfig),
						}

			// This package's own option, unknown to Drizzle.
			delete child.required

			if (typeof child.where === 'function') {
				child.where = this._withOperators(relation.target, child.where)
			}

			this._keepTables(child, relation.table)

			const registration = this._registrations[relation.target]
			const softDelete = withDeleted ? undefined : registration?.softDelete
			const readers = this._readersOf(relation, registration)?.filters as
				| Readonly<Record<string, ReaderFilterFn>>
				| undefined

			this._refuseExtras(
				`with.${name}`,
				relation.target,
				child,
				readers,
				unscoped,
			)

			if (child.with) {
				child.with = this._scopeRelations(
					relation.target,
					child.with as Record<string, unknown>,
					reader,
					withDeleted,
					unscoped,
				)
			}

			if (readers) {
				const filter = this._relationReaderFilter(
					table,
					name,
					relation,
					readers,
					reader,
				)

				if (relation.one) {
					child.extras = this._visibleExtra(child.extras, filter)
				} else {
					const where = child.where

					child.where = ((fields: Record<string, unknown>, operators: never) =>
						and(
							enclosed(
								typeof where === 'function'
									? (where(fields as never, operators) as SQL | undefined)
									: where,
							),
							sealed(filter(fields)),
						)) as RelationalWhere
				}
			}

			const isMarked = marksReads(relation.table)

			if (!relation.one && (softDelete || isMarked)) {
				child.where = this._liveWhere(softDelete, child.where, isMarked)
			}

			let isBare = false

			if (value === true) {
				isBare = Object.keys(child).length === 0
			}

			result[name] = isBare ? true : child
		}

		return result
	}

	/** The reader's filter on a relation a page sorts by, if it declares any. */
	private _relatedReader(
		name: string,
		relation: RelatedTarget,
		reader: unknown,
	): ((fields: Record<string, unknown>) => SQL | undefined) | undefined {
		const readers = this._readersOf(
			relation,
			this._registrations[relation.target],
		)?.filters as Readonly<Record<string, ReaderFilterFn>> | undefined

		return (
			readers &&
			this._relationReaderFilter(
				this._tableName,
				name,
				{
					...relation,
					i18n: i18nMetaOf(relation.table),
				},
				readers,
				reader,
				'relatedSort by ',
			)
		)
	}

	/**
	 * The filter a related table declares for the call's reader, bound and
	 * with its i18n fields in the reader's locale. Refused, never skipped: a
	 * call with no reader, or a kind the related table does not declare.
	 */
	private _relationReaderFilter(
		table: string,
		name: string,
		relation: {
			i18n?: I18nTableMeta
			target: string
		},
		filters: Readonly<Record<string, ReaderFilterFn>>,
		reader: unknown,
		path = 'with.',
	): (fields: Record<string, unknown>) => SQL | undefined {
		const subject = `${path}${name} on "${table}" reaches "${relation.target}", which declares readers`

		if (reader === undefined) {
			throw new Error(
				`[TableRepository] ${subject}, and the call has no reader — pass the reader (a root without readers takes one for its relations)`,
			)
		}

		refuseMalformedReader(`${path}${name}`, relation.target, reader)

		const filter = Object.hasOwn(filters, reader.kind)
			? filters[reader.kind]
			: undefined

		if (!filter) {
			throw new Error(
				`[TableRepository] ${subject} (${Object.keys(filters).join(', ')}) — not "${reader.kind}"`,
			)
		}

		return (fields) =>
			enclosed(
				filter(
					localizeFields(fields, relation.i18n, queryLocale, relation.target),
					reader,
					this._operators(relation.target, fields),
				),
			)
	}

	/**
	 * A `one` relation's extras plus its visibility to the reader, sealed as
	 * the root's filter is: `true` when the related row meets the filter, and
	 * `true` for a kind with no filter. `_settleRelations` turns anything else
	 * into `null` and drops the column.
	 */
	private _visibleExtra(
		extras: unknown,
		filter: (fields: Record<string, unknown>) => SQL | undefined,
	): (fields: Record<string, unknown>, operators: never) => Row {
		return (fields, operators) => {
			const condition = filter(fields)
			const own =
				typeof extras === 'function'
					? (extras as (fields: unknown, operators: unknown) => Row)(
							fields,
							operators,
						)
					: (extras as Row | undefined)

			const reserved = Object.keys(own ?? {}).find((name) =>
				name.startsWith(RESERVED_READER_PREFIX),
			)

			if (reserved) {
				throw new Error(
					`[TableRepository] an extra is named "${reserved}", and names starting with "${RESERVED_READER_PREFIX}" are the repository's`,
				)
			}

			return {
				...own,
				[READER_VISIBLE]: (condition
					? sql`coalesce(${sealed(condition)}, false)`
					: sql`true`
				).as(READER_VISIBLE),
			}
		}
	}

	/**
	 * After the read: a `one` relation the reader cannot see becomes `null`
	 * (a removed row stays, see `_scopeRelations`), and every related row
	 * whose table registered an entity becomes that entity — unless its own
	 * `columns` picked part of it.
	 */
	private _settleRelations(
		table: string,
		row: Row,
		config: ReadConfig | undefined,
	): void {
		const relations = config?.with as Record<string, unknown> | undefined

		for (const [name, value] of Object.entries(relations ?? {})) {
			const relation = value ? this._relation(table, name) : undefined

			if (!relation || row[name] === undefined) {
				continue
			}

			const child: ReadConfig = value === true ? {} : (value as ReadConfig)
			const registration = this._registrations[relation.target]
			const settle = (related: Row): unknown => {
				this._settleRelations(relation.target, related, {
					...child,
					withDeleted: config?.withDeleted,
				})

				if (relation.i18n) {
					projectRow(related, relation.i18n, readLocale())
				}

				return child.columns || !registration?.entity
					? related
					: carryRelations(
							trackLoaded(
								new (registration.entity as new (row: Row) => object)(related),
							),
							related,
							child,
						)
			}

			if (!relation.one) {
				row[name] = (row[name] as Row[]).map(settle)
				continue
			}

			const related = row[name] as Row | null

			if (!related) {
				refuseMissing(table, name, child)
				continue
			}

			// A table with readers: the row came with its visibility for the
			// call's reader (`_scopeRelations`); anything but `true` — the
			// reader cannot see it, or the column is missing — is no row.
			if (this._readersOf(relation, registration)) {
				const visible = related[READER_VISIBLE]

				delete related[READER_VISIBLE]

				if (visible !== true) {
					refuseMissing(table, name, child)
					row[name] = null
					continue
				}
			}

			row[name] = settle(related)
		}
	}

	private _scope(
		where: unknown,
		fields: Record<string, unknown>,
		operators: unknown,
	): SQL | undefined {
		if (where === undefined) {
			return undefined
		}

		fields = this._localized(fields)

		if (typeof where === 'function') {
			return enclosed(
				(where as (fields: unknown, operators: unknown) => SQL)(
					fields,
					operators,
				),
			)
		}
		const isStatement = is(where, SQL)

		if (isStatement) {
			return enclosed(where)
		}

		// Column equalities: `{ organization_id }` is the common scope, and
		// spelling it as a callback every time adds nothing.
		for (const [key, value] of Object.entries(where as Row)) {
			if (!fields[key]) {
				throw new Error(
					`[TableRepository] where names "${key}", which is not a column of "${this._tableName}"`,
				)
			}
			// Dropping the key would widen the scope — an unset
			// `organization_id` reads every tenant. Refuse instead.
			if (value === undefined) {
				throw new Error(
					`[TableRepository] where.${key} is undefined on "${this._tableName}"; pass a value, null for IS NULL, or omit the key`,
				)
			}
		}

		return and(
			...Object.entries(where as Row).map(([key, value]) =>
				value === null
					? isNull(fields[key] as never)
					: eq(fields[key] as never, value),
			),
		)
	}

	/**
	 * Every value `countBy` keys: a boolean's two, an enum's declared set.
	 * Anything else has no closed set, and a count over it would key only the
	 * values that happen to be stored — refused.
	 */
	private _countByValues(field: string, target: Column): string[] {
		if (target.dataType === 'boolean') {
			return [
				'true',
				'false',
			]
		}

		const enumValues = (
			target as Column & {
				enumValues?: string[]
			}
		).enumValues
		const isClosedSet = Array.isArray(enumValues) && enumValues.length > 0

		if (!isClosedSet) {
			throw new Error(
				`[TableRepository] countBy names "${field}", which is neither an enum nor a boolean column of "${this._tableName}"`,
			)
		}

		return [
			...enumValues,
		]
	}

	/**
	 * What `countBy` and `aggregate` read of the table: a page's scope, filter
	 * and search — already naming the reader's locale — with the call's
	 * reader, the soft delete and the test mark.
	 */
	private _listCondition(
		options: {
			filter?: Record<string, unknown>
			now?: Date
			search?: {
				fields: readonly string[]
				mode: 'contains' | 'exact' | 'starts_with'
				term: string
			}
			timeZone?: string
			where?: unknown
			withDeleted?: boolean
		},
		readerScope: ReaderScope | undefined,
	): SQL | undefined {
		const columns = getTableColumns(this._table)
		const search = options.search && {
			...options.search,
			fields: [
				...options.search.fields,
			],
		}

		return this._live(
			and(
				this._scope(
					options.where,
					columns,
					this._operators(this._tableName, columns),
				),
				readerScope?.(this._localized(columns)),
				filterCondition(columns as never, options.filter, {
					now: options.now ?? new Date(),
					timeZone: options.timeZone ?? 'UTC',
				}),
				searchCondition(columns as never, search),
			),
			options.withDeleted,
		)
	}

	private async _countWhere(
		condition: SQL | undefined,
		withDeleted?: boolean,
	): Promise<number> {
		const query = this._database()
			.select({
				count: countRows(),
			})
			.from(this._table)
		const live = this._live(condition, withDeleted)
		const result = live ? await query.where(live) : await query

		return Number(result[0].count)
	}

	/**
	 * The `ON CONFLICT` clause both upserts share: the target, what to set —
	 * the target column onto itself when nothing is left, so the row still
	 * comes back — the live filter and a partial index's predicate.
	 */
	private _conflict(
		options: {
			target: string[]
			targetWhere?: unknown
			where?: unknown
		},
		set: Row,
		readerScope?: ReaderScope,
	): ConflictOptions {
		const columns = getTableColumns(this._table)
		const i18nTarget = options.target.find((name) => this._i18n?.fields[name])

		if (i18nTarget) {
			throw new Error(
				`[TableRepository] an upsert on "${this._tableName}" cannot target the i18n field "${i18nTarget}" — its stored value is every translation, not one text`,
			)
		}

		const stamped = this._stampUpdate(set)
		const first = columns[options.target[0] as string] as {
			name: string
		}
		const hasStampedValues = Object.keys(stamped).length > 0

		const conflictOptions: ConflictOptions = {
			// Nothing left to set — a pivot whose data is its key — still has to
			// hand the row back, and DO NOTHING returns none. Writing the target
			// column with its own value is an update that changes nothing.
			set: hasStampedValues
				? stamped
				: {
						[options.target[0] as string]:
							sql`excluded.${sql.identifier(first.name)}`,
					},
			target: options.target.map((name) => columns[name]),
		}

		// On a soft-delete table a conflict with a removed row updates nothing,
		// so the call fails instead of writing to a row no read can see —
		// `restoreById` first, the same rule as every other update. The
		// reader's filter joins it: a conflict with a row the reader cannot
		// see — another tenant's, on a target unique across tenants — updates
		// nothing and fails the call too.
		const setWhere = this._live(
			this._withReader(this._evaluateWhere(options.where), readerScope),
			false,
			'write',
		)

		if (setWhere) {
			conflictOptions.setWhere = setWhere
		}

		// The predicate of a partial unique index, so Postgres can pick it as
		// the conflict target — on a soft-delete table, typically
		// `deleted_at IS NULL`. Drizzle's operators alone: an index predicate
		// holds no subquery, and nothing that depends on the session's zone.
		const targetWhere = this._evaluateWhere(
			options.targetWhere,
			WHERE_OPERATORS,
		)

		if (targetWhere) {
			conflictOptions.targetWhere = targetWhere
		}

		return conflictOptions
	}

	/**
	 * An upsert whose conflict the `DO UPDATE … WHERE` left alone: nothing of
	 * the statement was written, and the call fails rather than hand back a
	 * row it did not write.
	 */
	private _upsertSkipped(
		method: string,
		written: number,
		total: number,
		readerScope: ReaderScope | undefined,
	): RecordNotCreatedError {
		// Without a reader the error reads as it always did.
		if (!readerScope) {
			return method === 'upsert'
				? new RecordNotCreatedError(this._tableName)
				: new RecordNotCreatedError(
						this._tableName,
						`[TableRepository] ${method} wrote ${written} of ${total} rows in "${this._tableName}": a conflict with a removed row, or one outside where, updates nothing — nothing was written`,
					)
		}

		return new RecordNotCreatedError(
			this._tableName,
			`[TableRepository] ${method} wrote ${written} of ${total} rows in "${this._tableName}": a conflict with a removed row, one outside where, or one the reader cannot see updates nothing — nothing was written`,
		)
	}

	/**
	 * `_defaultSet` for many rows: each conflicting row takes its own values,
	 * so the set reads them from `excluded` instead of binding one row's.
	 *
	 * It is one set for the whole statement, so every row has to carry the
	 * same columns: a column one row left out is `excluded`'s default there,
	 * and would overwrite the existing row with it.
	 */
	private _defaultSetMany(data: Row[], target: string[]): Row {
		const columns = getTableColumns(this._table) as Record<
			string,
			{
				name: string
			}
		>
		const setKeys = (row: Row) =>
			Object.keys(
				this._defaultSet({
					data: row,
					target,
				}),
			)
				.filter((key) => row[key] !== undefined && columns[key])
				.sort()
				.join(',')
		const keys = setKeys(data[0] as Row)
		const odd = data.findIndex((row) => setKeys(row) !== keys)

		if (odd !== -1) {
			throw new Error(
				`[TableRepository] upsertMany without set needs every row to carry the same columns on "${this._tableName}", and row ${odd} differs from row 0 — pass set, or give every row the same columns`,
			)
		}

		return Object.fromEntries(
			(keys ? keys.split(',') : []).map((key) => [
				key,
				this._i18n?.fields[key]
					? EXCLUDED_I18N
					: sql`excluded.${sql.identifier(columns[key]!.name)}`,
			]),
		)
	}

	/**
	 * Refuses two rows with the same target before the statement: Postgres
	 * would fail it anyway ("ON CONFLICT DO UPDATE command cannot affect row a
	 * second time"), without saying which rows. The message names positions,
	 * never values.
	 *
	 * - A target column a row leaves out takes the column's default, and
	 *   whether that default repeats is not knowable here — the row is
	 *   refused, unless the column is the primary key, whose default (ours or
	 *   the database's) is a new key per row.
	 * - A null never conflicts under a plain unique index, so those rows pass —
	 *   unless the target is a unique constraint or column declared
	 *   `NULLS NOT DISTINCT`, where a null is one more value. Drizzle cannot
	 *   declare that on an index, so an index created that way by hand is
	 *   left to Postgres's own error.
	 */
	private _refuseRepeatedTarget(rows: Row[], target: string[]): void {
		const nullsCollide = this._nullsNotDistinct(target)
		const seen = new Map<string, number>()

		for (const [index, row] of rows.entries()) {
			const missing = target.find(
				(column) => row[column] === undefined && column !== this._pkColumn,
			)

			if (missing) {
				throw new Error(
					`[TableRepository] upsertMany row ${index} leaves the target column "${missing}" out on "${this._tableName}" — its default may repeat, which one statement cannot update twice; pass the value`,
				)
			}

			const values = target.map((column) => row[column])

			const hasMissingValue = values.some((value) => value === undefined)

			if (hasMissingValue) {
				continue
			}

			if (!nullsCollide) {
				const hasNullValue = values.some((value) => value === null)

				if (hasNullValue) {
					continue
				}
			}

			const key = JSON.stringify(values.map(targetKey))
			const first = seen.get(key)

			if (first !== undefined) {
				throw new Error(
					`[TableRepository] upsertMany got rows ${first} and ${index} with the same (${target.join(', ')}) on "${this._tableName}" — one statement cannot update a row twice; deduplicate the rows first`,
				)
			}

			seen.set(key, index)
		}
	}

	/** Whether the unique constraint or column `target` names keeps nulls together. */
	private _nullsNotDistinct(target: string[]): boolean {
		const columns = getTableColumns(this._table) as Record<
			string,
			{
				isUnique?: boolean
				name: string
				uniqueType?: string
			}
		>
		const names = target.map((key) => columns[key]?.name).sort()

		if (target.length === 1) {
			const column = columns[target[0] as string]

			if (column?.isUnique && column.uniqueType === 'not distinct') {
				return true
			}
		}

		return getTableConfig(this._table as PgTable).uniqueConstraints.some(
			(constraint) => {
				if (!constraint.nullsNotDistinct) {
					return false
				}

				const constraintNames = constraint.columns
					.map((column) => column.name)
					.sort()
					.join(',')

				return constraintNames === names.join(',')
			},
		)
	}

	/**
	 * What an upsert sets when the caller did not say: the inserted values,
	 * minus the key and the conflict target, which already match.
	 */
	private _defaultSet(options: { data: Row; target: string[] }): Row {
		const set = {
			...options.data,
		}

		for (const key of [
			this._pkColumn,
			...options.target,
		]) {
			delete set[key]
		}

		// Setting it on a conflict would soft delete or restore a row behind
		// `softDeleteById` and `restoreById`.
		if (this._softDelete) {
			delete set[this._softDelete]
		}

		// Stamped by `_stampUpdate`, never copied from the inserted values.
		delete set[UPDATED_AT_COLUMN]

		return set
	}

	private _liveWhere(
		softDelete: string | undefined,
		where: RelationalWhere,
		isMarked: boolean,
	) {
		return (fields: Record<string, unknown>, operators: WhereOperators) => {
			const condition =
				typeof where === 'function'
					? (where as (fields: unknown, operators: unknown) => unknown)(
							fields,
							operators,
						)
					: where

			return operators.and(
				enclosed(condition as SQL | undefined),
				isMarked
					? operators.eq(fields[IS_TEST_COLUMN] as never, false as never)
					: undefined,
				softDelete ? operators.isNull(fields[softDelete] as never) : undefined,
			)
		}
	}

	/** A whole row becomes the entity; a `returning` subset stays a row. */
	private _written(row: Row, returning?: Record<string, boolean>): unknown {
		return returning ? this._project(row) : this.toEntity(row)
	}

	/**
	 * The tracker an `update(entity)` reads, once the entity is known to be
	 * this table's and loaded by a repository.
	 */
	private _trackerFor(entity: object) {
		const tracker = entityTracker()

		if (!this._entity || !(entity instanceof this._entity)) {
			throw new Error(
				`[TableRepository] update on "${this._tableName}" takes the entity this table registered${this._entity ? ` (${this._entity.name})` : ', and it registered none'}`,
			)
		}

		if (!tracker?.isTracked(entity)) {
			throw new Error(
				`[TableRepository] update on "${this._tableName}" got a ${this._entity.name} no repository loaded — built with new, rebuilt by superjson, or not a TrackedEntity of @turystack/entity — so what changed is unknown; load it first`,
			)
		}

		return tracker
	}

	private _orThrow(found: unknown, error: NotFoundError): unknown {
		if (found === undefined) {
			throw typeof error === 'function' ? error() : error
		}

		return found
	}

	/**
	 * Every row an insert writes — `insert`, `insertMany`, both upserts — goes
	 * through here: a caller's `is_test` is refused, then the test marker and
	 * the acting principal are stamped, each only when the table declares it.
	 */
	private _stampInsert(data: Row): Row {
		const columns = getTableColumns(this._table)
		let written = withoutUndefined(data)

		refuseTestMarker(written, columns, this._tableName)

		if (this._i18n) {
			written = i18nInsertData(written, this._i18n, this._tableName)
		}

		const version = columns[UPDATED_AT_COLUMN] as Column | undefined

		// A caller's value wins on an insert — an import keeps its history.
		if (version && written[UPDATED_AT_COLUMN] === undefined) {
			written = {
				...written,
				[UPDATED_AT_COLUMN]: firstUpdatedAt(version),
			}
		}

		return withAuditActor(
			withTestMarker(written, columns),
			columns,
			CREATED_BY_COLUMN,
		)
	}

	/**
	 * Every set an update writes — both updates, an upsert's conflict set,
	 * soft delete and restore — goes through here. `is_test` is refused: it is
	 * written once, on insert, and never changes. `updated_at` is refused
	 * too, and stamped on every set that writes something.
	 */
	private _stampUpdate(data: Row, touch = false): Row {
		const columns = getTableColumns(this._table)
		let written = withoutUndefined(data)

		refuseTestMarker(written, columns, this._tableName)
		refuseUpdatedAt(written, columns, this._tableName)

		// A key rewritten by an update is held to the same prefix as on insert.
		if (written[this._pkColumn] !== undefined) {
			this._refuseForeignKey(written[this._pkColumn], 'update')
		}

		if (this._i18n) {
			written = i18nUpdateSet(written, this._i18n, columns, this._tableName)
		}

		const version = columns[UPDATED_AT_COLUMN] as Column | undefined
		const writes = Object.keys(written).length > 0

		if (version && (writes || touch)) {
			written = {
				...written,
				[UPDATED_AT_COLUMN]: nextUpdatedAt(version),
			}
		}

		return withAuditActor(written, columns, UPDATED_BY_COLUMN)
	}

	private _pkEq(id: unknown): SQL {
		const columns = getTableColumns(this._table)
		return eq(columns[this._pkColumn], id as never)
	}

	private _pkIn(ids: unknown[]): SQL {
		const columns = getTableColumns(this._table)
		return inArray(columns[this._pkColumn], ids as never[])
	}

	/** As many rows as fit in one statement when every column is bound. */
	private _defaultChunkSize(): number {
		const width = Object.keys(getTableColumns(this._table)).length

		return Math.max(1, Math.floor(MAX_BIND_PARAMETERS / width))
	}

	/**
	 * The key of a row about to be inserted.
	 *
	 * - A key with a database default (`serial`, `defaultRandom()`) is the
	 *   database's.
	 * - `schema.id(prefix)` is made here when the row leaves it out — the
	 *   project never makes one by hand. A key the row does carry (an import,
	 *   a fixture, an upsert of a known row) must be an id of that prefix;
	 *   another table's id, or a malformed one, is refused before it reaches
	 *   the database.
	 * - Any other key is a natural key, and the row has to name it.
	 */
	/** A key value that is not an id of the key's prefix, refused. */
	private _refuseForeignKey(value: unknown, verb: string): void {
		if (this._keyPrefix === undefined) {
			return
		}

		const isOwnId = isId(value, this._keyPrefix)

		if (!isOwnId) {
			throw new Error(
				`[TableRepository] ${verb} on "${this._tableName}" got ${JSON.stringify(value)} as "${this._pkColumn}", which is not an id of prefix "${this._keyPrefix}"`,
			)
		}
	}

	private _autoGeneratePk(data: Row): Row {
		if (this._pkHasDefault) {
			return data
		}

		const value = data[this._pkColumn]
		const isMissing = value === undefined || value === null

		if (this._idPrefix === undefined) {
			if (isMissing) {
				throw new Error(
					`[TableRepository] insert on "${this._tableName}" names no "${this._pkColumn}" — a key that is not schema.id('<prefix>') and has no default is a natural key, written by the caller`,
				)
			}

			this._refuseForeignKey(value, 'insert')

			return data
		}

		if (isMissing) {
			return {
				...data,
				[this._pkColumn]: generateId(this._idPrefix),
			}
		}

		const isOwnId = isId(value, this._idPrefix)

		if (!isOwnId) {
			throw new Error(
				`[TableRepository] insert on "${this._tableName}" got ${JSON.stringify(value)} as "${this._pkColumn}", which is not an id of prefix "${this._idPrefix}" — leave it out and the repository makes one`,
			)
		}

		return data
	}

	/**
	 * Reads back by key what the repository just wrote. The root is not
	 * filtered — the write already was — but `reader` still scopes the
	 * relations of `with`.
	 */
	private async _refetch(
		pkValue: unknown,
		options?: {
			columns?: Record<string, boolean>
			reader?: unknown
			with?: Record<string, unknown>
		},
	): Promise<unknown> {
		if (pkValue === undefined) {
			return undefined
		}

		return this._findFirst('findFirst', {
			...(options?.reader !== undefined && {
				reader: options.reader,
			}),
			where: this._pkEq(pkValue),
			...(options?.columns && {
				columns: options.columns,
			}),
			...(options?.with && {
				with: options.with,
			}),
		})
	}

	private _mapReturning(
		returning: Record<string, boolean>,
	): Record<string, unknown> {
		const columns = getTableColumns(this._table)
		const result: Record<string, unknown> = {}
		for (const [key, include] of Object.entries(returning)) {
			if (include && columns[key]) {
				result[key] = columns[key]
			}
		}
		return result
	}

	private _evaluateWhere(
		where: unknown,
		operators?: WhereOperators,
	): SQL | undefined {
		if (typeof where === 'function') {
			const columns = getTableColumns(this._table)

			return enclosed(
				(
					where as (
						fields: unknown,
						operators: WhereOperators,
					) => SQL | undefined
				)(
					this._localized(columns),
					operators ?? this._operators(this._tableName, columns),
				),
			)
		}
		return enclosed(where as SQL | undefined)
	}
}

/**
 * A `columns` selection that includes `column`, whichever mode it is in: in
 * inclusion mode (some `true`) it is added, in exclusion mode its `false` is
 * dropped.
 */
function selectColumn(
	columns: Record<string, boolean>,
	column: string,
): Record<string, boolean> {
	const inclusion = Object.values(columns).some(Boolean)

	if (inclusion) {
		return {
			...columns,
			[column]: true,
		}
	}

	const { [column]: _, ...rest } = columns

	return rest
}

/** Whether the caller's own `columns` asked for `column`. */
function wantsColumn(
	columns: Record<string, boolean>,
	column: string,
): boolean {
	const inclusion = Object.values(columns).some(Boolean)

	return inclusion ? columns[column] === true : columns[column] !== false
}

/** A target value as text that tells types apart — `1` is not `'1'`. */
function targetKey(value: unknown): string {
	if (value instanceof Date) {
		return `date:${value.getTime()}`
	}

	if (typeof value === 'bigint') {
		return `bigint:${value}`
	}

	return `${typeof value}:${JSON.stringify(value)}`
}
