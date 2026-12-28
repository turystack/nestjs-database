import type { DatabaseAdapter } from '@/database.adapter.interface.js'
import { registerFallbackEngine } from '@/transaction.context.js'

// `locked` is what `tryAdvisoryLock` reads: alone here, it always gets the lock.
const HANDLE = {
	execute: async () => ({
		rows: [
			{
				locked: true,
			},
		],
	}),
}

/**
 * Lets a `@Transactional()` method run where no database module booted — a
 * unit case, whose repositories are fakes: the work runs as written, with no
 * database transaction around it. A raw statement on that
 * transaction — `advisoryLock` — finds nobody else holding anything. Each outermost method still holds a
 * transaction of its own — an empty handle — so a nested one joins it and the
 * after-commit hooks (`onAfterCommit`, the publisher's events) run when the
 * outermost returns, and never when it throws, as in production. Called once,
 * in the test setup file. Every engine
 * a database module registers (a database case) sits above this one, so its
 * methods open real transactions.
 *
 * @example
 * ```ts
 * // vitest.setup.ts
 * import { passThroughTransactions } from '@turystack/nestjs-database/testing'
 *
 * passThroughTransactions()
 * ```
 */
export function passThroughTransactions(): void {
	registerFallbackEngine({
		adapter: {
			transaction: {
				run: (_client: unknown, work: (handle: unknown) => Promise<unknown>) =>
					work(HANDLE),
			},
		} as unknown as DatabaseAdapter,
		client: undefined,
	})
}
