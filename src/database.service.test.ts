import { describe, expect, it } from 'vitest'

import { DatabaseService } from '@/database.service.js'
import { transactionStorage } from '@/transaction.context.js'

describe('DatabaseService', () => {
	it('should expose the root client outside a transaction', () => {
		const database = {
			root: true,
		}

		expect(new DatabaseService(database).raw).toBe(database)
	})

	it('should prefer the active transaction over the root database', () => {
		const database = {
			root: true,
		}
		const service = new DatabaseService(database)
		const transactionDatabase = {
			transaction: true,
		}

		transactionStorage.run(transactionDatabase as never, () => {
			expect(service.raw).toBe(transactionDatabase)
		})
	})

	it('should carry no table, so no class reaches every table through it', () => {
		const service = new DatabaseService({}) as unknown as Record<
			string,
			unknown
		>

		expect(
			Object.keys(service).filter(
				(key) => key !== '_database' && key !== '_tables',
			),
		).toEqual([])
	})

	it('should answer which tables the schema declares, without handing them out', () => {
		const service = new DatabaseService(
			{},
			{
				outbox_event: {},
			},
		)

		expect(service.hasTable('outbox_event')).toBe(true)
		expect(service.hasTable('toString')).toBe(false)
		expect(new DatabaseService({}).hasTable('outbox_event')).toBe(false)
	})
})
