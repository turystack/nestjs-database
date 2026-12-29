import { BadRequestError } from '@turystack/exceptions'
import {
	generateId,
	idTimestamp,
	isId,
	type PrefixedId,
} from '@turystack/fields/id'
import { CursorPaginationSchema, maxCursorLength } from '@turystack/query-dsl'
import { type SQL, sql } from 'drizzle-orm'
import {
	boolean,
	PgDialect,
	pgEnum,
	pgTable,
	text,
	timestamp,
	unique,
	uuid,
} from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'
import { transactionStorage } from '@/transaction.context.js'

import { id, idRef } from '@/drizzle/id.column.drizzle.js'
import { encodeCursor } from '@/repository/find-page.js'
import {
	RecordNotCreatedError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'
import { TableRepository } from '@/repository/table-repository.js'
import type { WhereOperators } from '@/repository/table-repository.types.js'

/** A fixed id of `prefix`, its body `n` zero padded — stable across calls. */
function fixedId<P extends string>(prefix: P, n: number | string) {
	return `${prefix}_${String(n).padStart(24, '0')}` as PrefixedId<P>
}

const userId = (n: number | string) => fixedId('usr', n)
const orderId = (n: number | string) => fixedId('ord', n)

const user = pgTable('user', {
	id: id('usr'),
	name: text('name').notNull(),
})

type Row = Record<string, unknown>

type SelectChainMock = Promise<Row[]> & {
	for: (strength: string) => Promise<Row[]>
	groupBy: (...columns: unknown[]) => Promise<Row[]>
	limit: (n: number) => SelectChainMock
	orderBy: (...columns: unknown[]) => SelectChainMock
	where: (condition: unknown) => SelectChainMock
}

function createDatabase(options?: {
	firstRow?: Row | null
	returningRows?: Row[]
	selectRows?: Row[]
}) {
	const returningRows = options?.returningRows ?? [
		{
			id: userId(1),
			name: 'Ana',
		},
	]
	const selectRows = options?.selectRows ?? [
		{
			count: 2,
		},
	]

	const findFirst = vi.fn(
		async (_config?: unknown) => options?.firstRow ?? undefined,
	)
	const findMany = vi.fn(async (_config?: unknown) => returningRows)

	/** The rows of the last `values()` call, as one list. */
	const sent = (): Row[] => {
		const data = values.mock.calls.at(-1)?.[0]
		const isList = Array.isArray(data)

		if (isList) {
			return data as Row[]
		}

		return [
			data,
		] as Row[]
	}
	/** A statement as Drizzle builds it: awaited it runs, `toSQL()` binds every value sent. */
	const query = (rows: Row[]) =>
		Object.assign(Promise.resolve(rows), {
			toSQL: () => ({
				params: sent().flatMap((row) => Object.values(row ?? {})),
				sql: '',
			}),
		})
	const insertReturning = vi.fn((_fields?: unknown) => query(returningRows))
	const insertChain: Record<string, unknown> = {
		returning: insertReturning,
	}
	const onConflictDoUpdate = vi.fn((_options: unknown) => insertChain)
	insertChain.onConflictDoUpdate = onConflictDoUpdate
	const values = vi.fn((_data: unknown) => insertChain)
	const insert = vi.fn((_table: unknown) => ({
		values,
	}))

	const mutationReturning = vi.fn(async (_fields?: unknown) => returningRows)
	const mutationWhere = vi.fn((_condition: unknown) => ({
		returning: mutationReturning,
	}))
	const set = vi.fn((_data: unknown) => ({
		where: mutationWhere,
	}))
	const update = vi.fn((_table: unknown) => ({
		set,
	}))
	const deleteStatement = vi.fn((_table: unknown) => ({
		where: mutationWhere,
	}))

	const selectChain = Promise.resolve(selectRows) as SelectChainMock
	selectChain.where = vi.fn((_condition: unknown) => selectChain)
	selectChain.limit = vi.fn((_limit: number) => selectChain)
	selectChain.groupBy = vi.fn(async (..._columns: unknown[]) => selectRows)
	selectChain.orderBy = vi.fn((..._columns: unknown[]) => selectChain)
	selectChain.for = vi.fn(async (_strength: string) => selectRows)
	Object.assign(selectChain, {
		crossJoin: vi.fn(() => selectChain),
		fullJoin: vi.fn(() => selectChain),
		innerJoin: vi.fn(() => selectChain),
		leftJoin: vi.fn(() => selectChain),
		rightJoin: vi.fn(() => selectChain),
	})
	const from = vi.fn((_table: unknown) => selectChain)
	const select = vi.fn((_fields: unknown) => ({
		from,
	}))

	const execute = vi.fn(async (_query: unknown) => ({
		rows: returningRows,
	}))

	const database: Record<string, unknown> = {
		delete: deleteStatement,
		execute,
		insert,
		query: {
			user: {
				findFirst,
				findMany,
			},
		},
		select,
		update,
	}
	// A savepoint on a handle, a transaction on the client: either way the
	// work runs on what it is handed.
	const transaction = vi.fn(
		async (work: (transaction: unknown) => Promise<unknown>) => work(database),
	)
	database.transaction = transaction

	return {
		database: database as typeof database & {
			query: Record<string, unknown>
		},
		deleteStatement,
		execute,
		findFirst,
		findMany,
		insert,
		insertReturning,
		mutationReturning,
		mutationWhere,
		onConflictDoUpdate,
		query,
		select,
		selectChain,
		sent,
		set,
		transaction,
		update,
		values,
	}
}

function createRepository(mock: ReturnType<typeof createDatabase>) {
	return new TableRepository(() => mock.database, 'user', user)
}

describe('TableRepository', () => {
	describe('constructor', () => {
		it('should throw when the table has no primary key', () => {
			const noPk = pgTable('no_pk', {
				name: text('name'),
			})

			expect(() => new TableRepository(() => ({}), 'no_pk', noPk)).toThrow(
				'table "no_pk" has no primary key',
			)
		})
	})

	describe('queries', () => {
		it('should delegate findMany to the drizzle query API', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const config = {
				limit: 10,
			}
			const result = await repository.findMany(config)

			expect(mock.findMany).toHaveBeenCalledWith(config)
			expect(result).toHaveLength(1)
		})

		it('should delegate findFirst to the drizzle query API', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
				},
			})
			const repository = createRepository(mock)

			const result = await repository.findFirst()

			expect(mock.findFirst).toHaveBeenCalledWith(undefined)
			expect(result).toEqual({
				id: userId(1),
			})
		})

		it('should resolve findById through findFirst with a pk condition', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
				},
			})
			const repository = createRepository(mock)

			const result = await repository.findById(userId(1), {
				columns: {
					id: true,
				},
			})

			expect(result).toEqual({
				id: userId(1),
			})
			const config = mock.findFirst.mock.calls[0][0] as Row
			expect(config.where).toBeDefined()
			expect(config.columns).toEqual({
				id: true,
			})
		})

		it('should count rows without a where condition', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						count: 5,
					},
				],
			})
			const repository = createRepository(mock)

			const result = await repository.count()

			expect(result).toBe(5)
			expect(mock.selectChain.where).not.toHaveBeenCalled()
		})

		it('should count rows with a where callback', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						count: 3,
					},
				],
			})
			const repository = createRepository(mock)

			const result = await repository.count({
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.name as never, 'Ana'),
			})

			expect(result).toBe(3)
			expect(mock.selectChain.where).toHaveBeenCalledTimes(1)
		})

		it('should return true from exists when a row matches', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						_: 1,
					},
				],
			})
			const repository = createRepository(mock)

			const result = await repository.exists({
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.name as never, 'Ana'),
			})

			expect(result).toBe(true)
			expect(mock.selectChain.limit).toHaveBeenCalledWith(1)
		})

		it('should return false from exists when no row matches', async () => {
			const mock = createDatabase({
				selectRows: [],
			})
			const repository = createRepository(mock)

			const result = await repository.exists({
				where: sql`1 = 1`,
			})

			expect(result).toBe(false)
		})

		it('should throw when exists is called without a resolvable condition', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await expect(
				repository.exists({
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for exists')
		})
	})

	describe('row lock', () => {
		const order = pgTable('order', {
			deleted_at: timestamp('deleted_at'),
			id: id('ord'),
			status: text('status').notNull(),
		})
		const lockDialect = new PgDialect()

		function createLockRepository(mock: ReturnType<typeof createDatabase>) {
			mock.database.query = {
				order: mock.database.query.user,
			} as never

			return new TableRepository(() => mock.database, 'order', order, {
				softDelete: 'deleted_at',
			})
		}

		/** What the lock statement bound: its `where`, as Postgres receives it. */
		function lockedWhere(mock: ReturnType<typeof createDatabase>) {
			const [condition] = vi.mocked(mock.selectChain.where).mock.calls[0] ?? []

			return lockDialect.sqlToQuery(condition as SQL)
		}

		it('locks the live rows the where matches, in key order, before the read', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)
			const steps = vi.fn()

			vi.mocked(mock.selectChain.for).mockImplementation(async () => {
				steps('lock')

				return []
			})
			mock.findMany.mockImplementation(async () => {
				steps('read')

				return []
			})

			await transactionStorage.run(mock.database as never, () =>
				repository.findMany({
					lock: 'update',
					where: (fields: Row, { eq }: WhereOperators) =>
						eq(fields.status as never, 'open'),
				}),
			)

			expect(steps.mock.calls.flat()).toEqual([
				'lock',
				'read',
			])
			expect(mock.selectChain.orderBy).toHaveBeenCalledWith(order.id)
			expect(mock.selectChain.for).toHaveBeenCalledWith('update')
			expect(lockedWhere(mock)).toMatchObject({
				params: [
					'open',
				],
				sql: '("order"."status" = $1 and "order"."deleted_at" is null)',
			})
			expect(mock.findMany.mock.calls[0]?.[0]).not.toHaveProperty('lock')
		})

		it('locks removed rows too when the read asks for them', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)

			await transactionStorage.run(mock.database as never, () =>
				repository.findFirst({
					lock: 'update',
					where: (fields: Row, { eq }: WhereOperators) =>
						eq(fields.id as never, orderId(1)),
					withDeleted: true,
				}),
			)

			expect(lockedWhere(mock)).toMatchObject({
				params: [
					orderId(1),
				],
				sql: '"order"."id" = $1',
			})
			expect(mock.findFirst.mock.calls[0]?.[0]).not.toHaveProperty('lock')
		})

		it('locks the row findByIdOrThrow reads, and throws the caller error when it is gone', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)
			const notFound = new Error('order gone')

			await expect(
				transactionStorage.run(mock.database as never, () =>
					repository.findByIdOrThrow(orderId(1), () => notFound, {
						lock: 'update',
					}),
				),
			).rejects.toBe(notFound)

			expect(mock.selectChain.for).toHaveBeenCalledWith('update')
			expect(lockedWhere(mock)).toMatchObject({
				params: [
					orderId(1),
				],
				sql: '("order"."id" = $1 and "order"."deleted_at" is null)',
			})
			expect(mock.findFirst.mock.calls[0]?.[0]).not.toHaveProperty('lock')
		})

		it('refuses a lock outside a transaction, before any statement', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)

			await expect(
				repository.findFirst({
					lock: 'update',
				}),
			).rejects.toThrow(
				'findFirst on "order" asked for lock: \'update\' outside a transaction',
			)
			expect(mock.select).not.toHaveBeenCalled()
			expect(mock.findFirst).not.toHaveBeenCalled()
		})

		it('refuses a strength it does not take', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)

			await expect(
				transactionStorage.run(mock.database as never, () =>
					repository.findMany({
						lock: 'share',
					}),
				),
			).rejects.toThrow("findMany takes lock: 'update' and no other strength")
			expect(mock.select).not.toHaveBeenCalled()
		})

		it('takes no lock and sends no extra statement when none is asked', async () => {
			const mock = createDatabase()
			const repository = createLockRepository(mock)

			await repository.findMany({})

			expect(mock.select).not.toHaveBeenCalled()
		})
	})

	describe('insert', () => {
		it('should auto-generate the primary key when missing', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.insert({
				name: 'Ana',
			})

			const inserted = mock.values.mock.calls[0][0] as Row
			expect(inserted.name).toBe('Ana')
			expect(isId(inserted.id, 'usr')).toBe(true)
		})

		it('should keep a caller-provided primary key of the table prefix', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)
			const provided = generateId('usr')

			await repository.insert({
				id: provided,
				name: 'Ana',
			})

			const inserted = mock.values.mock.calls[0][0] as Row
			expect(inserted.id).toBe(provided)
		})

		it('should not auto-generate when the pk column has a default', async () => {
			const withDefault = pgTable('with_default', {
				id: uuid('id').defaultRandom().primaryKey(),
				name: text('name'),
			})
			const mock = createDatabase()
			const repository = new TableRepository(
				() => mock.database,
				'with_default',
				withDefault,
			)

			await repository.insert({
				name: 'Ana',
			})

			const inserted = mock.values.mock.calls[0][0] as Row
			expect(inserted.id).toBeUndefined()
		})

		it('should map returning columns to drizzle column refs', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.insert(
				{
					name: 'Ana',
				},
				{
					returning: {
						id: true,
						name: false,
					},
				},
			)

			const returningArg = mock.insertReturning.mock.calls[0][0] as Row
			expect(Object.keys(returningArg)).toEqual([
				'id',
			])
		})

		it('should return the first inserted row', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.insert({
				name: 'Ana',
			})

			expect(result).toEqual({
				id: userId(1),
				name: 'Ana',
			})
		})

		it('should throw when the insert returns no rows', async () => {
			const mock = createDatabase({
				returningRows: [],
			})
			const repository = createRepository(mock)

			await expect(
				repository.insert({
					name: 'Ana',
				}),
			).rejects.toThrow(RecordNotCreatedError)
		})

		it('should refetch with relations when the with option is set', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					posts: [],
				},
			})
			const repository = createRepository(mock)

			const result = await repository.insert(
				{
					name: 'Ana',
				},
				{
					with: {
						posts: true,
					},
				},
			)

			expect(result).toEqual({
				id: userId(1),
				posts: [],
			})
			const config = mock.findFirst.mock.calls[0][0] as Row
			expect(config.with).toEqual({
				posts: true,
			})
		})

		it('should throw when the refetch after insert finds nothing', async () => {
			const mock = createDatabase({
				firstRow: null,
			})
			const repository = createRepository(mock)

			await expect(
				repository.insert(
					{
						name: 'Ana',
					},
					{
						with: {
							posts: true,
						},
					},
				),
			).rejects.toThrow(RecordNotCreatedError)
		})

		it('should insert many rows with generated pks', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.insertMany([
				{
					name: 'Ana',
				},
				{
					name: 'Bia',
				},
			])

			const inserted = mock.values.mock.calls[0][0] as Row[]
			expect(inserted).toHaveLength(2)
			expect(isId(inserted[0].id, 'usr')).toBe(true)
			expect(isId(inserted[1].id, 'usr')).toBe(true)
		})

		it('should map returning columns for insertMany', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.insertMany(
				[
					{
						name: 'Ana',
					},
				],
				{
					returning: {
						name: true,
					},
				},
			)

			const returningArg = mock.insertReturning.mock.calls[0][0] as Row
			expect(Object.keys(returningArg)).toEqual([
				'name',
			])
		})
	})

	describe('undefined keys', () => {
		it('skips a key whose value is undefined on insert, so the column takes its default', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.insert({
				id: userId(1),
				name: 'Ana',
				nickname: undefined,
			} as never)

			const inserted = mock.values.mock.calls[0][0] as Row

			expect(Object.keys(inserted).sort()).toEqual([
				'id',
				'name',
			])
		})

		it('skips a key whose value is undefined on update and keeps null as a value', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.updateById(userId(1), {
				name: undefined,
				nickname: null,
			} as never)

			const setArgument = mock.set.mock.calls[0]?.[0] as Row

			expect(Object.keys(setArgument)).toEqual([
				'nickname',
			])
			expect(setArgument.nickname).toBeNull()
		})

		it('answers the row as it is when every key of an update is undefined, writing nothing', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						id: userId(1),
						name: 'Ana',
					},
				],
			})
			const repository = createRepository(mock)

			const result = await repository.updateById(userId(1), {
				name: undefined,
			})

			expect(mock.update).not.toHaveBeenCalled()
			expect(mock.select).toHaveBeenCalledTimes(1)
			expect(result).toEqual({
				id: userId(1),
				name: 'Ana',
			})
		})

		it('reads only the returning columns when an update of nothing asks for them', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						id: userId(1),
					},
				],
			})
			const repository = createRepository(mock)

			await repository.updateMany({
				data: {
					name: undefined,
				},
				returning: {
					id: true,
				},
				where: sql`1 = 1`,
			})

			expect(Object.keys(mock.select.mock.calls[0]?.[0] as Row)).toEqual([
				'id',
			])
		})
	})

	describe('updateMany', () => {
		it('should update rows matching a where callback', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.updateMany({
				data: {
					name: 'Bia',
				},
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.id as never, userId(1)),
			})

			expect(mock.set).toHaveBeenCalledWith({
				name: 'Bia',
			})
			expect(mock.mutationWhere).toHaveBeenCalledTimes(1)
			expect(result).toHaveLength(1)
		})

		it('should throw when update has no resolvable condition', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await expect(
				repository.updateMany({
					data: {
						name: 'Bia',
					},
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for update')
		})

		it('should map returning columns for update', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.updateMany({
				data: {
					name: 'Bia',
				},
				returning: {
					id: true,
				},
				where: sql`1 = 1`,
			})

			const returningArg = mock.mutationReturning.mock.calls[0][0] as Row
			expect(Object.keys(returningArg)).toEqual([
				'id',
			])
		})

		it('should update by id and return the first row', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.updateById(userId(1), {
				name: 'Bia',
			})

			expect(result).toEqual({
				id: userId(1),
				name: 'Ana',
			})
		})

		it('should throw when updateById matches no rows', async () => {
			const mock = createDatabase({
				returningRows: [],
			})
			const repository = createRepository(mock)

			await expect(
				repository.updateById('missing', {
					name: 'Bia',
				}),
			).rejects.toThrow(RecordNotFoundError)
		})

		it('should refetch with relations when updateById has the with option', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					posts: [],
				},
			})
			const repository = createRepository(mock)

			const result = await repository.updateById(
				userId(1),
				{
					name: 'Bia',
				},
				{
					with: {
						posts: true,
					},
				},
			)

			expect(result).toEqual({
				id: userId(1),
				posts: [],
			})
		})

		it('should throw when the refetch after updateById finds nothing', async () => {
			const mock = createDatabase({
				firstRow: null,
			})
			const repository = createRepository(mock)

			await expect(
				repository.updateById(
					userId(1),
					{
						name: 'Bia',
					},
					{
						with: {
							posts: true,
						},
					},
				),
			).rejects.toThrow(RecordNotFoundError)
		})
	})

	describe('deleteMany', () => {
		it('should delete rows matching the condition', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.deleteMany({
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.id as never, userId(1)),
			})

			expect(mock.deleteStatement).toHaveBeenCalledTimes(1)
			expect(result).toHaveLength(1)
		})

		it('should throw when delete has no resolvable condition', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await expect(
				repository.deleteMany({
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for delete')
		})

		it('should map returning columns for delete', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.deleteMany({
				returning: {
					name: true,
				},
				where: sql`1 = 1`,
			})

			const returningArg = mock.mutationReturning.mock.calls[0][0] as Row
			expect(Object.keys(returningArg)).toEqual([
				'name',
			])
		})

		it('should delete by id and return the first row', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.deleteById(userId(1))

			expect(result).toEqual({
				id: userId(1),
				name: 'Ana',
			})
		})

		it('should throw when deleteById matches no rows', async () => {
			const mock = createDatabase({
				returningRows: [],
			})
			const repository = createRepository(mock)

			await expect(repository.deleteById('missing')).rejects.toThrow(
				RecordNotFoundError,
			)
		})
	})

	describe('upsert', () => {
		it('should insert with conflict handling on the target columns', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			const result = await repository.upsert({
				data: {
					name: 'Ana',
				},
				set: {
					name: 'Bia',
				},
				target: [
					'id',
				],
			})

			expect(result).toEqual({
				id: userId(1),
				name: 'Ana',
			})
			const conflictArg = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(conflictArg.set).toEqual({
				name: 'Bia',
			})
			expect(conflictArg.target).toHaveLength(1)
			expect(conflictArg.setWhere).toBeUndefined()
		})

		it('should pass a resolved where condition to the conflict clause', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.upsert({
				data: {
					name: 'Ana',
				},
				set: {
					name: 'Bia',
				},
				target: [
					'id',
				],
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.name as never, 'Ana'),
			})

			const conflictArg = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(conflictArg.setWhere).toBeDefined()
		})

		it('should map returning columns for upsert', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.upsert({
				data: {
					name: 'Ana',
				},
				returning: {
					id: true,
				},
				set: {
					name: 'Bia',
				},
				target: [
					'id',
				],
			})

			const returningArg = mock.insertReturning.mock.calls[0][0] as Row
			expect(Object.keys(returningArg)).toEqual([
				'id',
			])
		})

		it('should throw when the upsert returns no rows', async () => {
			const mock = createDatabase({
				returningRows: [],
			})
			const repository = createRepository(mock)

			await expect(
				repository.upsert({
					data: {
						name: 'Ana',
					},
					set: {
						name: 'Bia',
					},
					target: [
						'id',
					],
				}),
			).rejects.toThrow(RecordNotCreatedError)
		})

		it('should refetch with relations when the with option is set', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					posts: [],
				},
			})
			const repository = createRepository(mock)

			const result = await repository.upsert({
				data: {
					name: 'Ana',
				},
				set: {
					name: 'Bia',
				},
				target: [
					'id',
				],
				with: {
					posts: true,
				},
			})

			expect(result).toEqual({
				id: userId(1),
				posts: [],
			})
		})

		it('should throw when the refetch after upsert finds nothing', async () => {
			const mock = createDatabase({
				firstRow: null,
			})
			const repository = createRepository(mock)

			await expect(
				repository.upsert({
					data: {
						name: 'Ana',
					},
					set: {
						name: 'Bia',
					},
					target: [
						'id',
					],
					with: {
						posts: true,
					},
				}),
			).rejects.toThrow(RecordNotCreatedError)
		})
	})

	describe('upsertMany', () => {
		const rows = (n: number) =>
			Array.from(
				{
					length: n,
				},
				(_, index) => ({
					id: userId(index),
					name: `user ${index}`,
				}),
			)

		/** A database that hands back every row it was sent, as Postgres does. */
		const echoing = () => {
			const mock = createDatabase()

			mock.insertReturning.mockImplementation(() => mock.query(mock.sent()))

			return mock
		}

		it('sends every row in one statement and sets each row its own values', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						id: userId(0),
						name: 'user 0',
					},
					{
						id: userId(1),
						name: 'user 1',
					},
				],
			})

			const result = await createRepository(mock).upsertMany({
				data: rows(2),
				target: [
					'id',
				],
			})

			expect(mock.insert).toHaveBeenCalledTimes(1)
			expect(mock.values).toHaveBeenCalledWith(rows(2))
			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			// From `excluded`, never the first row's values bound for all of them.
			expect(Object.keys(conflict.set as Row)).toEqual([
				'name',
			])
			expect(render((conflict.set as Row).name)).toBe('excluded."name"')
			expect(conflict.target).toHaveLength(1)
			expect(conflict.setWhere).toBeUndefined()
			// Nothing can be skipped without a `DO UPDATE … WHERE`.
			expect(mock.transaction).not.toHaveBeenCalled()
			expect(result).toHaveLength(2)
		})

		it('sends nothing for an empty batch', async () => {
			const mock = echoing()

			await expect(
				createRepository(mock).upsertMany({
					data: [],
					target: [
						'id',
					],
				}),
			).resolves.toEqual([])
			expect(mock.insert).not.toHaveBeenCalled()
		})

		it('refuses an empty target', async () => {
			await expect(
				createRepository(createDatabase()).upsertMany({
					data: rows(1),
					target: [],
				}),
			).rejects.toThrow('upsertMany needs at least one target column')
		})

		it('refuses two rows with the same target before any query, naming positions and not values', async () => {
			const mock = echoing()
			const repeated = createRepository(mock).upsertMany({
				data: [
					{
						id: userId(1),
						name: 'Ana',
					},
					{
						id: userId(2),
						name: 'Bia',
					},
					{
						id: userId(3),
						name: 'Ana',
					},
				],
				target: [
					'name',
				],
			})

			await expect(repeated).rejects.toThrow(
				'upsertMany got rows 0 and 2 with the same (name) on "user"',
			)
			await expect(repeated).rejects.not.toThrow('Ana')
			expect(mock.insert).not.toHaveBeenCalled()
		})

		it('lets rows with a null target through, which a unique index keeps apart', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: [
					{
						id: userId(1),
						name: null,
					},
					{
						id: userId(2),
						name: null,
					},
				] as never,
				set: {
					name: 'x',
				},
				target: [
					'name',
				],
			})

			expect(mock.insert).toHaveBeenCalledTimes(1)
		})

		it('refuses a row that leaves a target column to its default, which may repeat', async () => {
			const mock = echoing()

			await expect(
				createRepository(mock).upsertMany({
					data: [
						{
							id: userId(1),
						},
					] as never,
					set: {
						name: 'x',
					},
					target: [
						'name',
					],
				}),
			).rejects.toThrow(
				'upsertMany row 0 leaves the target column "name" out on "user"',
			)
			expect(mock.insert).not.toHaveBeenCalled()
		})

		it('lets the primary key be left out of a target, each row getting a new one', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: [
					{
						name: 'Ana',
					},
					{
						name: 'Bia',
					},
				] as never,
				target: [
					'id',
				],
			})

			const [first, second] = mock.values.mock.calls[0][0] as Row[]
			expect(isId(first?.id, 'usr')).toBe(true)
			expect(first?.id).not.toBe(second?.id)
		})

		it('treats nulls as one value when the target is declared NULLS NOT DISTINCT', async () => {
			const byColumn = pgTable('user', {
				email: text('email').unique('user_email_key', {
					nulls: 'not distinct',
				}),
				id: id('usr'),
			})
			const byConstraint = pgTable(
				'user',
				{
					email: text('email'),
					id: id('usr'),
					org: text('org'),
				},
				(table) => [
					unique('user_org_email_key')
						.on(table.org, table.email)
						.nullsNotDistinct(),
				],
			)
			const nulls = [
				{
					email: null,
					id: generateId('usr'),
					org: 'o',
				},
				{
					email: null,
					id: generateId('usr'),
					org: 'o',
				},
			] as never

			for (const [table, target] of [
				[
					byColumn,
					[
						'email',
					],
				],
				[
					byConstraint,
					[
						'email',
						'org',
					],
				],
			] as const) {
				const mock = echoing()

				await expect(
					new TableRepository(() => mock.database, 'user', table).upsertMany({
						data: nulls,
						set: {
							email: 'x',
						},
						target: target as never,
					}),
				).rejects.toThrow('got rows 0 and 1 with the same')
			}
		})

		it('tells a number from the same digits as text', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: [
					{
						name: 1,
					},
					{
						name: '1',
					},
				] as never,
				target: [
					'name',
				],
			})

			expect(mock.insert).toHaveBeenCalledTimes(1)
		})

		it('counts the parameters on the built statement and refuses past the ceiling, before it runs', async () => {
			const mock = echoing()
			const ran = vi.fn()

			// What the statement would bind, set and where included: one over.
			mock.insertReturning.mockImplementation(
				() =>
					({
						// biome-ignore lint/suspicious/noThenProperty: awaiting a Drizzle statement is what runs it, and this one records whether that happened
						then: (resolve: (rows: Row[]) => void) => {
							ran()
							resolve([])
						},
						toSQL: () => ({
							params: new Array(65_536).fill(0),
							sql: '',
						}),
					}) as never,
			)

			await expect(
				createRepository(mock).upsertMany({
					data: rows(2),
					target: [
						'id',
					],
				}),
			).rejects.toThrow(
				'upsertMany on "user" would bind 65536 parameters for 2 rows, past the 65535 one statement may carry',
			)
			expect(ran).not.toHaveBeenCalled()
		})

		it('takes rows up to exactly the ceiling', async () => {
			const mock = echoing()

			// Two columns bound per row: 32 767 rows is 65 534 parameters.
			await expect(
				createRepository(mock).upsertMany({
					data: rows(32_767),
					target: [
						'id',
					],
				}),
			).resolves.toHaveLength(32_767)
		})

		it('takes an explicit set as given, the same for every row', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: rows(2),
				set: {
					name: 'renamed',
				},
				target: [
					'id',
				],
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(conflict.set).toEqual({
				name: 'renamed',
			})
		})

		it('refuses rows of different columns without a set, and takes them with one', async () => {
			const mixed = [
				{
					id: userId(1),
					name: 'Ana',
				},
				{
					id: userId(2),
				},
			] as never
			const mock = echoing()

			await expect(
				createRepository(mock).upsertMany({
					data: mixed,
					target: [
						'id',
					],
				}),
			).rejects.toThrow(
				'needs every row to carry the same columns on "user", and row 1 differs from row 0',
			)
			expect(mock.insert).not.toHaveBeenCalled()

			await createRepository(mock).upsertMany({
				data: mixed,
				set: {
					name: 'x',
				},
				target: [
					'id',
				],
			})
			expect(mock.insert).toHaveBeenCalledTimes(1)
		})

		it('sets the target onto itself when nothing else is left to set', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: rows(2),
				target: [
					'id',
					'name',
				],
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(Object.keys(conflict.set as Row)).toEqual([
				'id',
			])
			expect(render((conflict.set as Row).id)).toBe('excluded."id"')
		})

		it('generates the key of a row without one', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: [
					{
						name: 'Ana',
					},
				] as never,
				target: [
					'name',
				],
			})

			const [sent] = mock.values.mock.calls[0][0] as Row[]
			expect(isId(sent?.id, 'usr')).toBe(true)
		})

		it('maps returning columns and keeps the partial rows', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						id: userId(0),
					},
				],
			})

			const result = await createRepository(mock).upsertMany({
				data: rows(1),
				returning: {
					id: true,
				},
				target: [
					'id',
				],
			})

			expect(Object.keys(mock.insertReturning.mock.calls[0][0] as Row)).toEqual(
				[
					'id',
				],
			)
			expect(result).toEqual([
				{
					id: userId(0),
				},
			])
		})

		it('passes targetWhere for a partial unique index', async () => {
			const mock = echoing()

			await createRepository(mock).upsertMany({
				data: rows(1),
				target: [
					'name',
				],
				targetWhere: sql`1 = 1`,
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(render(conflict.targetWhere)).toBe('1 = 1')
		})

		it('runs a narrowed update in a transaction and fails it whole when a row was left alone', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						id: userId(0),
						name: 'user 0',
					},
				],
			})
			const write = createRepository(mock).upsertMany({
				data: rows(2),
				target: [
					'id',
				],
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.name as never, 'user 0'),
			})

			await expect(write).rejects.toThrow(RecordNotCreatedError)
			await expect(write).rejects.toThrow(
				'upsertMany wrote 1 of 2 rows in "user"',
			)
			// The throw happens inside the transaction, so it rolls the statement back.
			expect(mock.transaction).toHaveBeenCalledTimes(1)
			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(render(conflict.setWhere)).toBe('"user"."name" = $1')
		})

		it('stamps created_by on every row and updated_by on the set', async () => {
			registerAuditActor(() => 'user-9')

			try {
				const audited = pgTable('user', {
					created_by: text('created_by'),
					id: id('usr'),
					name: text('name').notNull(),
					updated_by: text('updated_by'),
				})
				const mock = echoing()

				await new TableRepository(
					() => mock.database,
					'user',
					audited,
				).upsertMany({
					data: rows(2),
					target: [
						'id',
					],
				})

				expect(mock.values).toHaveBeenCalledWith(
					rows(2).map((row) => ({
						...row,
						created_by: 'user-9',
					})),
				)
				const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
				// The creator stays the first writer's; the updater is stamped.
				expect(Object.keys(conflict.set as Row).sort()).toEqual([
					'name',
					'updated_by',
				])
				expect((conflict.set as Row).updated_by).toBe('user-9')
			} finally {
				registerAuditActor(undefined)
			}
		})
	})

	describe('reads by key', () => {
		it('should return the row from findByIdOrThrow when it exists', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
				},
			})
			const error = vi.fn(() => new Error('user gone'))

			await expect(
				createRepository(mock).findByIdOrThrow(userId(1), error),
			).resolves.toEqual({
				id: userId(1),
			})
			// The factory form costs nothing when the row is there.
			expect(error).not.toHaveBeenCalled()
		})

		it('should throw the caller error from findByIdOrThrow when nothing matches', async () => {
			const mock = createDatabase()
			const error = new Error('user gone')

			await expect(
				createRepository(mock).findByIdOrThrow('missing', error),
			).rejects.toBe(error)
		})

		it('should build the error from a factory only when nothing matches', async () => {
			const mock = createDatabase()

			await expect(
				createRepository(mock).findFirstOrThrow(
					{},
					() => new Error('built on demand'),
				),
			).rejects.toThrow('built on demand')
		})

		it('should read many ids in one query', async () => {
			const mock = createDatabase()

			const result = await createRepository(mock).findManyByIds([
				userId(1),
				userId(2),
			])

			expect(result).toHaveLength(1)
			expect(mock.findMany).toHaveBeenCalledTimes(1)
			expect(render((mock.findMany.mock.calls[0][0] as Row).where)).toContain(
				'in ($1, $2)',
			)
		})

		it('should answer an empty id list without a round trip', async () => {
			const mock = createDatabase()

			await expect(createRepository(mock).findManyByIds([])).resolves.toEqual(
				[],
			)
			expect(mock.findMany).not.toHaveBeenCalled()
		})

		it('should hand Drizzle a plain table config untouched', async () => {
			const mock = createDatabase()
			const config = {
				limit: 5,
			}

			await createRepository(mock).findMany(config)

			expect(mock.findMany).toHaveBeenCalledWith(config)
		})
	})

	describe('entity', () => {
		class UserEntity {
			readonly displayName: string

			constructor(row: Row) {
				this.displayName = `user ${row.name as string}`
			}
		}

		function createEntityRepository(mock: ReturnType<typeof createDatabase>) {
			return new TableRepository(() => mock.database, 'user', user, {
				entity: UserEntity,
			})
		}

		it('should hydrate every whole-row read', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					name: 'Ana',
				},
			})
			const repository = createEntityRepository(mock)

			const found = await repository.findById(userId(1))
			const many = await repository.findMany()

			expect(found).toBeInstanceOf(UserEntity)
			expect(found).toEqual({
				displayName: 'user Ana',
			})
			expect(many[0]).toBeInstanceOf(UserEntity)
		})

		it('should carry the relations a read asked for on the entity', async () => {
			const posts = [
				{
					id: 'p1',
					title: 'First',
				},
			]
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					name: 'Ana',
					posts,
				},
				returningRows: [
					{
						id: userId(1),
						name: 'Ana',
						posts,
					},
				],
			})
			const repository = createEntityRepository(mock)
			const withPosts = {
				with: {
					posts: true,
				},
			}

			const found = await repository.findById(userId(1), withPosts)
			const many = await repository.findMany(withPosts)

			expect(found).toBeInstanceOf(UserEntity)
			expect(found).toEqual({
				displayName: 'user Ana',
				posts,
			})
			expect(many[0]).toBeInstanceOf(UserEntity)
			expect(many[0]).toHaveProperty('posts', posts)
		})

		it('should carry the relations on every entity of a page', async () => {
			const posts = [
				{
					id: 'p1',
				},
			]
			const mock = createDatabase({
				returningRows: [
					{
						id: userId(1),
						name: 'Ana',
						posts,
					},
				],
				selectRows: [
					{
						count: 1,
					},
				],
			})

			const result = await createEntityRepository(mock).findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				with: {
					posts: true,
				},
			})

			expect(result.data[0]).toBeInstanceOf(UserEntity)
			expect(result.data[0]).toHaveProperty('posts', posts)
		})

		it('should carry a relation as read-only, like the columns', async () => {
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					name: 'Ana',
					posts: [],
				},
			})

			const found = (await createEntityRepository(mock).findById(userId(1), {
				with: {
					posts: true,
				},
			})) as object

			expect(Object.getOwnPropertyDescriptor(found, 'posts')).toMatchObject({
				enumerable: true,
				writable: false,
			})
		})

		it('should refuse a relation named like a member of the entity', async () => {
			class UserWithPosts {
				posts(): string[] {
					return []
				}
			}
			const mock = createDatabase({
				firstRow: {
					id: userId(1),
					name: 'Ana',
					posts: [],
				},
			})
			const repository = new TableRepository(
				() => mock.database,
				'user',
				user,
				{
					entity: UserWithPosts,
				},
			)

			await expect(
				repository.findById(userId(1), {
					with: {
						posts: true,
					},
				}),
			).rejects.toThrow(
				'relation "posts" collides with a member of UserWithPosts',
			)
		})

		it('should keep the partial row when columns pick a subset', async () => {
			const mock = createDatabase({
				firstRow: {
					name: 'Ana',
				},
			})

			const found = await createEntityRepository(mock).findById(userId(1), {
				columns: {
					name: true,
				},
			})

			expect(found).not.toBeInstanceOf(UserEntity)
			expect(found).toEqual({
				name: 'Ana',
			})
		})

		it('should hydrate what a write returns, unless returning picks columns', async () => {
			const mock = createDatabase()
			const repository = createEntityRepository(mock)

			await expect(
				repository.insert({
					name: 'Ana',
				}),
			).resolves.toBeInstanceOf(UserEntity)
			await expect(
				repository.insert(
					{
						name: 'Ana',
					},
					{
						returning: {
							id: true,
						},
					},
				),
			).resolves.not.toBeInstanceOf(UserEntity)
			await expect(repository.deleteById(userId(1))).resolves.toBeInstanceOf(
				UserEntity,
			)
		})

		it('should hydrate rows the open builders returned', () => {
			const repository = createEntityRepository(createDatabase())

			expect(
				repository.toEntity({
					id: userId(1),
					name: 'Ana',
				}),
			).toBeInstanceOf(UserEntity)
		})

		it('should hand the row back from toEntity when the table has no entity', () => {
			const row = {
				id: userId(1),
			}

			expect(createRepository(createDatabase()).toEntity(row)).toBe(row)
		})
	})

	describe('soft delete', () => {
		const order = pgTable('order', {
			deleted_at: timestamp('deleted_at'),
			id: id('ord'),
			status: text('status').notNull(),
		})

		function createSoftRepository(mock: ReturnType<typeof createDatabase>) {
			mock.database.query = {
				order: mock.database.query.user,
			} as never

			return new TableRepository(() => mock.database, 'order', order, {
				softDelete: 'deleted_at',
			})
		}

		/** Runs the relational where Drizzle would run, with stand-in operators. */
		function liveWhere(config: Row): unknown {
			return (
				config.where as (
					fields: Row,
					operators: Record<string, unknown>,
				) => unknown
			)(
				{
					deleted_at: 'deleted_at',
				},
				{
					and: (...conditions: unknown[]) => {
						const given = conditions.filter(Boolean)

						return given.length > 1
							? [
									'and',
									...given,
								]
							: given[0]
					},
					isNull: (column: unknown) => `${String(column)} is null`,
				},
			)
		}

		it('should refuse a column the table does not have', () => {
			expect(
				() =>
					new TableRepository(() => ({}), 'user', user, {
						softDelete: 'deleted_at',
					}),
			).toThrow('has no "deleted_at" column to soft delete with')
		})

		it('should add the live filter to a read with no where', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).findMany()

			expect(liveWhere(mock.findMany.mock.calls[0][0] as Row)).toBe(
				'deleted_at is null',
			)
		})

		it('should fold the live filter into the caller where', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).findFirst({
				where: () => 'status = paid',
			})

			expect(liveWhere(mock.findFirst.mock.calls[0][0] as Row)).toEqual([
				'and',
				'status = paid',
				'deleted_at is null',
			])
		})

		it('should drop the filter, and the flag, when withDeleted is set', async () => {
			const mock = createDatabase()
			const where = sql`1 = 1`

			await createSoftRepository(mock).findMany({
				where,
				withDeleted: true,
			})

			expect(mock.findMany).toHaveBeenCalledWith({
				where,
			})
		})

		it('should count live rows only', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).count()

			expect(
				render(
					(mock.selectChain.where as ReturnType<typeof vi.fn>).mock.calls[0][0],
				),
			).toContain('"deleted_at" is null')
		})

		it('should only update live rows', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).updateById(orderId(1), {
				status: 'PAID',
			})

			expect(render(mock.mutationWhere.mock.calls[0][0])).toContain(
				'"deleted_at" is null',
			)
		})

		it('should stamp the database clock on a live row and return it', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).softDeleteById(orderId(1))

			const patch = mock.set.mock.calls[0][0] as Row
			expect(render(patch.deleted_at)).toBe('now()')
			expect(render(mock.mutationWhere.mock.calls[0][0])).toContain(
				'"deleted_at" is null',
			)
		})

		it('should report a row already removed as not found', async () => {
			const mock = createDatabase({
				returningRows: [],
			})

			await expect(
				createSoftRepository(mock).softDeleteById(orderId(1)),
			).rejects.toThrow(RecordNotFoundError)
		})

		it('should soft delete by predicate, and insist on one', async () => {
			const mock = createDatabase()
			const repository = createSoftRepository(mock)

			await expect(
				repository.softDeleteMany({
					where: sql`1 = 1`,
				}),
			).resolves.toHaveLength(1)
			await expect(
				repository.softDeleteMany({
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for softDeleteMany')
		})

		it('should not let an upsert land on a removed row', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).upsert({
				data: {
					status: 'NEW',
				},
				set: {
					status: 'NEW',
				},
				target: [
					'id',
				],
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(render(conflict.setWhere)).toContain('"deleted_at" is null')
		})

		it('should keep the soft-delete column out of the default upsert set', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).upsert({
				data: {
					deleted_at: new Date(),
					id: orderId(1),
					status: 'NEW',
				},
				target: [
					'id',
				],
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(conflict.set).toEqual({
				status: 'NEW',
			})
		})

		it('should not let upsertMany land on a removed row, and fail it whole when one was skipped', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						deleted_at: null,
						id: orderId(1),
						status: 'NEW',
					},
				],
			})
			const write = createSoftRepository(mock).upsertMany({
				data: [
					{
						id: orderId(1),
						status: 'NEW',
					},
					{
						id: orderId(2),
						status: 'NEW',
					},
				],
				target: [
					'id',
				],
			})

			await expect(write).rejects.toThrow('wrote 1 of 2 rows in "order"')
			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(render(conflict.setWhere)).toContain('"deleted_at" is null')
			expect(mock.transaction).toHaveBeenCalledTimes(1)
		})

		it('should keep the soft-delete column out of the default upsertMany set', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock)
				.upsertMany({
					data: [
						{
							deleted_at: new Date(),
							id: orderId(1),
							status: 'NEW',
						},
					] as never,
					target: [
						'id',
					],
				})
				.catch(() => undefined)

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(Object.keys(conflict.set as Row)).toEqual([
				'status',
			])
		})

		it('should restore by clearing the column', async () => {
			const mock = createDatabase()

			await createSoftRepository(mock).restoreById(orderId(1))

			expect(mock.set).toHaveBeenCalledWith({
				deleted_at: null,
			})
		})

		it('should purge physically and count what went', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						id: orderId(1),
					},
					{
						id: orderId(2),
					},
				],
			})
			const repository = createSoftRepository(mock)

			await expect(repository.purgeById(orderId(1))).resolves.toBe(2)
			await expect(
				repository.purgeMany({
					where: sql`1 = 1`,
				}),
			).resolves.toBe(2)
			expect(mock.deleteStatement).toHaveBeenCalledTimes(2)
		})

		it('should refuse a physical delete that went around the type', async () => {
			const repository = createSoftRepository(createDatabase())

			await expect(repository.deleteById(orderId(1))).rejects.toThrow(
				'use softDelete* to remove, or purge*',
			)
			await expect(
				repository.deleteMany({
					where: sql`1 = 1`,
				}),
			).rejects.toThrow('for good')
			await expect(
				repository.deleteManyByIds([
					orderId(1),
				]),
			).rejects.toThrow('for good')
		})

		it('should refuse soft delete and purge on a plain table', async () => {
			const repository = createRepository(createDatabase())

			await expect(repository.softDeleteById(userId(1))).rejects.toThrow(
				'needs a soft-delete table',
			)
			await expect(repository.restoreById(userId(1))).rejects.toThrow(
				'needs a soft-delete table',
			)
			await expect(repository.purgeById(userId(1))).rejects.toThrow(
				'needs a soft-delete table',
			)
		})
	})

	describe('refetch after a write with relations', () => {
		it('should refetch by the key the database returned, not the one it sent', async () => {
			const withDefault = pgTable('user', {
				id: uuid('id').defaultRandom().primaryKey(),
				name: text('name'),
			})
			const mock = createDatabase({
				firstRow: {
					id: 'from-database',
				},
				returningRows: [
					{
						id: 'from-database',
					},
				],
			})

			await new TableRepository(
				() => mock.database,
				'user',
				withDefault,
			).insert(
				{
					name: 'Ana',
				},
				{
					with: {
						posts: true,
					},
				},
			)

			const config = mock.findFirst.mock.calls[0][0] as Row
			expect(dialect.sqlToQuery(config.where as SQL).params).toEqual([
				'from-database',
			])
		})

		it('should refetch an upsert by the row it landed on', async () => {
			const mock = createDatabase({
				firstRow: {
					id: 'existing',
				},
				returningRows: [
					{
						id: 'existing',
					},
				],
			})

			await createRepository(mock).upsert({
				data: {
					name: 'Ana',
				},
				set: {
					name: 'Ana',
				},
				target: [
					'name',
				],
				with: {
					posts: true,
				},
			})

			const config = mock.findFirst.mock.calls[0][0] as Row
			expect(dialect.sqlToQuery(config.where as SQL).params).toEqual([
				'existing',
			])
		})
	})

	describe('findPage', () => {
		const rows = (n: number) =>
			Array.from(
				{
					length: n,
				},
				(_, index) => ({
					id: userId(index),
					name: 'Ana',
				}),
			)

		it('pages with a count of the same predicate', async () => {
			const mock = createDatabase({
				returningRows: rows(2),
				selectRows: [
					{
						count: 5,
					},
				],
			})

			const result = await createRepository(mock).findPage({
				filter: {
					name: {
						operator: 'in',
						values: [
							'Ana',
						],
					},
				},
				pagination: {
					limit: 2,
					mode: 'page',
					page: 2,
				},
			})

			expect(result.meta).toEqual({
				limit: 2,
				mode: 'page',
				page: 2,
				total_items: 5,
				total_pages: 3,
			})
			const config = mock.findMany.mock.calls[0][0] as Row
			expect(config.limit).toBe(2)
			expect(config.offset).toBe(2)
			expect(
				render(
					(mock.selectChain.where as ReturnType<typeof vi.fn>).mock.calls[0][0],
				),
			).toContain('"user"."name" in ($1)')
		})

		it('reads one row past the page and hands a next cursor only when it came back', async () => {
			const mock = createDatabase({
				returningRows: rows(3),
			})

			const first = await createRepository(mock).findPage({
				pagination: {
					limit: 2,
					mode: 'cursor',
				},
			})

			expect((mock.findMany.mock.calls[0][0] as Row).limit).toBe(3)
			expect(first.data).toHaveLength(2)
			expect(first.meta).toMatchObject({
				has_more: true,
				limit: 2,
				mode: 'cursor',
			})
			expect(first.meta.next_cursor).toBeTypeOf('string')
			expect(first.meta.previous_cursor).toBeUndefined()
		})

		it('ends the walk when no extra row came back', async () => {
			const mock = createDatabase({
				returningRows: rows(1),
			})
			const repository = createRepository(mock)
			const cursor = encodeCursor(
				'user',
				[
					{
						direction: 'asc',
						field: 'id',
					},
				],
				{
					id: userId('0'),
				},
				'id',
			)

			const last = await repository.findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: cursor,
					},
					limit: 2,
					mode: 'cursor',
				},
			})

			expect(last.meta.has_more).toBe(false)
			expect(last.meta.next_cursor).toBeUndefined()
			// It came from a cursor, so there is a page before it.
			expect(last.meta.previous_cursor).toBeTypeOf('string')
		})

		it('walks backwards in reverse order and hands the rows back in page order', async () => {
			const mock = createDatabase({
				returningRows: [
					{
						id: userId(2),
					},
					{
						id: userId(1),
					},
				],
			})
			const cursor = encodeCursor(
				'user',
				[
					{
						direction: 'asc',
						field: 'id',
					},
				],
				{
					id: userId('3'),
				},
				'id',
			)

			const page = await createRepository(mock).findPage({
				pagination: {
					cursor: {
						direction: 'previous',
						value: cursor,
					},
					limit: 2,
					mode: 'cursor',
				},
			})

			expect(page.data).toEqual([
				{
					id: userId(1),
				},
				{
					id: userId(2),
				},
			])
			// Nothing came back past the page, so this is the first one.
			expect(page.meta.previous_cursor).toBeUndefined()
			expect(page.meta.next_cursor).toBeTypeOf('string')
			expect(page.meta.has_more).toBe(true)
		})

		it('scopes by column equalities', async () => {
			const mock = createDatabase({
				returningRows: [],
				selectRows: [
					{
						count: 0,
					},
				],
			})

			await createRepository(mock).findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				where: {
					name: 'Ana',
				},
			})

			expect(
				render(
					(mock.selectChain.where as ReturnType<typeof vi.fn>).mock.calls[0][0],
				),
			).toBe('"user"."name" = $1')
		})

		it('refuses an undefined scope value instead of widening the scope', async () => {
			const mock = createDatabase({
				returningRows: [],
				selectRows: [
					{
						count: 0,
					},
				],
			})

			await expect(
				createRepository(mock).findPage({
					pagination: {
						limit: 10,
						mode: 'page',
						page: 1,
					},
					where: {
						name: undefined,
					},
				}),
			).rejects.toThrow('where.name is undefined on "user"')
			expect(mock.selectChain.where).not.toHaveBeenCalled()
		})

		it('refuses a bad page call before any statement starts, leaving no rejection unhandled', async () => {
			const unhandled: unknown[] = []
			const listener = (reason: unknown) => {
				unhandled.push(reason)
			}
			const mock = createDatabase({
				returningRows: [],
				selectRows: [
					{
						count: 0,
					},
				],
			})

			// As Drizzle does: the `where` callback runs when the statement is
			// built, after the call has returned its promise.
			mock.findMany.mockImplementation(async (config?: unknown) => {
				await Promise.resolve()
				;(
					config as {
						where: (fields: unknown, operators: unknown) => unknown
					}
				).where(user, {})

				return []
			})
			process.on('unhandledRejection', listener)

			try {
				for (const [call, message] of [
					[
						{
							where: {
								name: undefined,
							},
						},
						'where.name is undefined',
					],
					[
						{
							filter: {
								nope: {
									operator: 'present',
								},
							},
						},
						'filter names "nope"',
					],
					[
						{
							search: {
								fields: [
									'nope',
								],
								mode: 'contains',
								term: 'x',
							},
						},
						'search names "nope"',
					],
				] as const) {
					await expect(
						createRepository(mock).findPage({
							...call,
							pagination: {
								limit: 10,
								mode: 'page',
								page: 1,
							},
						}),
					).rejects.toThrow(message)
				}

				await new Promise((resolve) => setTimeout(resolve, 50))
			} finally {
				process.off('unhandledRejection', listener)
			}

			expect(unhandled).toEqual([])
			expect(mock.findMany).not.toHaveBeenCalled()
		})

		it('names an unknown sort field the way every other unknown column is named', async () => {
			const mock = createDatabase({
				returningRows: [],
			})

			for (const mode of [
				'cursor',
				'page',
			] as const) {
				await expect(
					createRepository(mock).findPage({
						pagination:
							mode === 'page'
								? {
										limit: 10,
										mode,
										page: 1,
									}
								: {
										limit: 10,
										mode,
									},
						sort: [
							{
								direction: 'asc',
								field: 'nope; drop table user',
							},
						],
					}),
				).rejects.toThrow(
					'[TableRepository] sort names "nope; drop table user", which is not a column of this table',
				)
			}
			expect(mock.findMany).not.toHaveBeenCalled()
		})

		it('turns an empty page around inclusive, and ends the walk on the side it came from', async () => {
			const terms = [
				{
					direction: 'asc',
					field: 'id',
				},
			] as const
			const boundary = encodeCursor(
				'user',
				[
					...terms,
				],
				{
					id: userId('7'),
				},
				'id',
			)
			const empty = await createRepository(
				createDatabase({
					returningRows: [],
				}),
			).findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: boundary,
					},
					limit: 2,
					mode: 'cursor',
				},
			})
			const turned = JSON.parse(
				Buffer.from(
					empty.meta.previous_cursor as string,
					'base64url',
				).toString(),
			)

			expect(empty.meta.next_cursor).toBeUndefined()
			expect(turned).toMatchObject({
				inclusive: 1,
				values: [
					userId('7'),
				],
			})

			const mock = createDatabase({
				returningRows: [
					{
						id: userId('7'),
					},
					{
						id: userId('6'),
					},
				],
			})
			const back = await createRepository(mock).findPage({
				pagination: {
					cursor: {
						direction: 'previous',
						value: empty.meta.previous_cursor as string,
					},
					limit: 2,
					mode: 'cursor',
				},
			})
			const config = mock.findMany.mock.calls[0][0] as {
				where: (fields: unknown, operators: unknown) => SQL
			}

			expect(render(config.where(user, {}))).toBe(
				'("user"."id" < $1 or "user"."id" = $2)',
			)
			// Nothing lay past the page it turned from.
			expect(back.meta.next_cursor).toBeUndefined()
			expect(back.meta.has_more).toBe(false)
		})

		describe('reference cursor', () => {
			const ID = userId('a')
			const long = (n: number) => ({
				id: userId(n),
				name: `${'é'.repeat(5000)}${n}`,
			})
			const byName = [
				{
					direction: 'asc',
					field: 'name',
				},
			] as const
			const reference = Buffer.from(
				JSON.stringify({
					reference: ID,
					signature: 'name:asc,id:asc',
					table: 'user',
					version: 1,
				}),
			).toString('base64url')
			const read = (
				repository: TableRepository,
				value: string,
				direction: 'next' | 'previous' = 'next',
			) =>
				repository.findPage({
					pagination: {
						cursor: {
							direction,
							value,
						},
						limit: 2,
						mode: 'cursor',
					},
					sort: byName,
					where: {
						id: ID,
					},
				})

			it('issues the key alone when the sort values would pass the cap', async () => {
				const mock = createDatabase({
					returningRows: [
						long(1),
						long(2),
						long(3),
					],
				})

				const page = await createRepository(mock).findPage({
					pagination: {
						limit: 2,
						mode: 'cursor',
					},
					sort: byName,
				})
				const next = page.meta.next_cursor as string

				expect(next.length).toBeLessThanOrEqual(maxCursorLength)
				expect(
					JSON.parse(Buffer.from(next, 'base64url').toString('utf8')),
				).toEqual({
					reference: long(2).id,
					signature: 'name:asc,id:asc',
					table: 'user',
					version: 1,
				})
				expect(
					CursorPaginationSchema().parse({
						next_cursor: next,
					}).cursor?.value,
				).toBe(next)
			})

			it('reads the boundary back by key, inside the where scope, then pages from its values', async () => {
				const mock = createDatabase()
				mock.findMany
					.mockResolvedValueOnce([
						{
							id: ID,
							name: 'Bia',
						},
					])
					.mockResolvedValueOnce([])

				await read(createRepository(mock), reference)

				const lookup = mock.findMany.mock.calls[0][0] as {
					columns: Record<string, boolean>
					limit: number
					where: (fields: unknown, operators: unknown) => SQL
				}
				const page = mock.findMany.mock.calls[1][0] as {
					where: (fields: unknown, operators: unknown) => SQL
				}

				expect(lookup.limit).toBe(1)
				expect(lookup.columns).toEqual({
					id: true,
					name: true,
				})
				expect(render(lookup.where(user, {}))).toBe(
					'("user"."id" = $1 and "user"."id" = $2)',
				)
				expect(render(page.where(user, {}))).toContain(
					'("user"."name" > $2 or ("user"."name" = $3 and "user"."id" > $4))',
				)
			})

			it('answers a boundary outside the scope, or gone, with cursor_expired and reads no page', async () => {
				const mock = createDatabase()
				mock.findMany.mockResolvedValueOnce([])

				const refused = await read(createRepository(mock), reference).catch(
					(error: unknown) => error,
				)

				expect(refused).toBeInstanceOf(BadRequestError)
				expect((refused as BadRequestError).code).toBe(
					'database.cursor_expired',
				)
				expect((refused as BadRequestError).metadata).toBeUndefined()
				expect(mock.findMany).toHaveBeenCalledTimes(1)
			})

			it('turns an empty page around on the same reference, inclusive', async () => {
				const mock = createDatabase()
				mock.findMany
					.mockResolvedValueOnce([
						{
							id: ID,
							name: 'Bia',
						},
					])
					.mockResolvedValueOnce([])

				const empty = await read(createRepository(mock), reference)
				const turned = JSON.parse(
					Buffer.from(
						empty.meta.previous_cursor as string,
						'base64url',
					).toString('utf8'),
				)

				expect(turned).toEqual({
					inclusive: 1,
					reference: ID,
					signature: 'name:asc,id:asc',
					table: 'user',
					version: 1,
				})
			})
		})
	})

	describe('countBy', () => {
		const orderStatus = pgEnum('order_status', [
			'pending',
			'paid',
			'cancelled',
		])
		const order = pgTable('order', {
			deleted_at: timestamp('deleted_at'),
			id: id('ord'),
			is_gift: boolean('is_gift').notNull(),
			kind: text('kind', {
				enum: [
					'retail',
					'wholesale',
				],
			}),
			name: text('name').notNull(),
			organization_id: uuid('organization_id').notNull(),
			status: orderStatus('status'),
		})
		const orderRepository = (
			mock: ReturnType<typeof createDatabase>,
			softDelete?: string,
		) =>
			new TableRepository(() => mock.database, 'order', order, {
				softDelete,
			})
		const whereOf = (mock: ReturnType<typeof createDatabase>) =>
			render(
				(mock.selectChain.where as ReturnType<typeof vi.fn>).mock.calls[0][0],
			)

		it('keys every enum value, zero included, and totals every group', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						count: 30,
						value: 'pending',
					},
					{
						count: '10',
						value: 'paid',
					},
				],
			})

			const result = await orderRepository(mock).countBy({
				by: 'status',
			})

			expect(result).toEqual({
				by: {
					cancelled: 0,
					paid: 10,
					pending: 30,
				},
				total: 40,
			})
			expect(mock.selectChain.groupBy).toHaveBeenCalledTimes(1)
			expect(mock.selectChain.groupBy).toHaveBeenCalledWith(order.status)
			expect(mock.select).toHaveBeenCalledWith({
				count: expect.anything(),
				value: order.status,
			})
		})

		it('counts NULL rows in the total and under no key', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						count: 3,
						value: null,
					},
					{
						count: 2,
						value: 'retail',
					},
				],
			})

			const result = await orderRepository(mock).countBy({
				by: 'kind',
			})

			expect(result).toEqual({
				by: {
					retail: 2,
					wholesale: 0,
				},
				total: 5,
			})
		})

		it('keys a boolean column by true and false', async () => {
			const mock = createDatabase({
				selectRows: [
					{
						count: 4,
						value: true,
					},
				],
			})

			const result = await orderRepository(mock).countBy({
				by: 'is_gift',
			})

			expect(result).toEqual({
				by: {
					false: 0,
					true: 4,
				},
				total: 4,
			})
		})

		it('answers every value at zero when nothing matches', async () => {
			const mock = createDatabase({
				selectRows: [],
			})

			const result = await orderRepository(mock).countBy({
				by: 'status',
			})

			expect(result).toEqual({
				by: {
					cancelled: 0,
					paid: 0,
					pending: 0,
				},
				total: 0,
			})
		})

		it('applies the scope, the other filters and the search, but not the filter on `by`', async () => {
			const mock = createDatabase({
				selectRows: [],
			})

			await orderRepository(mock).countBy({
				by: 'status',
				filter: {
					is_gift: true,
					status: {
						operator: 'in',
						values: [
							'paid',
						],
					},
				},
				search: {
					fields: [
						'name',
					],
					mode: 'contains',
					term: 'ana',
				},
				where: {
					organization_id: 'org-1',
				},
			})

			const where = whereOf(mock)

			expect(where).toContain('"order"."organization_id" = $1')
			expect(where).toContain('"order"."is_gift" = $2')
			expect(where).toContain('"order"."name"::text ~* $3')
			expect(where).not.toContain('"order"."status"')
		})

		it('resolves date filters in the given zone, as findPage does', async () => {
			const mock = createDatabase({
				selectRows: [],
			})

			await orderRepository(mock).countBy({
				by: 'status',
				filter: {
					deleted_at: {
						operator: 'equal',
						value: {
							date: '2026-10-23',
							kind: 'date',
						},
					},
				},
				timeZone: 'America/Sao_Paulo',
			})

			const condition = (mock.selectChain.where as ReturnType<typeof vi.fn>)
				.mock.calls[0][0]

			// The day in São Paulo is 03:00Z to 03:00Z — not midnight UTC.
			expect(dialect.sqlToQuery(condition as SQL).params).toEqual([
				'2026-10-23T03:00:00.000Z',
				'2026-10-24T03:00:00.000Z',
			])
		})

		it('counts only live rows on a soft-delete table, unless withDeleted', async () => {
			const live = createDatabase({
				selectRows: [],
			})

			await orderRepository(live, 'deleted_at').countBy({
				by: 'status',
				where: {
					organization_id: 'org-1',
				},
			})

			expect(whereOf(live)).toContain('"order"."deleted_at" is null')

			const all = createDatabase({
				selectRows: [],
			})

			await orderRepository(all, 'deleted_at').countBy({
				by: 'status',
				where: {
					organization_id: 'org-1',
				},
				withDeleted: true,
			})

			expect(whereOf(all)).not.toContain('deleted_at')
		})

		it('refuses a column with no closed set before any statement', async () => {
			const mock = createDatabase()

			await expect(
				orderRepository(mock).countBy({
					by: 'name',
				}),
			).rejects.toThrow(
				'countBy names "name", which is neither an enum nor a boolean column of "order"',
			)
			await expect(
				orderRepository(mock).countBy({
					by: 'price',
				}),
			).rejects.toThrow('countBy names "price", which is not a column')
			expect(mock.select).not.toHaveBeenCalled()
		})

		it('refuses an undefined scope value instead of widening the count', async () => {
			const mock = createDatabase()

			await expect(
				orderRepository(mock).countBy({
					by: 'status',
					where: {
						organization_id: undefined,
					},
				}),
			).rejects.toThrow('where.organization_id is undefined')
			expect(mock.select).not.toHaveBeenCalled()
		})
	})

	describe('prefixed ids on insert', () => {
		const ownIdMessage = 'which is not an id of prefix "usr"'

		/** Every row of every `values()` call, in the order they were sent. */
		const sentRows = (mock: ReturnType<typeof createDatabase>): Row[] =>
			mock.values.mock.calls.flatMap(([data]) =>
				Array.isArray(data)
					? (data as Row[])
					: [
							data as Row,
						],
			)

		it('makes a usr_ id on insert, insertMany, upsert and upsertMany, one per row', async () => {
			const before = Date.now()
			const mock = createDatabase()
			const repository = createRepository(mock)

			// Postgres hands back every row sent; the count check reads it.
			mock.insertReturning.mockImplementation(() => mock.query(mock.sent()))

			await repository.insert({
				name: 'Ana',
			})
			await repository.insertMany([
				{
					name: 'Bia',
				},
				{
					name: 'Caio',
				},
			])
			await repository.upsert({
				data: {
					name: 'Dani',
				},
				target: [
					'name',
				],
			})
			await repository.upsertMany({
				data: [
					{
						name: 'Edu',
					},
					{
						name: 'Fê',
					},
				],
				target: [
					'name',
				],
			})
			const after = Date.now()

			const ids = sentRows(mock).map((row) => row.id)

			expect(ids).toHaveLength(6)

			for (const value of ids) {
				expect(isId(value, 'usr')).toBe(true)

				const madeAt = idTimestamp(value as string).getTime()

				expect(madeAt).toBeGreaterThanOrEqual(before)
				expect(madeAt).toBeLessThanOrEqual(after)
			}

			expect(new Set(ids).size).toBe(6)
		})

		it('keeps a provided id of the prefix on every insert path', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			mock.insertReturning.mockImplementation(() => mock.query(mock.sent()))

			const provided = [
				generateId('usr'),
				generateId('usr'),
				generateId('usr'),
				generateId('usr'),
			] as const

			await repository.insert({
				id: provided[0],
				name: 'Ana',
			})
			await repository.insertMany([
				{
					id: provided[1],
					name: 'Bia',
				},
			])
			await repository.upsert({
				data: {
					id: provided[2],
					name: 'Caio',
				},
				target: [
					'id',
				],
			})
			await repository.upsertMany({
				data: [
					{
						id: provided[3],
						name: 'Dani',
					},
				],
				target: [
					'id',
				],
			})

			expect(sentRows(mock).map((row) => row.id)).toEqual([
				...provided,
			])
		})

		it('refuses an id of another prefix or a malformed one, before any query', async () => {
			const wrong = [
				generateId('org'),
				'usr_tooshort',
				'0190a0b0-0000-7000-8000-000000000000',
				`USR_${'0'.repeat(24)}`,
				42,
			]

			for (const value of wrong) {
				const mock = createDatabase()
				const repository = createRepository(mock)
				const data = {
					id: value,
					name: 'Ana',
				} as never

				await expect(repository.insert(data)).rejects.toThrow(ownIdMessage)
				await expect(
					repository.insertMany([
						{
							name: 'Bia',
						},
						data,
					]),
				).rejects.toThrow(ownIdMessage)
				await expect(
					repository.upsert({
						data,
						target: [
							'id',
						],
					}),
				).rejects.toThrow(ownIdMessage)
				await expect(
					repository.upsertMany({
						data: [
							data,
						],
						target: [
							'id',
						],
					}),
				).rejects.toThrow(ownIdMessage)
				expect(mock.insert).not.toHaveBeenCalled()
			}
		})

		it('names the value refused and tells the caller to leave it out', async () => {
			const other = generateId('org')

			await expect(
				createRepository(createDatabase()).insert({
					id: other,
					name: 'Ana',
				} as never),
			).rejects.toThrow(
				`[TableRepository] insert on "user" got "${other}" as "id", which is not an id of prefix "usr" — leave it out and the repository makes one`,
			)
		})

		it("holds a key built with idRef (a 1:1 extension) to its parent's prefix", async () => {
			const profile = pgTable('user_profile', {
				bio: text('bio'),
				user_id: idRef('usr').primaryKey(),
			})
			const mock = createDatabase()
			const repository = new TableRepository(
				() => mock.database,
				'user_profile',
				profile,
			)

			await expect(
				repository.insert({
					bio: 'x',
					user_id: 'garbage',
				} as never),
			).rejects.toThrow(
				'insert on "user_profile" got "garbage" as "user_id", which is not an id of prefix "usr"',
			)
			expect(mock.insert).not.toHaveBeenCalled()

			const parent = generateId('usr')

			await repository.insert({
				bio: 'x',
				user_id: parent,
			})

			expect(mock.values.mock.calls[0]?.[0]).toMatchObject({
				user_id: parent,
			})
		})

		it('refuses an update that rewrites the key with a value not of its prefix', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await expect(
				repository.updateById(userId(1), {
					id: 'garbage',
				} as never),
			).rejects.toThrow(
				'update on "user" got "garbage" as "id", which is not an id of prefix "usr"',
			)
			expect(mock.set).not.toHaveBeenCalled()
		})

		it('refuses a natural key left out, and keeps one given', async () => {
			const testRun = pgTable('test_run', {
				name: text('name'),
				run_id: text('run_id').primaryKey(),
			})
			const mock = createDatabase()
			const repository = new TableRepository(
				() => mock.database,
				'test_run',
				testRun,
			)

			await expect(
				repository.insert({
					name: 'nightly',
				} as never),
			).rejects.toThrow(
				'insert on "test_run" names no "run_id" — a key that is not schema.id(\'<prefix>\') and has no default is a natural key, written by the caller',
			)
			await expect(
				repository.upsertMany({
					data: [
						{
							name: 'nightly',
						},
					] as never,
					target: [
						'name',
					],
				}),
			).rejects.toThrow('names no "run_id"')
			expect(mock.insert).not.toHaveBeenCalled()

			await repository.insert({
				name: 'nightly',
				run_id: 'run-2026-12-08',
			})

			expect(mock.values.mock.calls[0]?.[0]).toEqual({
				name: 'nightly',
				run_id: 'run-2026-12-08',
			})
		})

		it('leaves a key with a database default to the database, even a text one', async () => {
			const withDefault = pgTable('with_default', {
				id: text('id').default(sql`gen_random_uuid()::text`).primaryKey(),
				name: text('name'),
			})
			const mock = createDatabase()

			await new TableRepository(
				() => mock.database,
				'with_default',
				withDefault,
			).insert({
				name: 'Ana',
			})

			expect(mock.values.mock.calls[0]?.[0]).toEqual({
				name: 'Ana',
			})
		})
	})

	describe('upsert edges', () => {
		it('sets the target to itself when nothing else is left to set', async () => {
			const mock = createDatabase()

			await createRepository(mock).upsert({
				data: {
					id: userId(1),
					name: 'Ana',
				},
				target: [
					'id',
					'name',
				],
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(Object.keys(conflict.set as Row)).toEqual([
				'id',
			])
			expect(render((conflict.set as Row).id)).toBe('excluded."id"')
		})

		it('passes targetWhere for a partial unique index', async () => {
			const mock = createDatabase()

			await createRepository(mock).upsert({
				data: {
					name: 'Ana',
				},
				target: [
					'name',
				],
				targetWhere: sql`1 = 1`,
			})

			const conflict = mock.onConflictDoUpdate.mock.calls[0][0] as Row
			expect(render(conflict.targetWhere)).toBe('1 = 1')
		})

		it('refuses an empty target', async () => {
			await expect(
				createRepository(createDatabase()).upsert({
					data: {
						name: 'Ana',
					},
					target: [],
				}),
			).rejects.toThrow('needs at least one target column')
		})
	})

	describe('insertMany chunking', () => {
		const rows = (n: number) =>
			Array.from(
				{
					length: n,
				},
				(_, index) => ({
					name: `user ${index}`,
				}),
			)

		it('should split into statements of chunkSize rows', async () => {
			const mock = createDatabase()

			const result = await createRepository(mock).insertMany(rows(5), {
				chunkSize: 2,
			})

			expect(
				mock.values.mock.calls.map(([batch]) => (batch as Row[]).length),
			).toEqual([
				2,
				2,
				1,
			])
			// One returned row per statement in this mock.
			expect(result).toHaveLength(3)
		})

		it('should default to what fits under the bind-parameter ceiling', async () => {
			const mock = createDatabase()

			// Two columns: 32 767 rows per statement, so a thousand is one.
			await createRepository(mock).insertMany(rows(1000))

			expect(mock.values).toHaveBeenCalledTimes(1)
		})

		it('should send nothing for an empty batch', async () => {
			const mock = createDatabase()

			await expect(createRepository(mock).insertMany([])).resolves.toEqual([])
			expect(mock.insert).not.toHaveBeenCalled()
		})

		it('should refuse a chunk size that is not a positive integer', async () => {
			await expect(
				createRepository(createDatabase()).insertMany(rows(1), {
					chunkSize: 0,
				}),
			).rejects.toThrow('chunkSize must be a positive integer')
		})
	})

	describe('deleteManyByIds', () => {
		it('should delete by id list and count the rows', async () => {
			const mock = createDatabase()

			await expect(
				createRepository(mock).deleteManyByIds([
					userId(1),
				]),
			).resolves.toBe(1)
			expect(render(mock.mutationWhere.mock.calls[0][0])).toContain('in ($1)')
		})

		it('should answer an empty list without a round trip', async () => {
			const mock = createDatabase()

			await expect(createRepository(mock).deleteManyByIds([])).resolves.toBe(0)
			expect(mock.deleteStatement).not.toHaveBeenCalled()
		})
	})

	describe('open builders', () => {
		it('should start a select from this table', () => {
			const mock = createDatabase()

			createRepository(mock).query()

			expect(mock.select).toHaveBeenCalledWith()
		})

		it('should select the fields built from the columns of this table', () => {
			const mock = createDatabase()

			createRepository(mock).query((columns) => ({
				name: columns.name,
			}))

			expect(mock.select).toHaveBeenCalledWith({
				name: user.name,
			})
		})

		it('should run raw SQL on the current handle and return its rows', async () => {
			const mock = createDatabase()
			const query = sql`select 1`

			await expect(createRepository(mock).raw(query)).resolves.toEqual([
				{
					id: userId(1),
					name: 'Ana',
				},
			])
			expect(mock.execute).toHaveBeenCalledWith(query)
		})

		it('should expose the Drizzle table', () => {
			expect(createRepository(createDatabase()).table).toBe(user)
		})
	})
})

const dialect = new PgDialect()

/** The SQL a condition renders to, so a test can read what was filtered. */
function render(condition: unknown): string {
	return dialect.sqlToQuery(condition as SQL).sql
}
