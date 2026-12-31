import { type Column, count as countRows, type SQL, sql } from 'drizzle-orm'

import { column } from './find-page.js'
import type { AggregateUnit } from './table-repository.types.js'

type Columns = Record<string, Column>

/** A calendar period of a timestamp column, as `by` names it. */
export type Period = {
	column: string
	unit: AggregateUnit
}

/** What `aggregate` reads, its types erased to their shape. */
export type AggregateMeasures = {
	avg?: readonly string[]
	by?: readonly string[] | Readonly<Record<string, string | Period>>
	count?: true | Readonly<Record<string, unknown>>
	max?: readonly string[]
	min?: readonly string[]
	sum?: readonly string[]
}

const UNITS: readonly AggregateUnit[] = [
	'day',
	'week',
	'month',
	'year',
]

const COLUMN_MEASURES = [
	'sum',
	'avg',
	'min',
	'max',
] as const

/** Types PostgreSQL has an order for and no `min`/`max`: uuid only from 18 on. */
const WITHOUT_EXTREMES = [
	'PgBoolean',
	'PgUUID',
]

function isNumeric(target: Column): boolean {
	return (
		target.dataType === 'number' ||
		target.dataType === 'bigint' ||
		target.columnType === 'PgNumeric'
	)
}

function refuse(
	name: string,
	purpose: string,
	target: Column,
	why: string,
): never {
	throw new Error(
		`[TableRepository] ${purpose} names "${name}", a ${target.columnType} column: ${why}`,
	)
}

/**
 * The first day of the period the row falls in, on the calendar of
 * `timeZone`, as `YYYY-MM-DD`. A column without a zone holds UTC, as the
 * filters read it.
 */
function periodStart(
	name: string,
	target: Column,
	unit: AggregateUnit,
	timeZone: string | undefined,
): SQL {
	const isTimestamp =
		target.columnType === 'PgTimestamp' ||
		target.columnType === 'PgTimestampString'

	if (!isTimestamp) {
		refuse(name, 'aggregate by period', target, 'it has no instant to place')
	}

	if (!UNITS.includes(unit)) {
		throw new Error(
			`[TableRepository] aggregate by period of "${name}" got the unit "${unit}" — one of ${UNITS.join(', ')}`,
		)
	}

	if (!timeZone) {
		throw new Error(
			`[TableRepository] aggregate by ${unit} of "${name}" needs a timeZone: the ${unit} a row falls in depends on it`,
		)
	}

	const { withTimezone } = target as Column & {
		withTimezone?: boolean
	}
	const instant = withTimezone
		? sql`${target}`
		: sql`(${target} at time zone 'UTC')`

	return sql`to_char(date_trunc(${unit}::text, ${instant} at time zone ${timeZone}::text), 'YYYY-MM-DD')`
}

/**
 * A sum in the type the column reads as: exact text for a `numeric`, a
 * bigint for a `bigint`, a number otherwise — refused, never rounded, when an
 * integer total no longer fits one.
 */
function sumOf(name: string, target: Column): SQL {
	const total = sql`coalesce(sum(${target}), 0)`

	if (target.dataType === 'bigint') {
		return total.mapWith((value) => BigInt(value))
	}

	if (target.dataType !== 'number') {
		return total.mapWith(String)
	}

	// An integer total arrives as text, a float one as a number.
	return total.mapWith((value: string | number) => {
		const sum = Number(value)
		const isInteger = typeof value === 'string' && /^-?\d+$/.test(value)

		if (isInteger && !Number.isSafeInteger(sum)) {
			throw new Error(
				`[TableRepository] aggregate sum of "${name}" is ${value}, past what a number holds exactly — declare the column with mode 'bigint'`,
			)
		}

		return sum
	})
}

function measureOf(
	measure: (typeof COLUMN_MEASURES)[number],
	name: string,
	target: Column,
): SQL {
	if (measure === 'sum' || measure === 'avg') {
		if (!isNumeric(target)) {
			refuse(name, `aggregate ${measure}`, target, 'it is not a number')
		}

		return measure === 'sum'
			? sumOf(name, target)
			: sql`avg(${target})`.mapWith(Number)
	}

	if (
		target.dataType === 'json' ||
		target.dataType === 'array' ||
		WITHOUT_EXTREMES.includes(target.columnType)
	) {
		refuse(
			name,
			`aggregate ${measure}`,
			target,
			`PostgreSQL has no ${measure} for it`,
		)
	}

	return sql`${sql.raw(measure)}(${target})`.mapWith(target)
}

