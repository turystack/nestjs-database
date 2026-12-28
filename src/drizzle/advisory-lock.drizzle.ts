import { type SQL, sql } from 'drizzle-orm'

import { getCurrentTransaction } from '@/transaction.context.js'

/**
 * What an advisory lock is keyed by: one name, or a namespace and a name —
 * `('rental', unitId)`, `('custody_tag', organizationId)`.
 */
export type AdvisoryLockKeys =
	| [
			key: string,
	  ]
	| [
			namespace: string,
			key: string,
	  ]

/** The transaction handle a lock statement runs on, as far as it is used. */
type LockHandle = {
	execute?: (query: SQL) => Promise<{
		rows: Record<string, unknown>[]
	}>
}

/**
 * The keys as one text, unambiguous: each is prefixed by its length, so
 * `('ab', 'c')`, `('a', 'bc')` and `('abc')` never meet. Postgres text
 * cannot carry a NUL separator.
 */
export function advisoryLockText(keys: readonly string[]): string {
	return keys.map((key) => `${key.length}:${key}`).join('')
}

/**
 * The lock call as SQL: `hashtextextended(text, 0)` turns the keys into the
 * 64-bit `bigint` the function takes — one form for one key or two.
 */
function lockCall(name: string, keys: AdvisoryLockKeys): SQL {
	return sql`select ${sql.raw(name)}(hashtextextended(${advisoryLockText(keys)}, 0)) as locked`
}

/** The transaction in flight, or the refusal a lock outside one earns. */
function lockHandle(
	method: string,
	keys: readonly unknown[],
): Required<LockHandle> {
	const isValid =
		(keys.length === 1 || keys.length === 2) &&
		keys.every((key) => typeof key === 'string' && key !== '')

	if (!isValid) {
		throw new Error(
			`[${method}] takes one or two non-empty string keys — (key) or (namespace, key); got ${JSON.stringify(keys)}`,
		)
	}

	const handle = getCurrentTransaction() as LockHandle | undefined

	if (!handle) {
		throw new Error(
			`[${method}] called outside a transaction — a transaction-level advisory lock is released when its transaction ends, so here it would hold nothing; call it inside a @Transactional() method`,
		)
	}

	if (typeof handle.execute !== 'function') {
		throw new Error(
			`[${method}] needs a PostgreSQL transaction — the one in flight is another engine's`,
		)
	}

	return handle as Required<LockHandle>
}

/**
 * Serializes the transactions that take the same keys: the second waits
 * until the first commits or rolls back. `pg_advisory_xact_lock`, so it is
 * held to the end of the transaction — a savepoint ending does not release
 * it — and never needs an unlock; only the transaction-level variant is
 * offered, the one that stays correct behind PgBouncer in transaction mode,
 * where a session lock would outlive the transaction on a pooled connection.
 *
 * The keys are hashed to 64 bits (`hashtextextended`, PostgreSQL 11 or
 * later). Two different keys sharing a lock is then negligible, not
 * impossible: here it would only serialize more than needed, but for
 * {@link tryAdvisoryLock} it is a false "held". For the rows of one table,
 * `lock: 'update'` on the read is the lock; this one is for what has no row
 * yet — the next number of a sequence, the first booking of a slot.
 *
 * Refused outside a transaction, as `lock: 'update'` is.
 *
 * @example
 * ```ts
 * @Transactional()
 * async execute(input: BookSlotInput) {
 *   await advisoryLock('custody_slot', input.slot_id)
 *   // only one transaction per slot runs from here to its commit
 * }
 * ```
 */
export async function advisoryLock(...keys: AdvisoryLockKeys): Promise<void> {
	const handle = lockHandle('advisoryLock', keys)

	await handle.execute(lockCall('pg_advisory_xact_lock', keys))
}

/**
 * {@link advisoryLock} without the wait: `true` when the lock was taken —
 * held to the end of the transaction — and `false` at once when another
 * transaction holds it (`pg_try_advisory_xact_lock`). A hash collision with
 * another key someone holds also answers `false` — at 64 bits, negligible.
 *
 * @example
 * ```ts
 * if (!(await tryAdvisoryLock('payout_run', organizationId))) {
 *   return // another run is already paying this organization out
 * }
 * ```
 */
export async function tryAdvisoryLock(
	...keys: AdvisoryLockKeys
): Promise<boolean> {
	const handle = lockHandle('tryAdvisoryLock', keys)
	const result = await handle.execute(
		lockCall('pg_try_advisory_xact_lock', keys),
	)

	return result.rows[0]?.locked === true
}
