import { createHash } from 'node:crypto'

/** Keys in alphabetical order, so moving a property in the code changes nothing. */
function sortedKeys(_key: string, value: unknown): unknown {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return value
	}

	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)),
	)
}

/** The SHA-256 of a seed's content. The order of a list is part of it; the order of an object's keys is not. */
export function seedFingerprint(content: object): string {
	return createHash('sha256')
		.update(JSON.stringify(content, sortedKeys))
		.digest('hex')
}
