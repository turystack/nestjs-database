import { vi } from 'vitest'

import type { Repository, RepositoryName } from '@/database.types.js'

/**
 * The methods a fake may answer: only the ones the repository has. Each one is
 * either the method itself, or the value its call resolves to.
 */
export type FakeRepositoryMethods<TRepository> = {
	[TMethod in keyof TRepository & string]?: unknown
}

/**
 * A repository as a use case sees it: the methods it calls, answering what the
 * case says.
 *
 * A value that is not a function becomes `vi.fn().mockResolvedValue(value)`,
 * so a spec states what the read returns and still asserts on the call. A
 * function stays as it is: a method whose answer depends on its input, or a
 * synchronous one (`query`, `toEntity`). A method the spec leaves out is not
 * there, and calling it fails the spec rather than answering `undefined`.
 *
 * @example
 * ```ts
 * const userRepository = fakeRepository<'user'>({
 *   findFirst: mockUser(),
 *   updateMany: [],
 * })
 * ```
 */
export function fakeRepository<TName extends RepositoryName>(
	methods: FakeRepositoryMethods<Repository<TName>>,
): Repository<TName> {
	return Object.fromEntries(
		Object.entries(methods).map(([name, value]) => [
			name,
			typeof value === 'function' ? value : vi.fn().mockResolvedValue(value),
		]),
	) as Repository<TName>
}
