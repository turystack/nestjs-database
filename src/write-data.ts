/**
 * The keys a write sets: a key whose value is `undefined` is skipped, never
 * written. An optional field a caller passes through unchanged —
 * `{ name: input.name }` with no name — leaves the column as it is on an
 * update and to its default on an insert, so a caller never builds the data
 * key by key around `undefined`. `null` is a value: it clears the column.
 */
export function withoutUndefined<TData extends Record<string, unknown>>(
	data: TData,
): TData {
	return Object.fromEntries(
		Object.entries(data).filter(([, value]) => value !== undefined),
	) as TData
}
