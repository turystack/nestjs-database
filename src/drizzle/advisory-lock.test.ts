import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { transactionStorage } from '@/transaction.context.js'

import {
	advisoryLock,
	advisoryLockText,
	tryAdvisoryLock,
} from '@/drizzle/advisory-lock.drizzle.js'

const render = (query: unknown) => new PgDialect().sqlToQuery(query as SQL)

function transaction(locked: unknown = true) {
	return {
		execute: vi.fn(async (_query: unknown) => ({
			rows: [
				{
					locked,
				},
			],
		})),
	}
}

describe('advisoryLock', () => {
	it('takes the transaction-level lock on two hashed keys', async () => {
		const handle = transaction(null)

		await transactionStorage.run(handle as never, () =>
			advisoryLock('custody_slot', 'slot_1'),
		)

		expect(render(handle.execute.mock.calls[0]?.[0])).toMatchObject({
			params: [
				'12:custody_slot6:slot_1',
			],
			sql: 'select pg_advisory_xact_lock(hashtextextended($1, 0)) as locked',
		})
	})

	it('keeps the keys apart however they split', () => {
		expect(
			new Set([
				advisoryLockText([
					'ab',
					'c',
				]),
				advisoryLockText([
					'a',
					'bc',
				]),
				advisoryLockText([
					'abc',
				]),
			]).size,
		).toBe(3)
	})

	it('takes one key too', async () => {
		const handle = transaction(null)

		await transactionStorage.run(handle as never, () =>
			advisoryLock('payout_run'),
		)

		expect(render(handle.execute.mock.calls[0]?.[0]).sql).toBe(
			'select pg_advisory_xact_lock(hashtextextended($1, 0)) as locked',
		)
	})

	it('is refused outside a transaction, before any statement', async () => {
		await expect(advisoryLock('custody_slot', 'slot_1')).rejects.toThrow(
			'[advisoryLock] called outside a transaction',
		)
	})

	it('is refused on a transaction of another engine', async () => {
		await transactionStorage.run({} as never, async () => {
			await expect(advisoryLock('custody_slot', 'slot_1')).rejects.toThrow(
				'[advisoryLock] needs a PostgreSQL transaction',
			)
		})
	})

	it('refuses no key, three keys, an empty key and a key that is not text', async () => {
		const handle = transaction()

		for (const keys of [
			[],
			[
				'a',
				'b',
				'c',
			],
			[
				'',
			],
			[
				'a',
				7,
			],
		]) {
			await transactionStorage.run(handle as never, async () => {
				await expect(
					advisoryLock(
						...(keys as [
							string,
						]),
					),
				).rejects.toThrow('takes one or two non-empty string keys')
			})
		}

		expect(handle.execute).not.toHaveBeenCalled()
	})
})

describe('tryAdvisoryLock', () => {
	it('answers whether the lock was taken, without waiting', async () => {
		const taken = transaction(true)
		const held = transaction(false)

		await expect(
			transactionStorage.run(taken as never, () =>
				tryAdvisoryLock('payout_run', 'org_1'),
			),
		).resolves.toBe(true)
		await expect(
			transactionStorage.run(held as never, () =>
				tryAdvisoryLock('payout_run', 'org_1'),
			),
		).resolves.toBe(false)
		expect(render(taken.execute.mock.calls[0]?.[0]).sql).toBe(
			'select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked',
		)
	})

	it('is refused outside a transaction', async () => {
		await expect(tryAdvisoryLock('payout_run')).rejects.toThrow(
			'[tryAdvisoryLock] called outside a transaction',
		)
	})
})
