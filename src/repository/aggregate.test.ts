import { drizzle } from 'drizzle-orm/node-postgres'
import {
	bigint,
	boolean,
	integer,
	jsonb,
	numeric,
	pgTable,
	text,
	timestamp,
	uuid,
} from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { TableRepository } from './table-repository.js'

const invoice = pgTable('invoice', {
	amount: numeric('amount').notNull(),
	deleted_at: timestamp('deleted_at'),
	external_id: uuid('external_id'),
	invoice_id: text('invoice_id').primaryKey(),
	is_gift: boolean('is_gift').notNull(),
	organization_id: text('organization_id').notNull(),
	paid_at: timestamp('paid_at', {
		withTimezone: true,
	}),
	payload: jsonb('payload'),
	points: bigint('points', {
		mode: 'bigint',
	}),
	sent_at: timestamp('sent_at'),
	total_cents: integer('total_cents').notNull(),
})

/** A repository over a driver that answers `rows` and keeps each statement. */
function setup(rows: unknown[][] = [], softDelete?: string) {
	const query = vi.fn(
		async (
			_statement: {
				text: string
			},
			_values: unknown[],
		) => ({
			rows,
		}),
	)
	const database = drizzle({
		query,
	} as never)

	return {
		query,
		repository: new TableRepository(() => database, 'invoice', invoice, {
			softDelete,
		}),
		statement: () => ({
			parameters: query.mock.calls[0]?.[1],
			text: query.mock.calls[0]?.[0].text,
		}),
	}
}

