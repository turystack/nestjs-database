import { type Column, eq, type SQL } from 'drizzle-orm'

import { IS_TEST_COLUMN, reachableMark } from '@/test-context.js'

/**
 * `is_test` as the operation reaches it, over a table's columns or an alias of
 * them — nothing when it reaches both sides, or the table has no mark.
 */
export function markCondition(
	columns: Record<string, unknown>,
	access: 'read' | 'write',
): SQL | undefined {
	const mark = columns[IS_TEST_COLUMN]
	const reachable = reachableMark(access)

	return mark && reachable !== undefined
		? eq(mark as Column, reachable)
		: undefined
}
