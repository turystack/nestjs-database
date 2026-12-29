import { is, Param, SQL, StringChunk } from 'drizzle-orm'

/**
 * A caller's condition, ready to be ANDed with a filter of this repository.
 *
 * Drizzle's `and` parenthesises the whole and none of its parts, and `or`
 * binds looser: a raw `a or b` beside the reader's filter would read as
 * `a or (b and filter)` and reach every row `a` matches. One that carries an
 * `or` of its own is parenthesised here; anything else goes through as it is.
 */
export function enclosed(condition: SQL | undefined): SQL | undefined {
	return is(condition, SQL) && carriesOr(condition)
		? new SQL([
				new StringChunk('('),
				condition,
				new StringChunk(')'),
			])
		: condition
}

/** Whether an `or` of `condition` is written outside Drizzle's parentheses. */
function carriesOr(condition: SQL): boolean {
	const chunks = condition.queryChunks
	const isParenthesised =
		chunks.length === 3 &&
		textOf(chunks[0]) === '(' &&
		textOf(chunks[2]) === ')'

	if (isParenthesised) {
		return false
	}

	return chunks.some((chunk) => {
		const inner = is(chunk, Param) ? chunk.value : unwrapped(chunk)

		return is(inner, SQL) ? carriesOr(inner) : /\bor\b/i.test(textOf(chunk))
	})
}

/** What Drizzle writes in place, without parentheses of its own. */
function unwrapped(chunk: unknown): unknown {
	const wrapper = chunk as {
		getSQL?: () => SQL
		shouldOmitSQLParens?: () => boolean
	}

	return wrapper?.shouldOmitSQLParens?.() ? wrapper.getSQL?.() : chunk
}

function textOf(chunk: unknown): string {
	return is(chunk, StringChunk) ? chunk.value.join('') : ''
}
