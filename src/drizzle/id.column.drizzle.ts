import { assertIdPrefix, type PrefixedId } from '@turystack/fields/id'
import {
	type Column,
	entityKind,
	getTableColumns,
	type Table,
} from 'drizzle-orm'
import {
	getTableConfig,
	type PgTable,
	PgText,
	PgTextBuilder,
	type PgTextBuilderInitial,
} from 'drizzle-orm/pg-core'

import { type IdDeclaration, refuseIdDeclarations } from '@/id.js'

/**
 * The SQL type of every id column. `COLLATE "C"` compares bytes, which is
 * the order ids are written to sort in; a database's default collation
 * (`en_US.UTF-8`) folds case first and would put `a` before `B`, scrambling
 * the creation order of the keys — and of every page sorted by them.
 */
export const ID_SQL_TYPE = 'text COLLATE "C"'

type IdRole = IdDeclaration['role']

type IdConfig = {
	idPrefix: string
	idRole: IdRole
}

/**
 * A `text` builder that remembers the prefix. Still a `PgText` to every
 * reader of the column (`columnType: 'PgText'`, data `string`): filters,
 * sorts, cursors and search treat it as text, and only the DDL — what
 * `getSQLType` feeds drizzle-kit — carries the collation.
 */
class PgIdBuilder extends PgTextBuilder<never> {
	static override readonly [entityKind]: string = 'PgIdBuilder'

	constructor(prefix: string, role: IdRole) {
		super('' as never, {})

		const config = this.config as unknown as IdConfig

		config.idPrefix = prefix
		config.idRole = role
	}

	/**
	 * Refused: Postgres cannot write `text COLLATE "C"[]`, and a list of ids
	 * in one column is a relation no foreign key holds (`REL-2`) — it is a
	 * join table.
	 */
	override array(): never {
		throw new Error(
			`[DatabaseModule] an array of "${(this.config as unknown as IdConfig).idPrefix}" ids is not a column: a list of ids is a join table, one row per id`,
		)
	}

	/** @internal */
	build(table: never): never {
		return new PgId(table, this.config as never) as never
	}
}

class PgId extends PgText<never> {
	static override readonly [entityKind]: string = 'PgId'

	readonly idPrefix: string = (this.config as unknown as IdConfig).idPrefix
	readonly idRole: IdRole = (this.config as unknown as IdConfig).idRole

	override getSQLType(): string {
		return ID_SQL_TYPE
	}
}

type TextBuilder = PgTextBuilderInitial<
	'',
	[
		string,
		...string[],
	]
>

/**
 * The table's own key: `<prefix>_<24 base62>`, made by the repository on
 * insert. Primary key and not null by itself — `schema.id('inv')` is the
 * whole declaration.
 *
 * @example
 * ```ts
 * billing_invoice: schema.table({
 *   invoice_id: schema.id('inv'),
 *   organization_id: schema.idRef('org').notNull(),
 * })
 * ```
 */
export function id<P extends string>(prefix: P) {
	assertIdPrefix(prefix)

	return (new PgIdBuilder(prefix, 'own') as unknown as TextBuilder)
		.$type<PrefixedId<P>>()
		.primaryKey()
}

/**
 * A column holding the id of the table whose prefix is `prefix` — a foreign
 * key. Typed `PrefixedId<prefix>`, so another table's id does not compile
 * here; nullable until `.notNull()`, like any column. The constraint itself
 * is still declared with `schema.foreignKey` in the table's callback.
 *
 * @example
 * ```ts
 * membership: schema.table({
 *   membership_id: schema.id('mbr'),
 *   user_id: schema.idRef('usr').notNull(),
 * })
 * ```
 */
export function idRef<P extends string>(prefix: P) {
	assertIdPrefix(prefix)

	return (new PgIdBuilder(prefix, 'ref') as unknown as TextBuilder).$type<
		PrefixedId<P>
	>()
}

/**
 * The prefix of a column built with `schema.id` or `schema.idRef`,
 * `undefined` for any other column.
 */
export function idColumnPrefixOf(
	column: Column | undefined,
): string | undefined {
	const isIdColumn = column instanceof PgId

	return isIdColumn ? column.idPrefix : undefined
}

/** The prefix of a column built with `schema.id`, `undefined` for any other. */
export function ownIdPrefixOf(column: Column | undefined): string | undefined {
	const isId = column instanceof PgId

	if (!isId || column.idRole !== 'own') {
		return undefined
	}

	return column.idPrefix
}

/**
 * What makes `schema.id` stop being the repository's key: a default (the
 * repository would skip it, and the default would write whatever it makes),
 * a second key column beside it, or a composite key around it.
 */
function refuseOwnIdShape(
	tableName: string,
	columnName: string,
	column: PgId,
	counts: {
		compositeKeys: number
		keys: number
	},
): void {
	if (column.idRole !== 'own') {
		return
	}

	if (column.hasDefault) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" gives its id "${columnName}" a default — schema.id('${column.idPrefix}') is made by the repository on insert; delete the .default()/.$defaultFn()`,
		)
	}

	if (counts.keys > 1 || counts.compositeKeys > 0) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" keys on "${columnName}" (schema.id) and on other columns — schema.id is the whole key; a composite key is made of schema.idRef columns`,
		)
	}
}

/**
 * Every id column of a materialized schema, checked together (see
 * `refuseIdDeclarations`), plus a single `uuid` key with no default, which
 * is refused: it was the key the repository filled with a UUIDv7, nothing
 * fills it any more, and its replacement is `schema.id('<prefix>')`.
 * Composite keys, natural `text` keys and keys with a database default are
 * left as they are.
 */
export function refusePgIds(tables: Record<string, Table>): void {
	const declarations: IdDeclaration[] = []

	for (const [tableName, table] of Object.entries(tables)) {
		const columns = Object.entries(getTableColumns(table))
		const keys = columns.filter(([, column]) => column.primary)

		const compositeKeys = getTableConfig(table as PgTable).primaryKeys.length

		for (const [columnName, column] of columns) {
			if (!(column instanceof PgId)) {
				continue
			}

			refuseOwnIdShape(tableName, columnName, column, {
				compositeKeys,
				keys: keys.length,
			})

			declarations.push({
				column: columnName,
				prefix: column.idPrefix,
				role: column.idRole,
				table: tableName,
			})
		}

		const [key] = keys
		const isLoneUuidKey =
			keys.length === 1 &&
			key !== undefined &&
			key[1].columnType === 'PgUUID' &&
			!key[1].hasDefault

		if (isLoneUuidKey) {
			throw new Error(
				`[DatabaseModule] table "${tableName}" keys on "${key[0]}", a uuid with no default — the repository no longer makes UUIDs: declare it as schema.id('<prefix>')`,
			)
		}
	}

	refuseIdDeclarations(declarations)
}