/**
 * The `select` of an aggregate — `by`, `count`, `sum`, `avg`, `min`, `max`,
 * each an object of the names the call gave — and where each value stands in
 * it. `GROUP BY` and `ORDER BY` go by position: written again, a period would
 * bind its unit and zone under other parameters, which PostgreSQL takes for
 * another expression.
 */
export function aggregateSelection(
	columns: Columns,
	options: AggregateMeasures,
	context: {
		/** The condition of one conditional count. */
		condition: (where: unknown) => SQL | undefined
		timeZone?: string
	},
): {
	fields: Record<string, unknown>
	groups: SQL[]
	/** `by.<name>`, `count`, `count.<name>`, `sum.<column>`… → its position. */
	positions: ReadonlyMap<string, number>
} {
	const fields: Record<string, unknown> = {}
	const positions = new Map<string, number>()
	const add = (kind: string, name: string, value: unknown) => {
		fields[kind] = {
			...(fields[kind] as object | undefined),
			[name]: value,
		}
		positions.set(`${kind}.${name}`, positions.size + 1)
	}
	const { by } = options
	const groups = Array.isArray(by)
		? (by as string[]).map((name) => [
				name,
				name,
			])
		: Object.entries(by ?? {})

	if (by && groups.length === 0) {
		throw new Error(
			'[TableRepository] aggregate got an empty by — leave it out for one row over everything',
		)
	}

	for (const [name, group] of groups as [
		string,
		string | Period,
	][]) {
		if (typeof group !== 'string') {
			const target = column(columns, group.column, 'aggregate by')

			add(
				'by',
				name,
				periodStart(group.column, target, group.unit, context.timeZone),
			)
			continue
		}

		const target = column(columns, group, 'aggregate by')

		if (target.dataType === 'json' || target.dataType === 'array') {
			refuse(group, 'aggregate by', target, 'it is not one value')
		}

		add('by', name, target)
	}

	const groupCount = positions.size

	if (options.count === true) {
		fields.count = countRows()
		positions.set('count', positions.size + 1)
	}

	for (const [name, where] of Object.entries(
		options.count === true ? {} : (options.count ?? {}),
	)) {
		const condition = where === true ? undefined : context.condition(where)

		// Counting every row under a name that promises some of them would
		// answer a wrong number in silence.
		if (where !== true && !condition) {
			throw new Error(
				`[TableRepository] aggregate count.${name} has no condition — pass true to count every row`,
			)
		}

		add(
			'count',
			name,
			condition
				? sql`count(*) filter (where ${condition})`.mapWith(Number)
				: countRows(),
		)
	}

	for (const measure of COLUMN_MEASURES) {
		for (const name of options[measure] ?? []) {
			add(
				measure,
				name,
				measureOf(measure, name, column(columns, name, `aggregate ${measure}`)),
			)
		}
	}

	if (positions.size === 0) {
		throw new Error(
			'[TableRepository] aggregate asks for nothing — pass by, count, sum, avg, min or max',
		)
	}

	return {
		fields,
		groups: Array.from(
			{
				length: groupCount,
			},
			(_, index) => sql.raw(String(index + 1)),
		),
		positions,
	}
}

/**
 * The order asked for, then every group: two groups that tie keep one order,
 * so a `limit` cuts the same ones every time. NULLs last.
 */
export function aggregateOrder(
	positions: ReadonlyMap<string, number>,
	sort:
		| readonly {
				direction: 'asc' | 'desc'
				field: string
		  }[]
		| undefined,
): SQL[] {
	const named = (sort ?? []).map(({ direction, field }) => {
		const position = positions.get(field)

		if (!position) {
			throw new Error(
				`[TableRepository] aggregate sorts by "${field}", which this call does not read — one of ${[
					...positions.keys(),
				].join(', ')}`,
			)
		}

		return {
			direction,
			position,
		}
	})
	const ties = [
		...positions,
	]
		.filter(
			([field, position]) =>
				field.startsWith('by.') &&
				!named.some((term) => term.position === position),
		)
		.map(([, position]) => ({
			direction: 'asc',
			position,
		}))

	return [
		...named,
		...ties,
	].map(({ direction, position }) =>
		direction === 'desc'
			? sql.raw(`${position} desc nulls last`)
			: sql.raw(`${position} asc nulls last`),
	)
}
