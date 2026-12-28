import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The column every table carries, declared by the schema builder and stamped
 * by the repository — never by a schema author, never by a caller.
 *
 * Like `created_by`, this is the key the schema exposes, which is also the
 * name SQL and DynamoDB see: models are written in snake case.
 */
export const IS_TEST_COLUMN = 'is_test'

/**
 * The sentence a hand-declared `is_test` meets in the editor, in both schema
 * builders. A string, not `never`: a property typed `never` collapses the
 * whole declaration to `never`, and the error would land on whichever column
 * came first instead of on the line to delete.
 */
export type IsTestIsDeclaredByTheBuilder =
	'is_test is added to every table by the schema builder — delete this declaration'

/** Answers whether the operation in flight belongs to a test run. */
export type TestContextReader = () => boolean

/**
 * The marker set by {@link runInTestContext}. Its own storage, so nothing else
 * this package keeps per operation — the transaction, its hooks — changes
 * shape, and leaving a transaction (`outsideTransaction`) does not leave the
 * test context: a write that escapes the rollback is still a test write.
 */
const testContextStorage = new AsyncLocalStorage<true>()

let reader: TestContextReader | undefined

/**
 * Runs `work` as part of a test run: every row the repository inserts while
 * it runs — awaited calls, hooks queued for the commit, nested transactions —
 * is written with `is_test = true`.
 *
 * The one way a row becomes a test row. A request middleware that has already
 * validated the run wraps `next()` in it; an event handler replaying a run's
 * event wraps the use case. Calling it again inside is a no-op: there is no
 * way to leave a test context from inside one.
 *
 * @example
 * ```ts
 * import { runInTestContext } from '@turystack/nestjs-database'
 *
 * await runInTestContext(() => createOrganization.execute(input))
 * ```
 */
export function runInTestContext<T>(work: () => T): T {
	return testContextStorage.run(true, work)
}

/**
 * Registers a second source of the answer, for a context the caller keeps
 * itself — the same inversion as `registerAuditActor`, so this package never
 * depends on the one that knows about requests. `isInTestContext()` is true
 * when either source says so; pass `undefined` to remove the reader.
 */
export function registerTestContextReader(
	next: TestContextReader | undefined,
): void {
	reader = next
}

/** Whether the operation in flight belongs to a test run. */
export function isInTestContext(): boolean {
	return testContextStorage.getStore() === true || reader?.() === true
}

/**
 * Refuses a write that names the marker.
 *
 * Refused rather than dropped: a caller writing `is_test` believes it is
 * marking (or unmarking) a row, and a silent drop would let that belief ship.
 * `undefined` counts as absent, the way the audit columns treat it. Only a
 * table that has the column refuses — on any other the key means nothing.
 */
export function refuseTestMarker(
	data: Record<string, unknown>,
	columns: Record<string, unknown>,
	tableName: string,
): void {
	if (!columns[IS_TEST_COLUMN] || data[IS_TEST_COLUMN] === undefined) {
		return
	}

	throw new Error(
		`[nestjs-database] "${tableName}" was given ${IS_TEST_COLUMN}, which no caller writes: the repository stamps it on insert from the test context (runInTestContext) and it never changes afterwards — drop it from the data`,
	)
}

/**
 * Stamps the marker on a row about to be inserted: `true` inside a test
 * context, `false` outside. Written explicitly on both sides so a DynamoDB
 * item never depends on "absent means false" for what this package wrote.
 */
export function withTestMarker(
	data: Record<string, unknown>,
	columns: Record<string, unknown>,
): Record<string, unknown> {
	if (!columns[IS_TEST_COLUMN]) {
		return data
	}

	return {
		...data,
		[IS_TEST_COLUMN]: isInTestContext(),
	}
}
