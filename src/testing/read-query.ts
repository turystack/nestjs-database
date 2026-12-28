import type { OrderByOperators } from 'drizzle-orm'

import { SEARCH_RECORD } from '@/repository/search-term.js'
import type { RepositoryOperators } from '@/repository/table-repository.types.js'

/**
 * The fields a `where` or `orderBy` callback receives: each one reads back as
 * its own name, so `fields.email` is `'email'` in what the callback returns.
 * Inside a `related` callback the name carries the path of relations that led
 * to it — `'seller.payouts.created_at'` — so it reads apart from an outer one.
 */
const fieldsOf = (path = '') =>
	new Proxy(
		{},
		{
			get: (_target, key) => `${path}${String(key)}`,
		},
	)

/** `related.<relation>.some(…)` as the relation, its condition, its options. */
const relatedOf = (path = ''): Record<string, unknown> =>
	new Proxy(
		{},
		{
			get: (_target, name) => {
				const relation = `${path}${String(name)}`
				const operands = (
					callback?: (fields: unknown, operators: unknown) => unknown,
					options?: unknown,
				) => {
					const condition = callback?.(fieldsOf(`${relation}.`), {
						...whereOperators,
						related: relatedOf(`${relation}.`),
					})

					if (options !== undefined) {
						return [
							relation,
							condition,
							options,
						]
					}

					return condition === undefined
						? [
								relation,
							]
						: [
								relation,
								condition,
							]
				}

				return {
					none: (...call: Parameters<typeof operands>) => ({
						none: operands(...call),
					}),
					some: (...call: Parameters<typeof operands>) => ({
						some: operands(...call),
					}),
				}
			},
		},
	)

/** What a condition list reads back as: drizzle drops `undefined` too. */
function present(conditions: unknown[]) {
	return conditions.filter((condition) => condition !== undefined)
}

/** `sql` as a tagged template and every helper drizzle hangs off it. */
const recordedSql = Object.assign(
	(strings: TemplateStringsArray, ...values: unknown[]) => ({
		sql: {
			strings: [
				...strings,
			],
			values,
		},
	}),
	{
		empty: () => ({
			sql: {
				empty: true,
			},
		}),
		fromList: (list: unknown[]) => ({
			sql: {
				fromList: list,
			},
		}),
		identifier: (value: string) => ({
			sql: {
				identifier: value,
			},
		}),
		join: (chunks: unknown[], separator?: unknown) => ({
			sql: {
				join: [
					chunks,
					separator,
				],
			},
		}),
		param: (value: unknown) => ({
			sql: {
				param: value,
			},
		}),
		placeholder: (name: string) => ({
			sql: {
				placeholder: name,
			},
		}),
		raw: (text: string) => ({
			sql: {
				raw: text,
			},
		}),
	},
)

type Recorder<TOperators> = {
	[TOperator in keyof TOperators]: (...operands: never[]) => unknown
}

/**
 * Every operator the repository hands a `where` callback, recording its call.
 *
 * Typed by `RepositoryOperators` — the same interface the repository's own
 * operator set implements — so an operator added there and missing here does
 * not compile. A one-operand operator reads back as its operand; the rest as
 * the list of their operands.
 */
