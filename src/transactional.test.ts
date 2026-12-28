import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	getCurrentTransaction,
	onBeforeCommit,
	outsideTransaction,
	registerEngine,
	transactionState,
	transactionStorage,
} from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import { createPostgresqlAdapter } from '@/drizzle/postgresql.adapter.js'

const FAKE_TRANSACTION = {
	transaction: true,
}

function createFakeDatabase() {
	return {
		transaction: vi.fn(
			async (
				work: (transaction: unknown) => Promise<unknown>,
				_config?: {
					isolationLevel?: string
				},
			) => work(FAKE_TRANSACTION),
		),
	}
}

class OrderService {
	@Transactional()
	async place(): Promise<unknown> {
		return getCurrentTransaction()
	}

	@Transactional('serializable')
	async placeSerializable(): Promise<unknown> {
		return getCurrentTransaction()
	}
}

function registerFakeEngine(database: { transaction: unknown }): void {
	registerEngine({
		adapter: createPostgresqlAdapter({
			adapter: 'postgresql',
			postgresql: {
				url: 'postgres://unused',
			},
			schemaResolver: () => ({}),
		}),
		client: database,
	})
}

describe('transaction context', () => {
	it('should throw from getDatabase before any module registered an engine', async () => {
		vi.resetModules()
		const { getDatabase } = await import('@/transaction.context.js')

		expect(() => getDatabase()).toThrow('engine not initialized')
	})

	it('should return undefined from getCurrentTransaction outside a transaction', () => {
		expect(getCurrentTransaction()).toBeUndefined()
	})
})

describe('Transactional', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('should run the method inside a new transaction', async () => {
		const database = createFakeDatabase()
		registerFakeEngine(database as never)
		const service = new OrderService()

		const result = await service.place()

		expect(database.transaction).toHaveBeenCalledTimes(1)
		expect(database.transaction.mock.calls[0][1]).toBeUndefined()
		expect(result).toBe(FAKE_TRANSACTION)
	})

	it('should pass the isolation level to the transaction', async () => {
		const database = createFakeDatabase()
		registerFakeEngine(database as never)
		const service = new OrderService()

		await service.placeSerializable()

		expect(database.transaction.mock.calls[0][1]).toEqual({
			isolationLevel: 'serializable',
		})
	})

	it('should reuse the surrounding transaction instead of opening a new one', async () => {
		const database = createFakeDatabase()
		registerFakeEngine(database as never)
		const service = new OrderService()
		const outerTransaction = {
			outer: true,
		}

		const result = await transactionStorage.run(outerTransaction as never, () =>
			service.place(),
		)

		expect(database.transaction).not.toHaveBeenCalled()
		expect(result).toBe(outerTransaction)
	})

	it('should run outsideTransaction work apart from the transaction in flight', async () => {
		const database = createFakeDatabase()
		registerFakeEngine(database as never)

		class Attempts {
			seen: unknown[] = []

			@Transactional()
			async refuse(): Promise<void> {
				this.seen.push(getCurrentTransaction())
				this.seen.push(
					await outsideTransaction(async () => {
						await Promise.resolve()

						return [
							getCurrentTransaction(),
							onBeforeCommit(() => undefined),
						]
					}),
				)
				this.seen.push(getCurrentTransaction())
			}
		}

		const attempts = new Attempts()

		await attempts.refuse()

		expect(attempts.seen).toEqual([
			FAKE_TRANSACTION,
			[
				undefined,
				false,
			],
			FAKE_TRANSACTION,
		])
	})

	it('should share the state of one operation and start the next one afresh', async () => {
		registerFakeEngine(createFakeDatabase() as never)
		const key = Symbol('buffer')
		const buffer = () => transactionState<string[]>(key, () => [])

		class Writer {
			@Transactional()
			async write(value: string) {
				buffer()?.push(value)
				await this.nested(value)

				return buffer()
			}

			@Transactional()
			async nested(value: string) {
				buffer()?.push(`${value} again`)
			}
		}

		const writer = new Writer()

		await expect(writer.write('first')).resolves.toEqual([
			'first',
			'first again',
		])
		await expect(writer.write('second')).resolves.toEqual([
			'second',
			'second again',
		])
		expect(buffer()).toBeUndefined()
	})
})
