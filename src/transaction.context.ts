import { AsyncLocalStorage } from 'node:async_hooks'

import type { DatabaseAdapter } from '@/database.adapter.interface.js'
import type { ResolvedDatabase } from '@/database.types.js'

export const transactionStorage = new AsyncLocalStorage<ResolvedDatabase>()

export function getCurrentTransaction(): ResolvedDatabase | undefined {
	return transactionStorage.getStore()
}

const rolledBackTransactions = new WeakSet<object>()

/** Thrown inside a rolled-back transaction to undo it; never leaves `rolledBackTransaction`. */
class RollbackSignal extends Error {}

/**
 * Whether the transaction in flight is a test's own, the one
 * `rolledBackTransaction` opened: `@Transactional()` then opens a savepoint
 * under it, so the method commits and rolls back as it would on its own.
 */
export function isRolledBackTransaction(
	transaction: ResolvedDatabase | undefined,
): boolean {
	return (
		typeof transaction === 'object' &&
		transaction !== null &&
		rolledBackTransactions.has(transaction)
	)
}

/**
 * Runs `work` inside a transaction of the engine booted last and rolls it back
 * at the end, whatever `work` wrote: what a database test runs each case in, so
 * every case starts from the same rows and nothing leaks to the next. A
 * `@Transactional()` method called inside opens a savepoint, keeping its own
 * commit and rollback.
 */
export async function rolledBackTransaction(
	work: () => Promise<void>,
): Promise<void> {
	const engine = getEngine()

	try {
		await engine.adapter.transaction.run(engine.client, (transaction) => {
			rolledBackTransactions.add(transaction as object)

			return transactionStorage.run(
				transaction as ResolvedDatabase,
				async () => {
					await work()

					throw new RollbackSignal()
				},
			)
		})
	} catch (error) {
		if (!(error instanceof RollbackSignal)) {
			throw error
		}
	}
}

/** Runs on the transaction handle right before the commit. */
export type BeforeCommitHook = (
	transaction: ResolvedDatabase,
) => Promise<void> | void

/**
 * Hooks queued by the operation in flight, drained by {@link Transactional}
 * just before the commit.
 *
 * Kept in its own storage so the shape of {@link transactionStorage} — read by
 * every repository call — stays untouched.
 */
export const beforeCommitStorage = new AsyncLocalStorage<BeforeCommitHook[]>()

/**
 * Queues work to run inside the transaction in flight, immediately before the
 * commit.
 *
 * The write lands atomically with everything else the operation did: a rollback
 * discards both. For a row that has to share the fate of the row that
 * produced it — an audit entry, a derived record.
 *
 * @returns `false` when there is no transaction in flight, so the caller can
 * fall back to acting immediately.
 */
export function onBeforeCommit(hook: BeforeCommitHook): boolean {
	const hooks = beforeCommitStorage.getStore()

	if (!hooks) {
		return false
	}

	hooks.push(hook)

	return true
}

/** Scratch space scoped to the transaction in flight. */
export const transactionStateStorage = new AsyncLocalStorage<
	Map<symbol, unknown>
>()

/**
 * Per-transaction state, created on first access.
 *
 * Lets a consumer accumulate across an operation — rows buffered here cost one
 * batched insert at commit instead of one write per call.
 * Instance-level state would be wrong: two operations run concurrently in the
 * same process and would share the buffer.
 *
 * @returns `undefined` when there is no transaction in flight.
 */
export function transactionState<T>(
	key: symbol,
	create: () => T,
): T | undefined {
	const state = transactionStateStorage.getStore()

	if (!state) {
		return undefined
	}

	const isCreated = state.has(key)

	if (!isCreated) {
		state.set(key, create())
	}

	return state.get(key) as T
}