describe('aggregate', () => {
	it('counts per id in one statement', async () => {
		const { query, repository, statement } = setup([
			[
				'org_1',
				'30',
			],
			[
				'org_2',
				'2',
			],
		])

		await expect(
			repository.aggregate({
				by: [
					'organization_id',
				],
				count: true,
				where: {
					is_gift: false,
				},
			}),
		).resolves.toEqual([
			{
				by: {
					organization_id: 'org_1',
				},
				count: 30,
			},
			{
				by: {
					organization_id: 'org_2',
				},
				count: 2,
			},
		])
		expect(query).toHaveBeenCalledTimes(1)
		expect(statement()).toEqual({
			parameters: [
				false,
			],
			text: 'select "organization_id", count(*) from "invoice" where "invoice"."is_gift" = $1 group by 1 order by 1 asc nulls last',
		})
	})

	it('reads a period on the calendar of the time zone, grouped by position', async () => {
		const { repository, statement } = setup([
			[
				'2026-01-01',
				'2026-01-01',
				'12.50',
			],
		])

		await expect(
			repository.aggregate({
				by: {
					day: {
						column: 'paid_at',
						unit: 'day',
					},
					month: {
						column: 'sent_at',
						unit: 'month',
					},
				},
				sum: [
					'amount',
				],
				timeZone: 'America/Sao_Paulo',
			}),
		).resolves.toEqual([
			{
				by: {
					day: '2026-01-01',
					month: '2026-01-01',
				},
				sum: {
					amount: '12.50',
				},
			},
		])
		expect(statement()).toEqual({
			parameters: [
				'day',
				'America/Sao_Paulo',
				'month',
				'America/Sao_Paulo',
			],
			text: `select to_char(date_trunc($1::text, "invoice"."paid_at" at time zone $2::text), 'YYYY-MM-DD'), to_char(date_trunc($3::text, ("invoice"."sent_at" at time zone 'UTC') at time zone $4::text), 'YYYY-MM-DD'), coalesce(sum("amount"), 0) from "invoice" group by 1, 2 order by 1 asc nulls last, 2 asc nulls last`,
		})
	})

	it('answers one row without by, neither grouped nor ordered, each value in its type', async () => {
		const { repository, statement } = setup([
			[
				'3',
				'1',
				'900',
				'12345678901234567890',
				'2.5000000000000000',
				null,
				'2026-01-02 03:04:05+00',
			],
		])

		await expect(
			repository.aggregate({
				avg: [
					'total_cents',
				],
				count: {
					all: true,
					gifts: {
						is_gift: true,
					},
				},
				max: [
					'paid_at',
				],
				min: [
					'total_cents',
				],
				sum: [
					'total_cents',
					'points',
				],
			}),
		).resolves.toEqual([
			{
				avg: {
					total_cents: 2.5,
				},
				count: {
					all: 3,
					gifts: 1,
				},
				max: {
					paid_at: new Date('2026-01-02T03:04:05.000Z'),
				},
				min: {
					total_cents: null,
				},
				sum: {
					points: 12_345_678_901_234_567_890n,
					total_cents: 900,
				},
			},
		])
		expect(statement().text).toBe(
			'select count(*), count(*) filter (where "invoice"."is_gift" = $1), coalesce(sum("total_cents"), 0), coalesce(sum("points"), 0), avg("total_cents"), min("total_cents"), max("paid_at") from "invoice"',
		)
	})

	it('sorts by a value it reads, ties by the groups, and cuts', async () => {
		const { repository, statement } = setup()

		await repository.aggregate({
			by: [
				'organization_id',
				'is_gift',
			],
			count: true,
			limit: 5,
			sort: [
				{
					direction: 'desc',
					field: 'sum.total_cents',
				},
				{
					direction: 'desc',
					field: 'by.is_gift',
				},
			],
			sum: [
				'total_cents',
			],
		})

		expect(statement().text).toContain(
			'group by 1, 2 order by 4 desc nulls last, 2 desc nulls last, 1 asc nulls last limit $1',
		)
	})

	it('leaves the removed rows out, unless withDeleted', async () => {
		const live = setup([], 'deleted_at')
		const all = setup([], 'deleted_at')

		await live.repository.aggregate({
			count: true,
		})
		await all.repository.aggregate({
			count: true,
			withDeleted: true,
		})

		expect(live.statement().text).toContain('"invoice"."deleted_at" is null')
		expect(all.statement().text).not.toContain('deleted_at')
	})

	it('refuses a total a number would round', async () => {
		const { repository } = setup([
			[
				'9007199254740993',
			],
		])

		await expect(
			repository.aggregate({
				sum: [
					'total_cents',
				],
			}),
		).rejects.toThrow('"total_cents" is 9007199254740993')
	})

	it.each([
		[
			'nothing asked',
			{},
			'asks for nothing',
		],
		[
			'an empty by',
			{
				by: [],
				count: true,
			},
			'empty by',
		],
		[
			'an unknown column',
			{
				by: [
					'missing',
				],
			},
			'aggregate by names "missing", which is not a column',
		],
		[
			'a group of JSON',
			{
				by: [
					'payload',
				],
			},
			'it is not one value',
		],
		[
			'a sum of text',
			{
				sum: [
					'organization_id',
				],
			},
			'it is not a number',
		],
		[
			'an average of dates',
			{
				avg: [
					'paid_at',
				],
			},
			'it is not a number',
		],
		[
			'the maximum of a uuid',
			{
				max: [
					'external_id',
				],
			},
			'PostgreSQL has no max for it',
		],
		[
			'the day of a text',
			{
				by: {
					day: {
						column: 'organization_id',
						unit: 'day',
					},
				},
				timeZone: 'UTC',
			},
			'it has no instant to place',
		],
		[
			'an unknown unit',
			{
				by: {
					day: {
						column: 'paid_at',
						unit: 'hour',
					},
				},
				timeZone: 'UTC',
			},
			'got the unit "hour"',
		],
		[
			'a day of no time zone',
			{
				by: {
					day: {
						column: 'paid_at',
						unit: 'day',
					},
				},
			},
			'needs a timeZone',
		],
		[
			'a conditional count with no condition',
			{
				count: {
					late: () => undefined,
				},
			},
			'count.late has no condition',
		],
		[
			'an undefined scope value',
			{
				count: true,
				where: {
					organization_id: undefined,
				},
			},
			'where.organization_id is undefined',
		],
		[
			'a sort by what it does not read',
			{
				by: [
					'organization_id',
				],
				count: true,
				sort: [
					{
						direction: 'desc',
						field: 'sum.total_cents',
					},
				],
			},
			'one of by.organization_id, count',
		],
	])('refuses %s before any statement', async (_name, options, message) => {
		const { query, repository } = setup()

		await expect(repository.aggregate(options as never)).rejects.toThrow(
			message,
		)
		expect(query).not.toHaveBeenCalled()
	})
})
