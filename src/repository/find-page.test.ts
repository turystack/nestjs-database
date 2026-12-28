import { BadRequestError } from '@turystack/exceptions'
import { generateId } from '@turystack/fields/id'
import { CursorPaginationSchema, maxCursorLength } from '@turystack/query-dsl'
import { getTableColumns, type SQL } from 'drizzle-orm'
import {
	boolean,
	date,
	integer,
	numeric,
	PgDialect,
	pgEnum,
	pgTable,
	smallint,
	text,
	timestamp,
	uuid,
} from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { id } from '@/drizzle/id.column.drizzle.js'
import {
	carriesText,
	cursorRefusal,
	cursorText,
	decodeCursor,
	encodeCursor,
	escapeLike,
	expiredCursor,
	filterCondition,
	inclusiveCursor,
	keysetCondition,
	matchesTerm,
	orderBy,
	searchCondition,
	sortTerms,
} from '@/repository/find-page.js'
import { searchPatterns } from '@/repository/search-term.js'

/** A cursor refusal whose operator-only `detail` names `text`. */
const refusedWith = (text: string) =>
	expect.objectContaining({
		detail: expect.stringContaining(text),
	})

const product = pgTable('product', {
	active: boolean('active'),
	created_at: timestamp('created_at'),
	created_text: timestamp('created_text', {
		mode: 'string',
	}),
	name: text('name'),
	product_id: uuid('product_id').primaryKey(),
	tags: text('tags').array(),
	total: integer('total'),
})

const columns = getTableColumns(product) as never

const stage = pgEnum('stage', [
	'draft',
	'live',
])

/** One column of every kind the cursor validates on its own terms. */
const kind = pgTable('kind', {
	amount: numeric('amount'),
	day: date('day', {
		mode: 'date',
	}),
	day_text: date('day_text'),
	kind_id: uuid('kind_id').primaryKey(),
	rank: smallint('rank'),
	stage: stage('stage'),
	stamped_at: timestamp('stamped_at', {
		withTimezone: true,
	}),
})

const kindColumns = getTableColumns(kind) as never

const P1 = '0190a0b0-0000-7000-8000-000000000001'
const dialect = new PgDialect()
const context = {
	now: new Date('2026-10-23T15:00:00.000Z'),
	timeZone: 'America/Sao_Paulo',
}

function render(condition: SQL | undefined) {
	const { params, sql } = dialect.sqlToQuery(condition as SQL)

	return {
		params,
		sql,
	}
}

function filter(value: Record<string, unknown>) {
	return render(filterCondition(columns, value, context))
}