/**
 * Runs `work` on the connection, outside the transaction in flight.
 *
 * For the one write that has to survive the caller's rollback: a failed
 * attempt counted on the row that refuses it, which the operation's own
 * transaction would otherwise discard together with the refusal. Everything
 * `work` does commits on its own (or in a transaction it opens itself), and
 * the caller's hooks and state are out of reach.
 *
 * `work` must not write a row the transaction in flight already wrote or
 * locked: it waits on a lock its own caller holds, and the two never finish.
 */
export function outsideTransaction<T>(work: () => Promise<T>): Promise<T> {
	return transactionStorage.exit(() =>
		transactionStateStorage.exit(() =>
			beforeCommitStorage.exit(() => afterCommitStorage.exit(work)),
		),
	)
}

/** Runs once the commit succeeded. */
export type AfterCommitHook = () => Promise<void> | void

/** Hooks queued for after the commit, drained by {@link Transactional}. */
export const afterCommitStorage = new AsyncLocalStorage<AfterCommitHook[]>()

/**
 * Queues work to run **after** the commit succeeded.
 *
 * For effects that must not happen unless the data is durable, and that cannot
 * undo it either — waking a dispatcher, warming a cache. A failure here cannot
 * fail the transaction, which is already committed, so it is reported and
 * swallowed rather than thrown.
 *
 * @returns `false` when there is no transaction in flight.
 */
export function onAfterCommit(hook: AfterCommitHook): boolean {
	const hooks = afterCommitStorage.getStore()

	if (!hooks) {
		return false
	}

	hooks.push(hook)

	return true
}

/**
 * The engine, reachable without injection.
 *
 * `@Transactional` is a bare method decorator: it has no constructor and no
 * container, so this is how it finds the connection. Keeping the adapter here
 * rather than the raw client is what lets the decorator stay engine-agnostic —
 * it asks the adapter how a transaction runs instead of assuming the client
 * has a `.transaction()`.
 */
export type RegisteredEngine = {
	adapter: DatabaseAdapter
	client: unknown
}

/**
 * Every live engine, in the order their modules booted. A process can hold
 * more than one application — a test suite booting one per test, a worker
 * beside an API — so one slot overwritten by the last boot would leave the
 * others pointing at whatever that one does, and at a dead pool once it
 * closes.
 */
const _engines: RegisteredEngine[] = []

/**
 * The engine each provider instance was built next to, recorded when its
 * application starts. It is what makes `@Transactional` exact with several
 * applications alive at once: the method runs on its own application's
 * engine, not on the last one to boot.
 */
const _owners = new WeakMap<object, RegisteredEngine>()

export function registerEngine(engine: RegisteredEngine): void {
	_engines.push(engine)
}

/**
 * Takes a closed engine out, so nothing resolves to it any more: the engine
 * booted before it is the fallback again.
 */
/**
 * Registers the engine `getEngine` falls back to when no other is open — under
 * every engine a module registers, whenever it was called.
 */
export function registerFallbackEngine(engine: RegisteredEngine): void {
	_engines.unshift(engine)
}

export function unregisterEngine(engine: RegisteredEngine): void {
	const index = _engines.lastIndexOf(engine)

	if (index !== -1) {
		_engines.splice(index, 1)
	}
}

/** Records that `instance` belongs to the application `engine` serves. */
export function bindEngine(instance: object, engine: RegisteredEngine): void {
	_owners.set(instance, engine)
}

/**
 * The engine of `owner`'s application when it was bound, else the engine
 * booted last that is still open — an instance built outside the container,
 * or a testing module that was compiled but never initialised.
 */
export function getEngine(owner?: unknown): RegisteredEngine {
	const bound =
		typeof owner === 'object' && owner !== null ? _owners.get(owner) : undefined

	if (bound) {
		return bound
	}

	const engine = _engines.at(-1)

	if (!engine) {
		throw new Error(
			'[DatabaseModule] engine not initialized — was DatabaseModule.register() called?',
		)
	}

	return engine
}

/** The connection, outside any transaction. */
export function getDatabase(): ResolvedDatabase {
	return getEngine().client as ResolvedDatabase
}
