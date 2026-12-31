import {
	aliasedTableColumn,
	and,
	between,
	Column,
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
	type NormalizedRelation,
	ne,
	normalizeRelation,
	not,
	notBetween,
	notExists,
	notIlike,
	notInArray,
	notLike,
	or,
	type Relation,
	SQL,
	type SQLWrapper,
	sql,
	type Table,
	type TablesRelationalConfig,
} from 'drizzle-orm'

import type {
	AddMinutes,
	RelatedTables,
	RepositoryOperators,
	WhereOperators,
} from './table-repository.types.js'
import { markCondition } from './test-mark.js'

import { i18nMetaOf } from '@/i18n/i18n.column.js'
import { queryLocale } from '@/i18n/i18n.locale.js'
import { localizeFields } from '@/i18n/i18n.repository.js'

type Fields = Record<string, unknown>

/** Drizzle's operators: what every `where` starts from. */
export const WHERE_OPERATORS: WhereOperators = {
	and,
	between,
	eq,
	exists,
	gt,
	gte,
	ilike,
	inArray,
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
	or,
	sql,
}

/**
 * A condition, sealed against Drizzle's relational query.
 *
 * That query rewrites every column of its `where` to the root table's alias —
 * another table's too — so an `exists` over another table would compare the
 * root with itself and match whenever that table has any row. Behind a
 * `getSQL()` wrapper the rewrite does not reach it: the root's columns render
 * as the query handed them (aliased already), any other table's as written.
 */
export function sealed(condition: SQL | undefined): SQLWrapper | undefined {
	return (
		condition && {
			getSQL: () => condition,
		}
	)
}

/**
 * `query` with every column of another table sealed against the same rewrite.
 *
 * A column of `table` written from the schema is left to it: that is how it
 * gets the alias the statement gave the root. Any other — another table's, or
 * an explicit `alias()` of the same one — already says whose it is.
 */
export function keepingTables<TQuery>(query: TQuery, table: Table): TQuery {
	if (!is(query, SQL)) {
		return query
	}

	const chunks = query.queryChunks.map((chunk) =>
		is(chunk, Column) && !isOwnColumn(chunk, table)
			? opaque(sql`${chunk}`)
			: keepingTables(chunk, table),
	)

	// The same object when nothing changed: a copy would drop its decoder.
	return chunks.every((chunk, index) => chunk === query.queryChunks[index])
		? query
		: (new SQL(chunks) as TQuery)
}

const isOwnColumn = (column: Column, table: Table): boolean =>
	getTableUniqueName(column.table) === getTableUniqueName(table)

// ---------------------------------------------------------------------------
// never, addMinutes
// ---------------------------------------------------------------------------

const never = (): SQL => sql`false`

/**
 * A date the database computes. A comparison encodes its other side with the
 * left one's `mapToDriverValue`; without it a `Date` would reach `pg` as it
 * is, and bind in the time zone of the process.
 */
type Moment = SQL<Date> & {
	mapToDriverValue: (value: unknown) => unknown
}

const isMoment = (value: unknown): value is Moment =>
	is(value, SQL) && 'mapToDriverValue' in value

const isTimestamp = (value: unknown): value is Column =>
	is(value, Column) &&
	(value.columnType === 'PgTimestamp' ||
		value.columnType === 'PgTimestampString')

const addMinutes = ((moment: unknown, minutes: unknown): Moment => {
	if (!isMoment(moment) && !isTimestamp(moment)) {
		throw new Error(
			'[TableRepository] addMinutes takes a timestamp column, or another addMinutes',
		)
	}

	const isColumn = is(minutes, Column)

	if (!isColumn && !Number.isFinite(minutes)) {
		throw new Error(
			`[TableRepository] addMinutes takes a finite number of minutes, or a numeric column — got ${String(minutes)}`,
		)
	}

	const amount = isColumn
		? sql`coalesce(${minutes}, 0)`
		: sql`${minutes}::double precision`

	return Object.assign(
		sql<Date>`(${moment} + ${amount} * interval '1 minute')`,
		{
			// A string column takes its text as it is, and would hand a `Date` on
			// to `pg` untouched.
			mapToDriverValue: (value: unknown) =>
				value instanceof Date && moment.mapToDriverValue(value) === value
					? value.toISOString()
					: moment.mapToDriverValue(value),
		},
	)
}) as AddMinutes

// ---------------------------------------------------------------------------
// related
// ---------------------------------------------------------------------------

/** A relation as the client resolves it: its table, by object and schema key. */
export type RelatedTarget = {
	relation: Relation
	table: Table
	target: string
}

/** What `related` reads from the repository it runs in. */
export type RelatedSource = {
	/** The client's relational config: what a relation's join is read from. */
	config: () => {
		schema: TablesRelationalConfig
		tableNamesMap: Record<string, string>
	}
	/** The relation `name` of `table`, `undefined` when the client has none. */
	relation: (table: string, name: string) => RelatedTarget | undefined
	softDelete: (table: string) => string | undefined
}