describe('filterCondition', () => {
	it('translates a number range bound by bound', () => {
		expect(
			filter({
				total: {
					greaterThanOrEqual: 10,
					lessThan: 50,
					operator: 'range',
				},
			}),
		).toEqual({
			params: [
				10,
				50,
			],
			sql: '("product"."total" >= $1 and "product"."total" < $2)',
		})
	})

	it('translates equal on a number', () => {
		expect(
			filter({
				total: {
					operator: 'equal',
					value: 42,
				},
			}).sql,
		).toBe('"product"."total" = $1')
	})

	it('resolves a date range in the requested zone before comparing', () => {
		const { params, sql } = filter({
			created_at: {
				operator: 'equal',
				value: {
					date: '2026-10-23',
					kind: 'date',
				},
			},
		})

		expect(sql).toBe(
			'("product"."created_at" >= $1 and "product"."created_at" < $2)',
		)
		// The day in São Paulo is 03:00Z to 03:00Z — not midnight UTC.
		expect(params).toEqual([
			'2026-10-23T03:00:00.000Z',
			'2026-10-24T03:00:00.000Z',
		])
	})

	it('resolves a relative date from the given now', () => {
		const { params } = filter({
			created_at: {
				greaterThanOrEqual: {
					kind: 'relative',
					shift: {
						amount: -1,
						unit: 'h',
					},
				},
				operator: 'range',
			},
		})

		expect(params).toEqual([
			'2026-10-23T14:00:00.000Z',
		])
	})

	it('hands a string-mode timestamp the ISO text, not a Date', () => {
		const { params } = filter({
			created_text: {
				greaterThanOrEqual: {
					at: new Date('2026-01-01T00:00:00.000Z'),
					kind: 'instant',
				},
				operator: 'range',
			},
		})

		expect(params).toEqual([
			'2026-01-01T00:00:00.000Z',
		])
	})

	it('translates a list, keeping rows without a value out of an exclusion', () => {
		expect(
			filter({
				name: {
					operator: 'in',
					values: [
						'a',
						'b',
					],
				},
			}).sql,
		).toBe('"product"."name" in ($1, $2)')
		expect(
			filter({
				name: {
					operator: 'not_in',
					values: [
						'a',
					],
				},
			}).sql,
		).toBe('("product"."name" is null or "product"."name" not in ($1))')
	})

	it('translates empty and present to NULL checks', () => {
		expect(
			filter({
				name: {
					operator: 'empty',
				},
			}).sql,
		).toBe('"product"."name" is null')
		expect(
			filter({
				name: {
					operator: 'present',
				},
			}).sql,
		).toBe('"product"."name" is not null')
	})

	it('counts an empty array as empty on an array column', () => {
		expect(
			filter({
				tags: {
					operator: 'empty',
				},
			}).sql,
		).toBe('("product"."tags" is null or cardinality("product"."tags") = 0)')
		expect(
			filter({
				tags: {
					operator: 'present',
				},
			}).sql,
		).toBe(
			'("product"."tags" is not null and cardinality("product"."tags") > 0)',
		)
	})

	it('translates tags to the array operators', () => {
		const tags = (operator: string) =>
			filter({
				tags: {
					operator,
					values: [
						'a',
					],
				},
			}).sql

		expect(tags('any')).toBe('"product"."tags" && $1')
		expect(tags('all')).toBe('"product"."tags" @> $1')
		expect(tags('none')).toBe(
			'("product"."tags" is null or not "product"."tags" && $1)',
		)
	})

	it('translates a boolean to equality and skips absent values', () => {
		expect(
			filter({
				active: true,
				name: undefined,
			}).sql,
		).toBe('"product"."active" = $1')
	})

	it('ANDs every filter', () => {
		expect(
			filter({
				active: false,
				total: {
					operator: 'equal',
					value: 1,
				},
			}).sql,
		).toBe('("product"."active" = $1 and "product"."total" = $2)')
	})

	it('refuses a filter on a column the table does not have', () => {
		expect(() =>
			filter({
				price: {
					operator: 'empty',
				},
			}),
		).toThrow('names "price", which is not a column of this table')
	})
})

describe('search', () => {
	it('escapes the LIKE wildcards and the escape itself', () => {
		expect(escapeLike('50%_off\\now')).toBe('50\\%\\_off\\\\now')
	})

	it('ORs the fields, ignoring case and accents, per mode', () => {
		const search = (mode: 'contains' | 'exact' | 'starts_with') =>
			render(
				searchCondition(columns, {
					fields: [
						'name',
						'product_id',
					],
					mode,
					term: '5%',
				}),
			)

		expect(search('contains')).toEqual({
			params: [
				'5%',
				'5%',
			],
			sql: '("product"."name"::text ~* $1 or "product"."product_id"::text ~* $2)',
		})
		expect(search('starts_with').params[0]).toBe('^5%')
		expect(search('exact').params[0]).toBe('^5%$')
	})

	it('matches any SQL against one term, contains unless told otherwise', () => {
		expect(render(matchesTerm(product.name, '5'))).toEqual({
			params: [
				'5',
			],
			sql: '"product"."name"::text ~* $1',
		})
		expect(render(matchesTerm(product.name, '5', 'exact')).params).toEqual([
			'^5$',
		])
	})

	it('tries the start of a long term before the whole of it', () => {
		expect(render(matchesTerm(product.name, '1234567890123', 'exact'))).toEqual(
			{
				params: [
					'^123456789012',
					'^1234567890123$',
				],
				sql: '("product"."name"::text ~* $1 and "product"."name"::text ~* $2)',
			},
		)
	})

	it('also matches the values the caller resolved the term to, and skips an empty list', () => {
		expect(
			render(
				searchCondition(columns, {
					fields: [
						'name',
					],
					matchingValues: {
						name: [],
						product_id: [
							P1,
						],
						tags: undefined,
					},
					mode: 'contains',
					term: 'propri',
				}),
			),
		).toEqual({
			params: [
				...searchPatterns('propri', 'contains'),
				P1,
			],
			sql: '("product"."name"::text ~* $1 or "product"."product_id" in ($2))',
		})
	})

	it('refuses a matching value on a column the table does not have', () => {
		expect(() =>
			searchCondition(columns, {
				fields: [
					'name',
				],
				matchingValues: {
					nope: [
						'x',
					],
				},
				mode: 'contains',
				term: 'x',
			}),
		).toThrow('search names "nope"')
	})
})

