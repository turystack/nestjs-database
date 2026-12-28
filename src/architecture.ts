import {
	type Column,
	createTableRelationsHelpers,
	getTableColumns,
	getTableName,
	Many,
	One,
	Relations,
	relations,
	type Table,
} from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'

import {
	type DatabaseArchitectureRegistration,
	databaseArchitectureRegistry,
} from '@/architecture.registry.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'

/**
 * The PostgreSQL tables the app declares, as plain data for the project's
 * architecture document: a summary — names, columns, the key and the
 * relations. The data modelling pages stay the source of the detail.
 *
 * `defineDatabaseTables` and `defineDatabaseRelations` record their schema;
 * this entry point materializes it when asked (it needs `drizzle-orm`, as
 * the `postgresql` entry does). Only what the app imports when it boots is
 * recorded — a declaration no module imports never runs, and stays out.
 * DynamoDB tables are not described.
 */

/** Where the collector runs: the app's folder and the repository root. */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

export type ArchitectureSection = {
	section: string
	source: string
	version: 1
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
}

export type DatabaseArchitectureColumn = {
	/** The SQL column name. */
	name: string
	nullable: boolean
	/** The SQL type, as Drizzle writes it: `text`, `timestamp with time zone`. */
	type: string
}

export type DatabaseArchitectureRelation = {
	kind: 'many' | 'one'
	/** The relation's name in the relations declaration. */
	name: string
	/** The SQL name of the table it reaches. */
	to: string
}

export type DatabaseArchitectureTable = {
	/** The SQL table name. */
	id: string
	columns: DatabaseArchitectureColumn[]
	/** The entity class the rows hydrate into, when registered with one. */
	entity?: string
	/** The table's key in the schema declaration. */
	key: string
	/** The primary key's SQL columns. */
	primaryKey: string[]
	/** `defineDatabaseTables` registers it (a repository can be injected). */
	registered: boolean
	relations: DatabaseArchitectureRelation[]
	/** The soft-delete column, when it has one. */
	softDelete?: string
}

const SOURCE = '@turystack/nestjs-database'

function sqlType(column: Column): string {
	try {
		return (
			column as unknown as {
				getSQLType: () => string
			}
		).getSQLType()
	} catch {
		return column.columnType
	}
}

function primaryKeyOf(table: Table, columns: Column[]): string[] {
	const single = columns
		.filter((column) => column.primary)
		.map((column) => column.name)
	const composite = getTableConfig(table as PgTable).primaryKeys.flatMap(
		(key) => key.columns.map((column) => column.name),
	)
	return [
		...new Set([
			...single,
			...composite,
		]),
	]
}

function relationsOf(
	resolved: unknown,
): Map<string, DatabaseArchitectureRelation[]> {
	const bySource = new Map<string, DatabaseArchitectureRelation[]>()
	for (const declaration of Object.values(
		(resolved ?? {}) as Record<string, unknown>,
	)) {
		if (!(declaration instanceof Relations)) {
			continue
		}
		const source = getTableName(declaration.table)
		const config = declaration.config(
			createTableRelationsHelpers(declaration.table),
		)
		const list = bySource.get(source) ?? []
		for (const [name, relation] of Object.entries(config)) {
			if (!(relation instanceof One) && !(relation instanceof Many)) {
				continue
			}
			list.push({
				kind: relation instanceof Many ? 'many' : 'one',
				name,
				to: relation.referencedTableName,
			})
		}
		bySource.set(source, list)
	}
	return bySource
}

function tableOf(
	key: string,
	table: Table,
	registration: DatabaseArchitectureRegistration | undefined,
	relations: DatabaseArchitectureRelation[],
): DatabaseArchitectureTable {
	const columns = Object.values(getTableColumns(table)) as Column[]
	return {
		columns: columns.map((column) => ({
			name: column.name,
			nullable: !column.notNull,
			type: sqlType(column),
		})),
		id: getTableName(table),
		key,
		primaryKey: primaryKeyOf(table, columns),
		registered: registration !== undefined,
		relations: [
			...relations,
		].sort((left, right) => left.name.localeCompare(right.name)),
		...(registration?.entity && {
			entity: registration.entity,
		}),
		...(registration?.softDelete && {
			softDelete: registration.softDelete,
		}),
	}
}

/** Every table of every recorded schema, by SQL name. */
export function describeDatabaseTables(): DatabaseArchitectureTable[] {
	const tables = new Map<string, DatabaseArchitectureTable>()
	for (const [resolver, entry] of databaseArchitectureRegistry().schemas) {
		const materialized = materializeSchema(
			(
				resolver as (schema: unknown) => Parameters<typeof materializeSchema>[0]
			)(createSchemaBuilder()),
		) as Record<string, Table>
		const bySource = new Map<string, DatabaseArchitectureRelation[]>()
		for (const relationsResolver of entry.relations) {
			const resolved = (
				relationsResolver as (tables: unknown, helpers: unknown) => unknown
			)(materialized, {
				relations,
			})
			for (const [source, list] of relationsOf(resolved)) {
				bySource.set(source, [
					...(bySource.get(source) ?? []),
					...list,
				])
			}
		}
		for (const [key, table] of Object.entries(materialized)) {
			const summary = tableOf(
				key,
				table,
				entry.tables.get(key),
				bySource.get(getTableName(table)) ?? [],
			)
			const known = tables.get(summary.id)
			// A schema that only relates (no `defineDatabaseTables`) does not
			// undo another one's registration of the same table.
			tables.set(
				summary.id,
				known?.registered && !summary.registered
					? {
							...known,
							relations:
								summary.relations.length > 0
									? summary.relations
									: known.relations,
						}
					: summary,
			)
		}
	}
	return [
		...tables.values(),
	].sort((left, right) => left.id.localeCompare(right.id))
}

/** The `database` section: a summary of every recorded table. */
export function describeArchitecture(
	_context: ArchitectureContext = {},
): ArchitectureSection[] {
	const items = describeDatabaseTables()
	if (items.length === 0) {
		return []
	}
	return [
		{
			items,
			section: 'database',
			source: SOURCE,
			version: 1,
		},
	]
}

/** Alias of {@link describeArchitecture}. */
export const describeDatabaseArchitecture = describeArchitecture

/** Empties the registry — for tests. */
export function clearDatabaseArchitecture(): void {
	databaseArchitectureRegistry().schemas.clear()
}
