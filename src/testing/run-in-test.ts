import { AsyncLocalStorage } from 'node:async_hooks'

import { registerTestContextReader } from '@/test-context.js'

const scope = new AsyncLocalStorage<true>()

/**
 * Stands in for `runInTest` of `@turystack/nestjs-context` in this package's
 * own tests: the same scope over the same reader, without the dependency.
 */
export function runInTest<T>(work: () => T): T {
	registerTestContextReader(() => scope.getStore() === true)

	return scope.run(true, work)
}
