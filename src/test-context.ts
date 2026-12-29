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

let reader: TestContextReader | undefined

/**
 * Hands this package the answer. `ContextModule` of `@turystack/nestjs-context`
 * registers it at boot, from `runInTest`: the operation's context says what is
 * a test, and this package never depends on the one that knows about requests.
 * `undefined` removes it, and with no reader nothing is a test.
 */
export function registerTestContextReader(
	next: TestContextReader | undefined,
): void {
	reader = next
}

/** Whether the operation in flight belongs to a test. */
export function isInTestContext(): boolean {
	return reader?.() === true
}

let isAcross = false

/**
 * Builds a condition that reaches both sides of the mark, the tables of its
 * `related` included. Only the building: `build` returns SQL and awaits
 * nothing, so no other operation runs while it does.
 */
export function acrossTestMark<T>(build: () => T): T {
	isAcross = true

	try {
		return build()
	} finally {
		isAcross = false
	}
}

/**
 * The value of `is_test` an operation reaches, or `undefined` when it reaches
 * both. Outside a test, a test row does not exist: no read returns it and no
 * write lands on it. Inside one, everything is read — a test uses the real
 * catalog — and only test rows are written.
 */
export function reachableMark(access: 'read' | 'write'): boolean | undefined {
	if (isAcross) {
		return undefined
	}

	const isTest = isInTestContext()

	return isTest && access === 'read' ? undefined : isTest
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
		`[nestjs-database] "${tableName}" was given ${IS_TEST_COLUMN}, which no caller writes: the repository stamps it on insert from the test context (runInTest of @turystack/nestjs-context) and it never changes afterwards — drop it from the data`,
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
