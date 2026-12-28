import type { BuildColumns, ColumnBuilderBase, Table } from 'drizzle-orm'
import type {
	PgColumnBuilderBase,
	PgTableWithColumns,
} from 'drizzle-orm/pg-core'
import * as pgCore from 'drizzle-orm/pg-core'

import { IS_TEST_COLUMN } from '@/test-context.js'

import { id, idRef, refusePgIds } from '@/drizzle/id.column.drizzle.js'
import type {
	AnyTableConstraints,
	ColumnMap,
	IsTestColumns,
	PgSchemaBuilder,
	RelationsResolverResult,
	SchemaResolverResult,
	SchemaTables,
	TableConstraints,
	WithoutIsTestColumn,
} from '@/drizzle/schema-builder.types.drizzle.js'
import {
	attachI18nMeta,
	expandI18nColumns,
	i18nText,
} from '@/i18n/i18n.column.js'
import type { I18nCompanionColumns } from '@/i18n/i18n.types.js'

const tableBuilder = {
	table<TColumns extends Record<string, ColumnBuilderBase>>(
		columns: TColumns & WithoutIsTestColumn,
		constraints?: TableConstraints<
			NoInfer<TColumns> &
				IsTestColumns &
				I18nCompanionColumns<NoInfer<TColumns>>
		>,
	): ColumnMap<TColumns> {
		// The key is only present when there is something to store: the column
		// map is an opaque container, and an always-present `undefined` would
		// show up in every snapshot of it.
		return constraints
			? {
					__columns: columns,
					__constraints: constraints,
				}
			: {
					__columns: columns,
				}
	},
}

export function createSchemaBuilder(): PgSchemaBuilder {
	const { pgTable: _pgTable, ...pgColumns } = pgCore
	return {
		...tableBuilder,
		...pgColumns,
		i18nText,
		id,
		idRef,
	} as PgSchemaBuilder
}

/**
 * Table names are written in snake case now — `user_social_identity` — so for
 * this package's own schemas this is an identity function: it only rewrites
 * capitals, and there are none left to rewrite.
 *
 * It stays as a backstop for a consumer whose resolver keys are still camel
 * case. Drizzle's `casing` option converts column names but leaves the table
 * name as the literal string it was given, so without this such a schema ends
 * up half converted: `user_id` inside `userSocialIdentity`. The resolver key is
 * also the accessor (`database.user_social_identity`); only the name SQL sees passes
 * through here.
 */
function snakeCase(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/**
 * The column every table gets, a new builder per table: a drizzle builder is
 * turned into one table's column, and sharing it would hand two tables the
 * same column object.
 */
function isTestColumn() {
	return pgCore.boolean().notNull().default(false)
}

/**
 * Adds `is_test` to a table's declared columns, last, the way the audit
 * columns are written by hand — except that this one nobody writes.
 *
 * A declaration that already names it is refused, not merged. Two places
 * spelling one column is how they drift — a hand-written nullable `is_test`,
 * or one defaulting to `true`, would quietly change what every sweeper and
 * cleanup reads — and the refusal names the line to delete.
 */
function withIsTestColumn(
	tableName: string,
	columns: Record<string, unknown>,
): Record<string, unknown> {
	if (Object.hasOwn(columns, IS_TEST_COLUMN)) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" declares "${IS_TEST_COLUMN}", which every table gets from the schema builder (boolean, not null, default false) — delete the declaration`,
		)
	}

	return {
		...columns,
		[IS_TEST_COLUMN]: isTestColumn(),
	}
}

function createTable(
	tableName: string,
	columns: Record<string, unknown>,
	constraints: AnyTableConstraints | undefined,
	tables: SchemaTables,
): Table {
	// Drizzle's third argument is the only place a unique index, a partial
	// index, a check or a foreign key can be declared. Passing `undefined` for a
	// table that declares none keeps the call identical to what it was before.
	//
	// `tables` is the map the loop below is still filling, and handing it over
	// half-built is safe: drizzle evaluates this callback lazily, when the
	// table's config is read, by which time every table is in it. That is what
	// lets `membership` name `role` while `role` is still three keys away.
	//
	// An i18n field brings its companion columns, indexes and check (see
	// `expandI18nColumns`); a table without one is built exactly as before.
	const i18n = expandI18nColumns(tableName, columns)
	const extra =
		constraints || i18n
			? (self: never) => [
					...(constraints ? constraints(self, tables) : []),
					...(i18n ? i18n.constraints(self) : []),
				]
			: undefined
	const table = pgCore.pgTable(
		snakeCase(tableName),
		withIsTestColumn(tableName, {
			...columns,
			...i18n?.columns,
		}) as Record<string, pgCore.PgColumnBuilderBase>,
		extra as never,
	)

	if (i18n) {
		attachI18nMeta(table, i18n.meta)
	}

	return table
}

type MaterializePg<TResult extends SchemaResolverResult> = {
	[K in keyof TResult & string]: TResult[K] extends ColumnMap<infer C>
		? C extends Record<string, PgColumnBuilderBase>
			? PgTableWithColumns<{
					name: K
					schema: undefined
					columns: BuildColumns<
						K,
						C & IsTestColumns & I18nCompanionColumns<C>,
						'pg'
					>
					dialect: 'pg'
				}>
			: never
		: never
}

export type MaterializeSchema<TResult extends SchemaResolverResult> =
	MaterializePg<TResult>

export function materializeSchema<TResult extends SchemaResolverResult>(
	resolverResult: TResult,
): MaterializePg<TResult>
export function materializeSchema(
	resolverResult: SchemaResolverResult,
): Record<string, Table> {
	const tables: Record<string, Table> = {}

	for (const [tableName, columnMap] of Object.entries(resolverResult)) {
		tables[tableName] = createTable(
			tableName,
			columnMap.__columns,
			columnMap.__constraints,
			tables as SchemaTables,
		)
	}

	refusePgIds(tables)

	return tables
}

export type MaterializeSchemaWithRelations<
	TTableResult extends SchemaResolverResult,
	TRelationsResult extends RelationsResolverResult | undefined,
> = TRelationsResult extends RelationsResolverResult
	? MaterializeSchema<TTableResult> & TRelationsResult
	: MaterializeSchema<TTableResult>