describe('sort', () => {
	it('appends the primary key as the last tie-breaker', () => {
		expect(
			sortTerms(
				[
					{
						direction: 'desc',
						field: 'total',
					},
				],
				'product_id',
			),
		).toEqual([
			{
				direction: 'desc',
				field: 'total',
			},
			{
				direction: 'asc',
				field: 'product_id',
			},
		])
	})

	it('keeps the primary key where the caller put it', () => {
		expect(
			sortTerms(
				[
					{
						direction: 'desc',
						field: 'product_id',
					},
				],
				'product_id',
			),
		).toHaveLength(1)
	})

	it('orders by the primary key when there is no sort', () => {
		expect(sortTerms(undefined, 'product_id')).toEqual([
			{
				direction: 'asc',
				field: 'product_id',
			},
		])
	})

	it('puts NULLs last, and mirrors everything when read backwards', () => {
		const terms = sortTerms(
			[
				{
					direction: 'desc',
					field: 'total',
				},
			],
			'product_id',
		)

		expect(
			orderBy(columns, terms, false).map((part) => render(part).sql),
		).toEqual([
			'"product"."total" desc nulls last',
			'"product"."product_id" asc',
		])
		expect(
			orderBy(columns, terms, true).map((part) => render(part).sql),
		).toEqual([
			'"product"."total" asc nulls first',
			'"product"."product_id" desc',
		])
	})
})

describe('keysetCondition', () => {
	const terms = sortTerms(
		[
			{
				direction: 'desc',
				field: 'total',
			},
		],
		'product_id',
	)

	it('is after on the first term, or tied on it and after on the key', () => {
		expect(
			render(
				keysetCondition(
					columns,
					terms,
					[
						5,
						'p1',
					],
					false,
				),
			),
		).toEqual({
			params: [
				5,
				5,
				'p1',
			],
			sql: '(("product"."total" < $1 or "product"."total" is null) or ("product"."total" = $2 and "product"."product_id" > $3))',
		})
	})

	it('treats a NULL boundary as last going forward', () => {
		expect(
			render(
				keysetCondition(
					columns,
					terms,
					[
						null,
						'p1',
					],
					false,
				),
			).sql,
		).toBe('("product"."total" is null and "product"."product_id" > $1)')
	})

	it('treats NULLs as first going backwards', () => {
		expect(
			render(
				keysetCondition(
					columns,
					terms,
					[
						5,
						'p1',
					],
					true,
				),
			).sql,
		).toBe(
			'("product"."total" > $1 or ("product"."total" = $2 and "product"."product_id" < $3))',
		)
		expect(
			render(
				keysetCondition(
					columns,
					terms,
					[
						null,
						'p1',
					],
					true,
				),
			).sql,
		).toBe(
			'("product"."total" is not null or ("product"."total" is null and "product"."product_id" < $1))',
		)
	})
})

describe('cursor on an id key', () => {
	const ledger = pgTable('ledger', {
		ledger_id: id('led'),
	})
	const ledgerColumns = getTableColumns(ledger) as never
	const terms = sortTerms(undefined, 'ledger_id')
	const decode = (value: unknown) =>
		decodeCursor(
			'ledger',
			terms,
			Buffer.from(
				JSON.stringify({
					signature: 'ledger_id:asc',
					table: 'ledger',
					values: [
						value,
					],
					version: 1,
				}),
			).toString('base64url'),
			ledgerColumns,
			'ledger_id',
		)

	it('round-trips an id of the key prefix', () => {
		const key = generateId('led')

		expect(decode(key).values).toEqual([
			key,
		])
	})

	it.each([
		"x' OR '1'='1",
		'usr_00VdDB0dsU6VR8YL7XH7stf4',
		'led_short',
	])(
		'refuses %j, which the text column would take and answer empty',
		(value) => {
			expect(() => decode(value)).toThrow(
				refusedWith('ledger_id: not an id of prefix "led"'),
			)
		},
	)
})

