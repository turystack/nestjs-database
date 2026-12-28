import type { IsolationLevel, TransactionOptions } from '@/database.types.js'
import {
	type AfterCommitHook,
	afterCommitStorage,
	type BeforeCommitHook,
	beforeCommitStorage,
	getCurrentTransaction,
	getEngine,
	isRolledBackTransaction,
	transactionStateStorage,
	transactionStorage,
} from '@/transaction.context.js'

export type { IsolationLevel } from '@/database.types.js'

/**
 * Runs the method inside one transaction.
 *
 * The propagation is "join or start": a call that already has a transaction in
 * flight reuses it, so an orchestrator composing several use cases commits once.
 * A nested `@Transactional` never opens a savepoint and there is no
 * `REQUIRES_NEW`; the savepoints in the package are `upsertMany`'s own, around
 * its statement, so a refused batch does not take the caller's transaction
 * with it, and the one under a test's `rolledBackTransaction`, so the method
 * commits and rolls back there as it does in production.
 *
 * The engine is the one of the application the instance belongs to (bound
 * when that application starts), else the engine booted last that is still
 * open.
 *
 * What a transaction *is* belongs to the engine, not here — this asks the
 * registered adapter's strategy to run the work, so an engine that assembles an
 * atomic batch instead of holding an open handle needs no change on this side.
 *
 * `isolationLevel` is honoured by engines that have one and refused by engines
 * that do not, at registration rather than silently.
 */
export function Transactional(isolationLevel?: IsolationLevel) {
	return (
		_target: object,
		_propertyKey: string | symbol,
		descriptor: PropertyDescriptor,
	): PropertyDescriptor => {
		const original = descriptor.value as (
			...args: unknown[]
		) => Promise<unknown>

		descriptor.value = async function (this: unknown, ...args: unknown[]) {
			const transactionInFlight = getCurrentTransaction()

			const underRolledBack = isRolledBackTransaction(transactionInFlight)

			if (transactionInFlight !== undefined && !underRolledBack) {
				return original.apply(this, args)
			}

			const engine = getEngine(this)

			const before: BeforeCommitHook[] = []
			const after: AfterCommitHook[] = []

			const state = new Map<symbol, unknown>()

			const run = async (transaction: unknown): Promise<unknown> => {
				const value = await original.apply(this, args)

				// Drained here, not after the transaction returns: the hook has to
				// write on the same handle so a rollback discards it too.
				for (const hook of before) {
					await hook(transaction as never)
				}

				return value
			}

			const options: TransactionOptions | undefined = isolationLevel
				? {
						isolationLevel,
					}
				: undefined

			const result = await engine.adapter.transaction.run(
				underRolledBack ? transactionInFlight : engine.client,
				(transaction: unknown) =>
					transactionStorage.run(transaction, () =>
						transactionStateStorage.run(state, () =>
							beforeCommitStorage.run(before, () =>
								afterCommitStorage.run(after, () => run(transaction)),
							),
						),
					),
				options,
			)

			// The data is durable at this point. A hook failing here cannot undo
			// that, so it must not turn a committed operation into a thrown error.
			for (const hook of after) {
				try {
					await hook()
				} catch {
					// Intentionally swallowed — see above.
				}
			}

			return result
		}

		return descriptor
	}
}
