import { describe, expect, it, vi } from 'vitest'

import {
	onAfterCommit,
	onBeforeCommit,
	registerEngine,
} from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import { createPostgresqlAdapter } from '@/drizzle/postgresql.adapter.js'

/** Minimal drizzle stand-in: `transaction` runs the callback and "commits". */
function createDatabase(options?: { failCommit?: boolean }) {
	const committed: string[] = []

	const database = {
		record: (what: string) => committed.push(what),
		transaction: vi.fn(
			async (work: (transaction: unknown) => Promise<unknown>) => {
				const transaction = {
					record: (what: string) => committed.push(what),
				}

				const result = await work(transaction)

				if (options?.failCommit) {
					throw new Error('commit failed')
				}

				committed.push('COMMIT')

				return result
			},
		),
	}

	registerFakeEngine(database as never)

	return {
		committed,
		database,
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

describe('onBeforeCommit', () => {
	it('runs the hook before the commit', async () => {
		const { committed } = createDatabase()

		class Service {
			@Transactional()
			async execute() {
				onBeforeCommit(async (transaction) => {
					;(
						transaction as {
							record: (what: string) => void
						}
					).record('audit insert')
				})

				return 'done'
			}
		}

		await expect(new Service().execute()).resolves.toBe('done')
		expect(committed).toEqual([
			'audit insert',
			'COMMIT',
		])
	})

	it('hands the hook the transaction handle, not the pool', async () => {
		createDatabase()
		const received: unknown[] = []

		class Service {
			@Transactional()
			async execute() {
				onBeforeCommit((transaction) => {
					received.push(transaction)
				})
			}
		}

		await new Service().execute()

		expect(received).toHaveLength(1)
		expect(received[0]).toHaveProperty('record')
	})

	it('runs several hooks in the order they were queued', async () => {
		const { committed } = createDatabase()

		class Service {
			@Transactional()
			async execute() {
				onBeforeCommit(async (transaction) => {
					;(
						transaction as {
							record: (what: string) => void
						}
					).record('first')
				})
				onBeforeCommit(async (transaction) => {
					;(
						transaction as {
							record: (what: string) => void
						}
					).record('second')
				})
			}
		}

		await new Service().execute()

		expect(committed).toEqual([
			'first',
			'second',
			'COMMIT',
		])
	})

	it('reports no transaction in flight so the caller can act immediately', () => {
		createDatabase()

		expect(onBeforeCommit(() => undefined)).toBe(false)
	})

	it('accepts the hook while a transaction is in flight', async () => {
		createDatabase()
		let accepted: boolean | undefined

		class Service {
			@Transactional()
			async execute() {
				accepted = onBeforeCommit(() => undefined)
			}
		}

		await new Service().execute()

		expect(accepted).toBe(true)
	})

	it('discards the hook when the operation throws before the commit', async () => {
		const { committed } = createDatabase()
		const hook = vi.fn()

		class Service {
			@Transactional()
			async execute() {
				onBeforeCommit(hook)
				throw new Error('business rule')
			}
		}

		await expect(new Service().execute()).rejects.toThrow('business rule')
		expect(hook).not.toHaveBeenCalled()
		expect(committed).not.toContain('COMMIT')
	})

	it('fails the transaction when a hook throws, so nothing is committed', async () => {
		const { committed } = createDatabase()

		class Service {
			@Transactional()
			async execute() {
				onBeforeCommit(async () => {
					throw new Error('audit insert failed')
				})
			}
		}

		await expect(new Service().execute()).rejects.toThrow('audit insert failed')
		expect(committed).not.toContain('COMMIT')
	})
})

describe('onAfterCommit', () => {
	it('runs the hook only after the commit succeeded', async () => {
		const { committed } = createDatabase()

		class Service {
			@Transactional()
			async execute() {
				onAfterCommit(() => {
					committed.push('kick')
				})
			}
		}

		await new Service().execute()

		expect(committed).toEqual([
			'COMMIT',
			'kick',
		])
	})

	it('does not run the hook when the transaction rolled back', async () => {
		createDatabase()
		const hook = vi.fn()

		class Service {
			@Transactional()
			async execute() {
				onAfterCommit(hook)
				throw new Error('business rule')
			}
		}

		await expect(new Service().execute()).rejects.toThrow('business rule')
		expect(hook).not.toHaveBeenCalled()
	})

	it('does not turn a committed operation into a failure', async () => {
		createDatabase()

		class Service {
			@Transactional()
			async execute() {
				onAfterCommit(() => {
					throw new Error('dispatcher unreachable')
				})

				return 'done'
			}
		}

		// The data is durable; a failing post-commit hook cannot undo it, so it
		// must not be reported as if the operation failed.
		await expect(new Service().execute()).resolves.toBe('done')
	})

	it('reports no transaction in flight', () => {
		createDatabase()

		expect(onAfterCommit(() => undefined)).toBe(false)
	})
})
