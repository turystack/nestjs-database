import {
	and,
	type Column,
	getTableColumns,
	is,
	isNull,
	One,
	type SQL,
	sql,
	type Table,
} from 'drizzle-orm'

import { column, RelatedValue, type SortTerm } from './find-page.js'
import {
	aliasedFields,
	opaque,
	type RelatedSource,
	type RelatedTarget,
	relationJoin,
} from './related-tables.js'
import { markCondition } from './test-mark.js'

import { i18nMetaOf } from '@/i18n/i18n.column.js'
import { queryLocale } from '@/i18n/i18n.locale.js'
import { localizedName } from '@/i18n/i18n.repository.js'

type Fields = Record<string, unknown>

/** What a `relatedSort` callback returns: which relation, which column. */
class RelatedColumn {
	constructor(
		readonly relation: string,
		readonly column: string,
	) {}
}

/** `related.<relation>.<column>`, whatever the names: checked once read. */
const RELATED = new Proxy(
	{},
	{
		get: (_relations, relation) =>
			new Proxy(
				{},
				{
					get: (_columns, name) =>
						new RelatedColumn(String(relation), String(name)),
				},
			),
	},
)

/** `relatedSort` as the caller declares it, its types erased. */
export type RelatedSortMap = Readonly<
	Record<string, (related: never) => unknown>
>

/** What the sort reads from the repository it runs in. */
export type RelatedSortContext = {
	/** The filter of the related table for the call's reader, if it has any. */
	readerFilter: (
		name: string,
		target: RelatedTarget,
	) => ((fields: Fields) => SQL | undefined) | undefined
	source: RelatedSource
	table: string
	withDeleted: boolean | undefined
}

/**
 * The caller's sort, each name `relatedSort` declares turned into the column
 * of the relation it stands for. Its field becomes `<relation>.<column>` — the
 * column of the reader's locale for an i18n field — which is what a cursor's
 * signature then says.
 */
export function relatedTerms(
	sort: readonly SortTerm[] | undefined,
	relatedSort: RelatedSortMap | undefined,
	context: RelatedSortContext,
): readonly SortTerm[] | undefined {
	return sort?.map((term, index) => {
		const pick =
			relatedSort && Object.hasOwn(relatedSort, term.field)
				? relatedSort[term.field]
				: undefined

		return pick ? relatedTerm(term, pick, `__sort_${index}`, context) : term
	})
}

function relatedTerm(
	term: SortTerm,
	pick: (related: never) => unknown,
	alias: string,
	context: RelatedSortContext,
): SortTerm {
	const { source, table } = context
	const picked = pick(RELATED as never)

	if (!(picked instanceof RelatedColumn)) {
		throw new Error(
			`[TableRepository] relatedSort.${term.field} on "${table}" does not return a column of a relation — (related) => related.<relation>.<column>`,
		)
	}

	const name = picked.relation
	const target = source.relation(table, name)

	if (!target) {
		throw new Error(
			`[TableRepository] relatedSort.${term.field} on "${table}" names "${name}", which does not resolve to a relation of the client — declare it with defineDatabaseRelations`,
		)
	}

	if (!is(target.relation, One)) {
		throw new Error(
			`[TableRepository] relatedSort.${term.field} on "${table}" goes through "${name}", a to-many relation: a row has no single value there to be ordered by`,
		)
	}

	const fields = aliasedFields(target.table, alias)
	const meta = i18nMetaOf(target.table)
	const key = meta
		? localizedName(meta, picked.column, queryLocale(), target.target)
		: picked.column
	const sorted = column(
		fields as Record<string, Column>,
		key,
		`relatedSort.${term.field} on "${name}"`,
	)
	const softDelete = context.withDeleted
		? undefined
		: source.softDelete(target.target)
	const visible = context.readerFilter(name, target)?.(fields)
	const condition = and(
		softDelete ? isNull(fields[softDelete] as Column) : undefined,
		markCondition(fields, 'read'),
		visible && sql`(${visible})`,
	)

	return {
		direction: term.direction,
		field: `${name}.${key}`,
		// Everything of the related table goes in the subquery's own `where`, so
		// a row the call may not see is no value — NULL — and the row sorted by
		// it stays in the page.
		related: (outer) => {
			const join = relationJoin(
				source,
				table,
				name,
				target.relation,
				outer,
				alias,
			)
			const where = and(join.condition, condition)
			const first = join.references.some((reference) => reference.primary)
				? undefined
				: firstByKey(target.table, fields)

			return new RelatedValue(sorted, (value) =>
				// Sealed: the root's alias is not for the columns in here.
				opaque(
					sql`(select ${value} from ${target.table} as ${sql.identifier(alias)} where ${where}${first})`,
				),
			)
		},
	}
}

/**
 * A relation joined by the related table's primary key finds one row at most.
 * Any other key may hold several — a `one` declared from the other side, with
 * no unique index — and the first by primary key is then the one, the same on
 * every page.
 */
function firstByKey(table: Table, fields: Fields): SQL {
	const key = Object.entries(getTableColumns(table)).find(
		([, candidate]) => candidate.primary,
	)?.[0] as string

	return sql` order by ${fields[key]} limit 1`
}