describe('cursor', () => {
	const terms = sortTerms(
		[
			{
				direction: 'desc',
				field: 'created_at',
			},
		],
		'product_id',
	)
	const row = {
		created_at: '2026-01-01T00:00:00.123456',
		product_id: P1,
	}
	const forged = (keys: unknown[], extra: Record<string, unknown> = {}) =>
		Buffer.from(
			JSON.stringify({
				signature: 'created_at:desc,product_id:asc',
				table: 'product',
				values: keys,
				version: 1,
				...extra,
			}),
		).toString('base64url')

	it('round-trips the boundary values, a timestamp as its database text', () => {
		const cursor = encodeCursor('product', terms, row, 'product_id')

		expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
		expect(
			decodeCursor('product', terms, cursor, columns, 'product_id'),
		).toEqual({
			inclusive: false,
			values: [
				'2026-01-01T00:00:00.123456',
				P1,
			],
		})
	})

	it('compares a timestamp boundary as the column type, microseconds kept', () => {
		const { values } = decodeCursor(
			'product',
			terms,
			encodeCursor('product', terms, row, 'product_id'),
			columns,
			'product_id',
		)

		expect(
			render(keysetCondition(columns, terms, values as unknown[], false)).sql,
		).toContain('"product"."created_at" < $1::timestamp')
	})

	it('carries every date and timestamp kind as text, in either mode', () => {
		const all = getTableColumns(kind)

		expect(carriesText(all.day)).toBe(true)
		expect(carriesText(all.day_text)).toBe(true)
		expect(carriesText(all.stamped_at)).toBe(true)
		expect(carriesText(getTableColumns(product).created_text)).toBe(true)
		expect(carriesText(all.rank)).toBe(false)
	})

	it('renders the carried text with to_char, never the DateStyle-bound cast', () => {
		const all = getTableColumns(kind)
		const sqlOf = (target: Parameters<typeof cursorText>[0]) =>
			render(cursorText(target)).sql

		expect(sqlOf(all.day)).toBe(
			`case when isfinite("kind"."day") then to_char("kind"."day", 'YYYY-MM-DD') else "kind"."day"::text end`,
		)
		expect(sqlOf(all.stamped_at)).toBe(
			`case when isfinite("kind"."stamped_at") then to_char("kind"."stamped_at" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') else "kind"."stamped_at"::text end`,
		)
		expect(sqlOf(getTableColumns(product).created_at)).toContain(
			`to_char("product"."created_at", 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
		)
	})

	it('casts a date boundary back to date instead of mapping it as a Date', () => {
		const dayTerms = sortTerms(
			[
				{
					direction: 'asc',
					field: 'day',
				},
			],
			'kind_id',
		)
		const { values } = decodeCursor(
			'kind',
			dayTerms,
			encodeCursor(
				'kind',
				dayTerms,
				{
					day: '2026-01-02',
					kind_id: P1,
				},
				'kind_id',
			),
			kindColumns,
			'kind_id',
		)

		expect(
			render(keysetCondition(kindColumns, dayTerms, values as unknown[], false))
				.sql,
		).toContain('"kind"."day" > $1::date')
	})

	it('refuses a cursor from another table, as a bad request', () => {
		const cursor = encodeCursor('order', terms, row, 'product_id')

		expect(() =>
			decodeCursor('product', terms, cursor, columns, 'product_id'),
		).toThrow(BadRequestError)
		expect(() =>
			decodeCursor('product', terms, cursor, columns, 'product_id'),
		).toThrow(
			expect.objectContaining({
				detail: expect.stringContaining(
					'issued for table "order", not "product"',
				),
			}),
		)
	})

	it('refuses a cursor from another sort', () => {
		const cursor = encodeCursor(
			'product',
			sortTerms(undefined, 'product_id'),
			row,
			'product_id',
		)

		expect(() =>
			decodeCursor('product', terms, cursor, columns, 'product_id'),
		).toThrow(refusedWith('issued for sort "product_id:asc"'))
	})

	it('refuses a value of the wrong type for its column, or a NULL key', () => {
		const wrongType = forged([
			42,
			P1,
		])
		const nullKey = forged([
			'2026-01-01 00:00:00',
			null,
		])

		expect(() =>
			decodeCursor('product', terms, wrongType, columns, 'product_id'),
		).toThrow(refusedWith('created_at: not a timestamp'))
		expect(() =>
			decodeCursor('product', terms, nullKey, columns, 'product_id'),
		).toThrow(refusedWith('product_id: null for a column that holds no NULL'))
		expect(() =>
			decodeCursor('product', terms, 'not-a-cursor', columns, 'product_id'),
		).toThrow(BadRequestError)
	})

	it('refuses a value its column type would refuse, before the database does', () => {
		const kindTerms = (field: string) =>
			sortTerms(
				[
					{
						direction: 'asc',
						field,
					},
				],
				'kind_id',
			)
		const decode = (field: string, value: unknown, key: unknown = P1) =>
			decodeCursor(
				'kind',
				kindTerms(field),
				Buffer.from(
					JSON.stringify({
						signature: `${field}:asc,kind_id:asc`,
						table: 'kind',
						values: [
							value,
							key,
						],
						version: 1,
					}),
				).toString('base64url'),
				kindColumns,
				'kind_id',
			)

		expect(() => decode('rank', 1, "x' OR '1'='1")).toThrow(
			refusedWith('kind_id: not a uuid'),
		)
		expect(() => decode('rank', 40_000)).toThrow(
			refusedWith('rank: not an integer the column holds'),
		)
		expect(() => decode('rank', 1.5)).toThrow(
			refusedWith('rank: not an integer the column holds'),
		)
		expect(() => decode('amount', '1e5')).toThrow(
			refusedWith('amount: not a numeric'),
		)
		expect(() => decode('stage', 'gone')).toThrow(
			refusedWith('stage: not a value of the enum'),
		)
		expect(() => decode('day', '2026-01-02T00:00:00.000Z')).toThrow(
			refusedWith('day: not a date'),
		)
		expect(() => decode('day_text', '02/01/2026')).toThrow(
			refusedWith('day_text: not a date'),
		)

		for (const [field, value] of [
			[
				'rank',
				-32_768,
			],
			[
				'amount',
				'-12.50',
			],
			[
				'stage',
				'live',
			],
			[
				'day',
				'2026-01-02',
			],
			[
				'day',
				'infinity',
			],
			[
				'stamped_at',
				'2026-01-02T03:04:05.123456Z',
			],
		] as const) {
			expect(decode(field, value).values?.[0]).toBe(value)
		}

		for (const field of [
			'rank',
			'amount',
			'stage',
			'day',
		]) {
			try {
				decode(field, {
					$b: '1',
				})
				expect.unreachable()
			} catch (error) {
				expect(error).toBeInstanceOf(BadRequestError)
				expect((error as BadRequestError).code).toBe('database.invalid_cursor')
				expect((error as BadRequestError).metadata).toBeUndefined()
			}
		}
	})

	it('reads the boundary row in when the cursor is a turn-around', () => {
		const cursor = encodeCursor('product', terms, row, 'product_id')
		const turned = inclusiveCursor(cursor)
		const decoded = decodeCursor(
			'product',
			terms,
			turned,
			columns,
			'product_id',
		)

		expect(decoded.inclusive).toBe(true)
		expect(decoded.values).toEqual(
			decodeCursor('product', terms, cursor, columns, 'product_id').values,
		)
		expect(inclusiveCursor(turned)).toBe(turned)
		expect(
			render(
				keysetCondition(
					columns,
					terms,
					decoded.values as unknown[],
					true,
					true,
				),
			).sql,
		).toBe(
			'(("product"."created_at" > $1::timestamp or ("product"."created_at" = $2::timestamp and "product"."product_id" < $3)) or ("product"."created_at" = $4::timestamp and "product"."product_id" = $5))',
		)
		expect(() =>
			decodeCursor(
				'product',
				terms,
				forged(
					[
						row.created_at,
						P1,
					],
					{
						inclusive: 2,
					},
				),
				columns,
				'product_id',
			),
		).toThrow(refusedWith('not a cursor this table issued'))
	})

	it('answers a data exception from the database as a bad cursor, nothing else', () => {
		const driver = Object.assign(
			new Error('date/time field value out of range'),
			{
				code: '22008',
			},
		)
		const refused = cursorRefusal(
			Object.assign(new Error('Failed query: select …'), {
				cause: driver,
			}),
		)

		expect(refused).toBeInstanceOf(BadRequestError)
		expect(refused?.detail).toContain('SQLSTATE 22008')
		expect(refused?.message).not.toContain('SQLSTATE')
		expect(refused?.code).toBe('database.invalid_cursor')
		expect(refused?.metadata).toBeUndefined()
		expect(
			cursorRefusal(
				Object.assign(new Error('Failed query'), {
					cause: Object.assign(new Error('relation does not exist'), {
						code: '42P01',
					}),
				}),
			),
		).toBeUndefined()
		expect(cursorRefusal(new Error('connection terminated'))).toBeUndefined()
	})

	describe("past query-dsl's cap", () => {
		const byName = sortTerms(
			[
				{
					direction: 'asc',
					field: 'name',
				},
			],
			'product_id',
		)
		const payloadOf = (cursor: string) =>
			JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
		const named = (name: string) => ({
			name,
			product_id: P1,
		})

		it('keeps the values while they fit, the turned cursor included', () => {
			const cursor = encodeCursor(
				'product',
				byName,
				named('é'.repeat(1300)),
				'product_id',
			)

			expect(payloadOf(cursor).values[0]).toBe('é'.repeat(1300))
			expect(inclusiveCursor(cursor).length).toBeLessThanOrEqual(
				maxCursorLength,
			)
		})

		it('falls back to the key alone, a cursor the query schema accepts', () => {
			const cursor = encodeCursor(
				'product',
				byName,
				named('é'.repeat(5000)),
				'product_id',
			)

			expect(cursor.length).toBeLessThanOrEqual(maxCursorLength)
			expect(payloadOf(cursor)).toEqual({
				reference: P1,
				signature: 'name:asc,product_id:asc',
				table: 'product',
				version: 1,
			})
			expect(
				CursorPaginationSchema().parse({
					previous_cursor: cursor,
				}).cursor?.value,
			).toBe(cursor)
			expect(
				decodeCursor('product', byName, cursor, columns, 'product_id'),
			).toEqual({
				inclusive: false,
				reference: P1,
			})
			expect(
				decodeCursor(
					'product',
					byName,
					inclusiveCursor(cursor),
					columns,
					'product_id',
				),
			).toEqual({
				inclusive: true,
				reference: P1,
			})
		})

		it('never issues a cursor past the cap, at any length around the switch', () => {
			const kinds = new Set<string>()

			for (let length = 2900; length <= 3100; length += 1) {
				const cursor = encodeCursor(
					'product',
					byName,
					named('a'.repeat(length)),
					'product_id',
				)

				const payload = payloadOf(cursor)

				kinds.add('reference' in payload ? 'reference' : 'value')
				expect(cursor.length).toBeLessThanOrEqual(maxCursorLength)
				expect(inclusiveCursor(cursor).length).toBeLessThanOrEqual(
					maxCursorLength,
				)
			}

			expect(kinds).toEqual(
				new Set([
					'reference',
					'value',
				]),
			)
		})

		it('checks a reference cursor like a value cursor: table, sort and key type', () => {
			const cursor = encodeCursor(
				'product',
				byName,
				named('é'.repeat(5000)),
				'product_id',
			)
			const forgedReference = (extra: Record<string, unknown>) =>
				Buffer.from(
					JSON.stringify({
						signature: 'name:asc,product_id:asc',
						table: 'product',
						version: 1,
						...extra,
					}),
				).toString('base64url')
			const decode = (value: string) =>
				decodeCursor('product', byName, value, columns, 'product_id')

			expect(() =>
				decodeCursor('product', terms, cursor, columns, 'product_id'),
			).toThrow(
				expect.objectContaining({
					detail: expect.stringContaining(
						'issued for sort "name:asc,product_id:asc"',
					),
				}),
			)
			expect(() =>
				decodeCursor('order', byName, cursor, columns, 'product_id'),
			).toThrow(
				expect.objectContaining({
					detail: expect.stringContaining(
						'issued for table "product", not "order"',
					),
				}),
			)
			expect(() =>
				decode(
					forgedReference({
						reference: "x' OR '1'='1",
					}),
				),
			).toThrow(refusedWith('product_id: not a uuid'))
			expect(() =>
				decode(
					forgedReference({
						reference: null,
					}),
				),
			).toThrow(refusedWith('product_id: null for a column that holds no NULL'))
			expect(() =>
				decode(
					forgedReference({
						reference: P1,
						values: [
							'a',
							P1,
						],
					}),
				),
			).toThrow(refusedWith('not a cursor this table issued'))
		})

		it('refuses, loudly and before issuing, a key that cannot fit either', () => {
			const note = pgTable('note', {
				body: text('body'),
				note_id: text('note_id').primaryKey(),
			})
			const noteTerms = sortTerms(
				[
					{
						direction: 'asc',
						field: 'body',
					},
				],
				'note_id',
			)

			expect(getTableColumns(note).note_id.primary).toBe(true)
			expect(() =>
				encodeCursor(
					'note',
					noteTerms,
					{
						body: 'b'.repeat(5000),
						note_id: 'n'.repeat(5000),
					},
					'note_id',
				),
			).toThrow('cannot issue a cursor of at most 4096 characters')
		})

		it('says an expired reference as its own code', () => {
			expect(expiredCursor()).toBeInstanceOf(BadRequestError)
			expect(expiredCursor().code).toBe('database.cursor_expired')
			expect(expiredCursor().metadata).toBeUndefined()
		})
	})
})