const whereOperators = {
	addMinutes: (moment: unknown, minutes: unknown) => ({
		addMinutes: [
			moment,
			minutes,
		],
	}),
	and: (...conditions: unknown[]) => ({
		and: present(conditions),
	}),
	between: (field: unknown, minimum: unknown, maximum: unknown) => ({
		between: [
			field,
			minimum,
			maximum,
		],
	}),
	eq: (field: unknown, value: unknown) => ({
		eq: [
			field,
			value,
		],
	}),
	exists: (subquery: unknown) => ({
		exists: subquery,
	}),
	gt: (field: unknown, value: unknown) => ({
		gt: [
			field,
			value,
		],
	}),
	gte: (field: unknown, value: unknown) => ({
		gte: [
			field,
			value,
		],
	}),
	ilike: (field: unknown, pattern: unknown) => ({
		ilike: [
			field,
			pattern,
		],
	}),
	inArray: (field: unknown, values: unknown) => ({
		inArray: [
			field,
			values,
		],
	}),
	isNotNull: (field: unknown) => ({
		isNotNull: field,
	}),
	isNull: (field: unknown) => ({
		isNull: field,
	}),
	like: (field: unknown, pattern: unknown) => ({
		like: [
			field,
			pattern,
		],
	}),
	lt: (field: unknown, value: unknown) => ({
		lt: [
			field,
			value,
		],
	}),
	lte: (field: unknown, value: unknown) => ({
		lte: [
			field,
			value,
		],
	}),
	ne: (field: unknown, value: unknown) => ({
		ne: [
			field,
			value,
		],
	}),
	never: () => ({
		never: true,
	}),
	not: (condition: unknown) => ({
		not: condition,
	}),
	notBetween: (field: unknown, minimum: unknown, maximum: unknown) => ({
		notBetween: [
			field,
			minimum,
			maximum,
		],
	}),
	notExists: (subquery: unknown) => ({
		notExists: subquery,
	}),
	notIlike: (field: unknown, pattern: unknown) => ({
		notIlike: [
			field,
			pattern,
		],
	}),
	notInArray: (field: unknown, values: unknown) => ({
		notInArray: [
			field,
			values,
		],
	}),
	notLike: (field: unknown, pattern: unknown) => ({
		notLike: [
			field,
			pattern,
		],
	}),
	or: (...conditions: unknown[]) => ({
		or: present(conditions),
	}),
	related: relatedOf(),
	sql: recordedSql,
} satisfies Recorder<Omit<RepositoryOperators, 'related'>> & {
	related: unknown
}

/** Every operator drizzle hands an `orderBy` callback, recording its call. */
const orderByOperators = {
	asc: (field: unknown) => ({
		asc: field,
	}),
	desc: (field: unknown) => ({
		desc: field,
	}),
	sql: recordedSql,
} satisfies Recorder<OrderByOperators>

/** A `where` or `orderBy` as drizzle takes it: a value, or a callback. */
type Clause = unknown

type Query = {
	orderBy?: Clause
	where?: Clause
	withDeleted?: boolean
}

/**
 * A clause with every search condition in it — `searchCondition`, `matchesTerm`
 * — as what it was built from: `{ searchCondition: { fields, mode, term } }`,
 * `{ matchesTerm: [field, term, mode] }`. They are real SQL, not operators the
 * reader hands out, so they are found in what the callback returned.
 */
// biome-ignore lint/suspicious/noExplicitAny: a spec opens the clause it wrote (`where.and[0]`), and nothing here knows its shape
function readSearches(value: unknown): any {
	if (typeof value !== 'object' || value === null) {
		return value
	}

	if (SEARCH_RECORD in value) {
		return value[SEARCH_RECORD]
	}

	if (Array.isArray(value)) {
		return value.map(readSearches)
	}

	// Anything with a class — a Date, a table, drizzle's own SQL — is a value.
	return Object.getPrototypeOf(value) === Object.prototype
		? Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [
					key,
					readSearches(entry),
				]),
			)
		: value
}

function read(clause: Clause, operators: unknown) {
	return typeof clause === 'function'
		? readSearches(clause(fieldsOf(), operators))
		: clause
}

/**
 * The query a use case handed a repository, read back as data: what it
 * filtered on, how it ordered, and whether it read removed rows. A spec
 * asserts on this rather than on the callback, which no fake ever runs.
 *
 * @example
 * ```ts
 * const [query] = vi.mocked(userRepository.findFirst).mock.calls[0] ?? []
 *
 * expect(readQuery(query).where).toEqual({
 *   eq: ['email', 'ada@example.com'],
 * })
 * ```
 */
export function readQuery(query: unknown) {
	const { orderBy, where, withDeleted } = (query ?? {}) as Query

	return {
		orderBy: read(orderBy, orderByOperators),
		where: read(where, whereOperators),
		withDeleted: withDeleted ?? false,
	}
}

/** The operator sets, for the test that holds them to drizzle's. */
export const recordedOperators = {
	orderBy: orderByOperators,
	where: whereOperators,
}
