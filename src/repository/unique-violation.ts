/** Postgres' SQLSTATE for a broken unique constraint. */
const UNIQUE_VIOLATION = '23505'

/** How deep a driver or an ORM nests the error Postgres raised. */
const MAX_CAUSE_DEPTH = 5

/** Postgres keeps this much of an identifier, and names a constraint by it. */
const MAX_IDENTIFIER_BYTES = 63

function asStored(name: string): string {
	return Buffer.from(name).subarray(0, MAX_IDENTIFIER_BYTES).toString()
}

/**
 * Whether a write broke the unique constraint or index of that name, on the
 * error Postgres raised or on any error wrapped around it.
 *
 * Two writes that both passed the availability read race to the index; the
 * loser is answered with the refusal the read gives. Any other error is not
 * this one: rethrow it.
 *
 * @example
 * ```ts
 * try {
 *   return await this.roleRepository.insert(role)
 * } catch (error) {
 *   if (violatesUnique(error, 'role_organization_id_name_key')) {
 *     throw new iamExceptions.roleNameTaken()
 *   }
 *   throw error
 * }
 * ```
 */
export function violatesUnique(error: unknown, constraint: string): boolean {
	const stored = asStored(constraint)
	let current = error

	for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth += 1) {
		const failure = current as {
			cause?: unknown
			code?: unknown
			constraint?: unknown
		}

		if (failure.code === UNIQUE_VIOLATION && failure.constraint === stored) {
			return true
		}

		current = failure.cause
	}

	return false
}
