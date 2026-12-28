import { getOperators, getOrderByOperators, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { matchesTerm, searchCondition } from '@/repository/find-page.js'
import type { RepositoryOperators } from '@/repository/table-repository.types.js'
import { readQuery, recordedOperators } from '@/testing/read-query.js'

type Fields = Record<string, string>

type RecordedRelated = Record<
	string,
	{
		none: RecordedRelation
		some: RecordedRelation
	}
>

type RecordedRelation = (
	callback?: (
		fields: Fields,
		operators: RepositoryOperators<RecordedRelated>,
	) => unknown,
	options?: {
		withDeleted?: boolean
	},
) => never

/** What one `where` callback reads back as. */
function readWhere(
	where: (
		fields: Fields,
		operators: RepositoryOperators<RecordedRelated>,
	) => unknown,
) {
	return readQuery({
		where,
	}).where
}

describe('readQuery', () => {
	it('hands a clause a spec can open without a cast', () => {
		const { where } = readQuery({
			where: (
				fields: {
					status: unknown
				},
				{
					eq,
				}: {
					eq: (left: unknown, right: unknown) => unknown
				},
			) => eq(fields.status, 'paid'),
		})

		expect(where.eq[1]).toBe('paid')
	})

	it('records every operator the repository hands a where, and no other', () => {
		expect(Object.keys(recordedOperators.where).sort()).toEqual(
			[
				...Object.keys(getOperators()),
				'addMinutes',
				'never',
				'related',
			].sort(),
		)
	})

	it('records every operator drizzle hands an orderBy, and no other', () => {
		expect(Object.keys(recordedOperators.orderBy).sort()).toEqual(
			Object.keys(getOrderByOperators()).sort(),
		)
	})

	it('records every helper drizzle hangs off sql, and no other', () => {
		const { sql: recordedSql } = recordedOperators.where

		expect(Object.keys(recordedSql).sort()).toEqual(Object.keys(sql).sort())
	})

	it.each([
		'eq',
		'ne',
		'gt',
		'gte',
		'lt',
		'lte',
	] as const)('reads %s as the field and the value', (operator) => {
		expect(
			readWhere((fields, operators) =>
				operators[operator](fields.email as never, 'ada@example.com'),
			),
		).toEqual({
			[operator]: [
				'email',
				'ada@example.com',
			],
		})
	})

	it.each([
		'like',
		'notLike',
		'ilike',
		'notIlike',
	] as const)('reads %s as the field and the pattern', (operator) => {
		expect(
			readWhere((fields, operators) =>
				operators[operator](fields.name as never, '%Ada%'),
			),
		).toEqual({
			[operator]: [
				'name',
				'%Ada%',
			],
		})
	})

	it.each([
		'inArray',
		'notInArray',
	] as const)('reads %s as the field and the values', (operator) => {
		expect(
			readWhere((fields, operators) =>
				operators[operator](fields.status as never, [
					'active',
					'invited',
				]),
			),
		).toEqual({
			[operator]: [
				'status',
				[
					'active',
					'invited',
				],
			],
		})
	})

	it.each([
		'between',
		'notBetween',
	] as const)('reads %s as the field and both bounds', (operator) => {
		expect(
			readWhere((fields, operators) =>
				operators[operator](fields.created_at as never, 1, 9),
			),
		).toEqual({
			[operator]: [
				'created_at',
				1,
				9,
			],
		})
	})

	it.each([
		'isNull',
		'isNotNull',
	] as const)('reads %s as the field alone', (operator) => {
		expect(
			readWhere((fields, operators) =>
				operators[operator](fields.deleted_at as never),
			),
		).toEqual({
			[operator]: 'deleted_at',
		})
	})

	it.each([
		'exists',
		'notExists',
	] as const)('reads %s as the subquery alone', (operator) => {
		const subquery = {
			from: 'membership',
		}

		expect(
			readWhere((_fields, operators) => operators[operator](subquery as never)),
		).toEqual({
			[operator]: subquery,
		})
	})

	it('reads a search condition as the search it was built from, wherever it is', () => {
		const search = {
			fields: [
				'name',
			] as 'name'[],
			mode: 'contains' as const,
			term: 'João',
		}

		expect(
			readWhere((fields, { and, eq, related, sql }) =>
				and(
					eq(fields.status as never, 'active'),
					searchCondition(fields as never, search as never),
					related.seller.some((seller) =>
						searchCondition(seller as never, search as never),
					),
					sql`exists (${matchesTerm(fields.email as never, 'joao', 'exact')})`,
				),
			),
		).toEqual({
			and: [
				{
					eq: [
						'status',
						'active',
					],
				},
				{
					searchCondition: {
						fields: [
							'name',
						],
						mode: 'contains',
						term: 'João',
					},
				},
				{
					some: [
						'seller',
						{
							searchCondition: {
								fields: [
									'seller.name',
								],
								mode: 'contains',
								term: 'João',
							},
						},
					],
				},
				{
					sql: {
						strings: [
							'exists (',
							')',
						],
						values: [
							{
								matchesTerm: [
									'email',
									'joao',
									'exact',
								],
							},
						],
					},
				},
			],
		})
	})

	it('hands back a value with a class as it is', () => {
		const moment = new Date(0)

		expect(
			readWhere((fields, { gt }) => gt(fields.created_at as never, moment)),
		).toEqual({
			gt: [
				'created_at',
				moment,
			],
		})
	})

	it('reads not as the condition it negates', () => {
		expect(
			readWhere((fields, operators) =>
				operators.not(operators.isNull(fields.deleted_at as never)),
			),
		).toEqual({
			not: {
				isNull: 'deleted_at',
			},
		})
	})

	it.each([
		'and',
		'or',
	] as const)(
		'reads %s as its conditions, dropping undefined like drizzle',
		(operator) => {
			expect(
				readWhere((fields, operators) =>
					operators[operator](
						operators.eq(fields.user_id as never, 'u1'),
						undefined,
						operators.isNull(fields.deleted_at as never),
					),
				),
			).toEqual({
				[operator]: [
					{
						eq: [
							'user_id',
							'u1',
						],
					},
					{
						isNull: 'deleted_at',
					},
				],
			})
		},
	)

	it('reads sql as its template strings and values', () => {
		expect(
			readWhere(
				(fields, operators) =>
					operators.sql`lower(${fields.email}) = ${'ada@example.com'}`,
			),
		).toEqual({
			sql: {
				strings: [
					'lower(',
					') = ',
					'',
				],
				values: [
					'email',
					'ada@example.com',
				],
			},
		})
	})

	it('reads never and addMinutes', () => {
		expect(
			readWhere((fields, { addMinutes, lt, never, or }) =>
				or(never(), lt(addMinutes(fields.due_at as never, 30), fields.paid_at)),
			),
		).toEqual({
			or: [
				{
					never: true,
				},
				{
					lt: [
						{
							addMinutes: [
								'due_at',
								30,
							],
						},
						'paid_at',
					],
				},
			],
		})
	})

	it('reads related as the relation and its condition, inner fields by their path', () => {
		expect(
			readWhere((fields, { related }) =>
				related.seller?.some((_seller, { related }) =>
					related.payouts?.none((after, { gt }) =>
						gt(after.created_at as never, fields.created_at),
					),
				),
			),
		).toEqual({
			some: [
				'seller',
				{
					none: [
						'seller.payouts',
						{
							gt: [
								'seller.payouts.created_at',
								'created_at',
							],
						},
					],
				},
			],
		})
	})

	it('reads a related without a condition, and its withDeleted', () => {
		expect(
			readWhere((_fields, { and, related }) =>
				and(
					related.organization?.some(),
					related.lines?.none(undefined, {
						withDeleted: true,
					}),
				),
			),
		).toEqual({
			and: [
				{
					some: [
						'organization',
					],
				},
				{
					none: [
						'lines',
						undefined,
						{
							withDeleted: true,
						},
					],
				},
			],
		})
	})

	it.each([
		[
			'empty',
			[],
			true,
		],
		[
			'fromList',
			[
				[
					'a',
				],
			],
			[
				'a',
			],
		],
		[
			'identifier',
			[
				'user',
			],
			'user',
		],
		[
			'join',
			[
				[
					'a',
					'b',
				],
				', ',
			],
			[
				[
					'a',
					'b',
				],
				', ',
			],
		],
		[
			'param',
			[
				42,
			],
			42,
		],
		[
			'placeholder',
			[
				'limit',
			],
			'limit',
		],
		[
			'raw',
			[
				'now()',
			],
			'now()',
		],
	] as const)('reads sql.%s as its argument', (helper, operands, recorded) => {
		const call = recordedOperators.where.sql[helper] as (
			...operands: unknown[]
		) => unknown

		expect(call(...operands)).toEqual({
			sql: {
				[helper]: recorded,
			},
		})
	})

	it.each([
		'asc',
		'desc',
	] as const)('reads orderBy %s as the field', (operator) => {
		expect(
			readQuery({
				orderBy: (
					fields: Fields,
					operators: typeof recordedOperators.orderBy,
				) => [
					operators[operator](fields.created_at),
				],
				where: undefined,
			}).orderBy,
		).toEqual([
			{
				[operator]: 'created_at',
			},
		])
	})

	it('reads sql inside an orderBy too', () => {
		expect(
			readQuery({
				orderBy: (
					fields: Fields,
					operators: typeof recordedOperators.orderBy,
				) => operators.sql`${fields.name} nulls last`,
			}).orderBy,
		).toEqual({
			sql: {
				strings: [
					'',
					' nulls last',
				],
				values: [
					'name',
				],
			},
		})
	})

	it('hands back a where or an orderBy given as a value, not a callback', () => {
		const condition = {
			already: 'built',
		}

		expect(
			readQuery({
				orderBy: [
					'created_at',
				],
				where: condition,
			}),
		).toEqual({
			orderBy: [
				'created_at',
			],
			where: condition,
			withDeleted: false,
		})
	})

	it('reads withDeleted, false when the query leaves it out', () => {
		expect(
			readQuery({
				where: () => undefined,
				withDeleted: true,
			}).withDeleted,
		).toBe(true)
		expect(readQuery({}).withDeleted).toBe(false)
	})

	it('reads a call that passed no query as an empty one', () => {
		expect(readQuery(undefined)).toEqual({
			orderBy: undefined,
			where: undefined,
			withDeleted: false,
		})
	})
})
