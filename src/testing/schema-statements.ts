import { is, SQL } from 'drizzle-orm'
import {
	getTableConfig,
	type PgColumn,
	PgDialect,
	type PgTable,
} from 'drizzle-orm/pg-core'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'

/**
 * The statements that create a schema's tables on an empty database, rendered
 * from the same Drizzle tables the repositories are built from: for an
 * end-to-end test of a library, which ships tables and no migration. A table
 * written by hand in a test drifts from the schema and keeps passing.
 *
 * A project tests on its migrations instead (`integrationDatabase`).
 *
 * Columns, keys, unique constraints, checks, indexes and foreign keys are
 * written. What this does not know — a partial or expression index, an
 * identity column, a policy — throws instead of being left out.
 *
 * @example
 * ```ts
 * for (const statement of schemaStatements(databaseSchema)) {
 *   await pool.query(statement)
 * }
 * ```
 */
export function schemaStatements(
	schemaResolver: (schema: never) => unknown,
): string[] {
	const resolve = schemaResolver as (
		schema: ReturnType<typeof createSchemaBuilder>,
	) => Parameters<typeof materializeSchema>[0]
	const tables = Object.values(
		materializeSchema(resolve(createSchemaBuilder())),
	) as PgTable[]
	const dialect = new PgDialect()
	const rendered = tables.map((table) => tableStatements(table, dialect))

	return [
		...rendered.flatMap((table) => table.statements),
		// Last, so the order the tables were declared in never matters.
		...rendered.flatMap((table) => table.references),
	]
}

/** One table's statements: `CREATE TABLE`, then each `CREATE INDEX`. */
function tableStatements(
	table: PgTable,
	dialect: PgDialect,
): {
	references: string[]
	statements: string[]
} {
	const config = getTableConfig(table)
	const unsupported = [
		config.primaryKeys.length > 0 && 'a composite primary key',
		config.policies.length > 0 && 'policies',
		config.enableRLS && 'row-level security',
		config.schema && `a schema (${config.schema})`,
	].filter(Boolean)

	if (unsupported.length > 0) {
		throw new Error(
			`[schemaStatements] ${config.name} declares ${unsupported.join(', ')}, which this renderer does not write — teach it before testing against it`,
		)
	}

	const columns = config.columns.map((column) => {
		if (column.generatedIdentity) {
			throw new Error(
				`[schemaStatements] ${config.name}.${column.name} is an identity column, which this renderer does not write`,
			)
		}

		return [
			quote(column.name),
			column.getSQLType(),
			column.primary ? 'PRIMARY KEY' : '',
			column.notNull && !column.primary ? 'NOT NULL' : '',
			column.isUnique
				? `${column.uniqueName ? `CONSTRAINT ${quote(column.uniqueName)} ` : ''}UNIQUE${nulls(column.uniqueType === 'not distinct')}`
				: '',
			column.default === undefined
				? ''
				: `DEFAULT ${defaultOf(column, dialect)}`,
			column.generated
				? `GENERATED ALWAYS AS (${expression(column.generated.as, column, dialect)}) STORED`
				: '',
		]
			.filter(Boolean)
			.join(' ')
	})
	const constraints = config.uniqueConstraints.map((constraint) => {
		const name = constraint.getName()

		if (!name) {
			throw new Error(
				`[schemaStatements] ${config.name} has an unnamed unique constraint, which this renderer does not write`,
			)
		}

		return `CONSTRAINT ${quote(name)} UNIQUE${nulls(constraint.nullsNotDistinct)} (${constraint.columns
			.map((column) => quote(column.name))
			.join(', ')})`
	})
	const checks = config.checks.map(
		(check) =>
			`CONSTRAINT ${quote(check.name)} CHECK (${inline(check.value, dialect)})`,
	)
	const references = config.foreignKeys.map((foreignKey) => {
		const { columns, foreignColumns, foreignTable } = foreignKey.reference()
		const names = (list: typeof columns) =>
			list.map((column) => quote(column.name)).join(', ')

		return [
			`ALTER TABLE ${quote(config.name)} ADD CONSTRAINT ${quote(foreignKey.getName())}`,
			`FOREIGN KEY (${names(columns)})`,
			`REFERENCES ${quote(getTableConfig(foreignTable).name)} (${names(foreignColumns)})`,
			foreignKey.onDelete ? `ON DELETE ${foreignKey.onDelete}` : '',
			foreignKey.onUpdate ? `ON UPDATE ${foreignKey.onUpdate}` : '',
		]
			.filter(Boolean)
			.join(' ')
	})
	const indexes = config.indexes.map(({ config: index }) => {
		if (index.where || !index.name) {
			throw new Error(
				`[schemaStatements] ${config.name} has an index this renderer does not write (partial, or unnamed)`,
			)
		}

		// Only a btree orders its entries: any other method refuses ASC and NULLS.
		const isOrdered = (index.method ?? 'btree') === 'btree'
		const parts = index.columns.map((column) => {
			if (is(column, SQL) || !column || !('indexConfig' in column)) {
				throw new Error(
					`[schemaStatements] ${index.name} indexes an expression, which this renderer does not write`,
				)
			}

			const { nulls: placed, opClass, order } = column.indexConfig ?? {}

			return [
				quote(column.name as string),
				opClass ?? '',
				isOrdered && order ? order.toUpperCase() : '',
				isOrdered && placed ? `NULLS ${placed.toUpperCase()}` : '',
			]
				.filter(Boolean)
				.join(' ')
		})
		const storage = Object.entries(index.with ?? {})

		return [
			`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX${index.concurrently ? ' CONCURRENTLY' : ''} ${quote(index.name)}`,
			`ON ${index.only ? 'ONLY ' : ''}${quote(config.name)}`,
			`USING ${index.method ?? 'btree'} (${parts.join(', ')})`,
			storage.length > 0
				? `WITH (${storage.map(([key, value]) => `${key} = ${value}`).join(', ')})`
				: '',
		]
			.filter(Boolean)
			.join(' ')
	})

	return {
		references,
		statements: [
			`CREATE TABLE ${quote(config.name)} (\n\t${[
				...columns,
				...constraints,
				...checks,
			].join(',\n\t')}\n)`,
			...indexes,
		],
	}
}

function nulls(notDistinct: boolean): string {
	return notDistinct ? ' NULLS NOT DISTINCT' : ''
}

/** A generated column's expression: SQL, a callback building it, or a value. */
function expression(
	value: unknown,
	column: PgColumn,
	dialect: PgDialect,
): string {
	const built = typeof value === 'function' ? (value as () => unknown)() : value

	return is(built, SQL) ? inline(built, dialect) : constant(built, column)
}

function inline(value: SQL, dialect: PgDialect): string {
	const query = dialect.sqlToQuery(value)

	if (query.params.length > 0) {
		throw new Error(
			`[schemaStatements] an expression with bound values (${query.sql}) is not written`,
		)
	}

	return query.sql
}

function defaultOf(column: PgColumn, dialect: PgDialect): string {
	const value: unknown = column.default

	return is(value, SQL) ? inline(value, dialect) : constant(value, column)
}

/** A value as the column itself writes it: JSON for `jsonb`, `{}` for an array, ISO for a date. */
function constant(value: unknown, column: PgColumn): string {
	if (value === null) {
		return 'NULL'
	}

	const written: unknown = column.mapToDriverValue(value)

	return typeof written === 'number' ||
		typeof written === 'bigint' ||
		typeof written === 'boolean'
		? String(written)
		: literal(String(written))
}

function quote(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`
}

function literal(text: string): string {
	return `'${text.replaceAll("'", "''")}'`
}