type RelatedCallback = (
	fields: Fields,
	operators: RepositoryOperators,
) => SQL | undefined

/**
 * The operators of one `where`: the ones it was handed, plus `never`,
 * `addMinutes` and `related` over the relations of `table`, joined with
 * `fields` — the row the condition is about, its columns as the statement
 * names them.
 *
 * `next` numbers the aliases of the whole `where`, not of one level: a
 * callback may call the `related` of a level around it, and a repeated alias
 * would then hide the row it means to compare with.
 */
export function repositoryOperators(
	source: RelatedSource,
	table: string,
	fields: Fields,
	operators: WhereOperators = WHERE_OPERATORS,
	next: () => number = counter(),
): RepositoryOperators {
	const related = new Proxy({} as Record<string, unknown>, {
		get(_target, name) {
			if (typeof name !== 'string') {
				return undefined
			}

			const target = source.relation(table, name)

			if (!target) {
				throw new Error(
					`[TableRepository] related.${name} on "${table}" does not resolve to a relation of the client — declare it with defineDatabaseRelations`,
				)
			}

			const subquery = (
				callback: RelatedCallback | undefined,
				options:
					| {
							withDeleted?: boolean
					  }
					| undefined,
			) =>
				relatedRows(
					source,
					table,
					name,
					target,
					fields,
					next,
					callback,
					options?.withDeleted,
				)

			return {
				none: (callback?: RelatedCallback, options?: object) =>
					opaque(sql`not exists ${subquery(callback, options)}`),
				some: (callback?: RelatedCallback, options?: object) =>
					opaque(sql`exists ${subquery(callback, options)}`),
			}
		},
	}) as RelatedTables

	return {
		...operators,
		addMinutes,
		never,
		related,
	}
}

function counter(): () => number {
	let count = 0

	return () => {
		count += 1

		return count
	}
}

/** {@link sealed}, as an `SQL` that renders with no parentheses of its own. */
export function opaque(condition: SQL): SQL {
	return sql`${{
		getSQL: () => condition,
		shouldOmitSQLParens: () => true,
	}}`
}

/** `(select 1 from <table> as <alias> where <join> and <live> and <condition>)` */
function relatedRows(
	source: RelatedSource,
	table: string,
	name: string,
	{ relation, table: relatedTable, target }: RelatedTarget,
	outer: Fields,
	next: () => number,
	callback: RelatedCallback | undefined,
	withDeleted: boolean | undefined,
): SQL {
	const alias = `__related_${next()}`
	const join = relationJoin(source, table, name, relation, outer, alias)
	const fields = aliasedFields(relatedTable, alias)
	const softDelete = withDeleted ? undefined : source.softDelete(target)
	const condition = callback?.(
		localizeFields(fields, i18nMetaOf(relatedTable), queryLocale, target),
		repositoryOperators(source, target, fields, WHERE_OPERATORS, next),
	)
	const where = and(
		join.condition,
		softDelete ? isNull(fields[softDelete] as Column) : undefined,
		markCondition(fields, 'read'),
		// Parenthesised: a raw `a or b` would otherwise undo the join.
		condition && sql`(${condition})`,
	)

	// Drizzle renders an aliased table as its alias alone, so the `as` is ours.
	return sql`(select 1 from ${relatedTable} as ${sql.identifier(alias)} where ${where})`
}

/** The columns of a table under an alias. */
export function aliasedFields(table: Table, alias: string): Fields {
	return Object.fromEntries(
		Object.entries(getTableColumns(table)).map(([key, column]) => [
			key,
			aliasedTableColumn(column, alias),
		]),
	)
}

/**
 * The join of a relation: the related table under `alias`, with `outer` — the
 * row of the relation's own table, its columns as the statement names them.
 */
export function relationJoin(
	source: RelatedSource,
	table: string,
	name: string,
	relation: Relation,
	outer: Fields,
	alias: string,
): {
	condition: SQL | undefined
	/** The related table's side of it. */
	references: readonly Column[]
} {
	const join = joinOf(source, table, name, relation)

	return {
		condition: and(
			...join.references.map((reference, index) =>
				eq(
					aliasedTableColumn(reference, alias),
					fieldOf(outer, relation.sourceTable, join.fields[index] as Column),
				),
			),
		),
		references: join.references,
	}
}

/** The columns a relation joins by, as Drizzle reads them for a `with`. */
function joinOf(
	source: RelatedSource,
	table: string,
	name: string,
	relation: Relation,
): NormalizedRelation {
	const { schema, tableNamesMap } = source.config()

	try {
		return normalizeRelation(schema, tableNamesMap, relation)
	} catch (error) {
		throw new Error(
			`[TableRepository] related.${name} on "${table}" cannot be joined: ${(error as Error).message}`,
			{
				cause: error,
			},
		)
	}
}

/** `column` of `table` as `fields` names it — aliased, when the query does. */
function fieldOf(fields: Fields, table: Table, column: Column): Column {
	const key = Object.entries(getTableColumns(table)).find(
		([, candidate]) => candidate.name === column.name,
	)?.[0]

	return fields[key as string] as Column
}
