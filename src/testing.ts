/**
 * Helpers for the specs of an application that uses this package: the fake
 * repository of the Unit Tests, and the module of the Integration Tests.
 *
 * A separate entry point because `fakeRepository` imports `vitest` at module
 * scope: `vitest` is an optional peer, needed only by the code that imports
 * this subpath, and the package's root never loads it.
 *
 * @example
 * ```ts
 * import {
 *   fakeRepository,
 *   readQuery,
 * } from '@turystack/nestjs-database/testing'
 * ```
 */

export {
	isRolledBackTransaction,
	rolledBackTransaction,
} from '@/transaction.context.js'

export { fakeRepository } from '@/testing/fake-repository.js'
export {
	createIntegrationModule,
	type IntegrationModuleOptions,
	integrationDatabaseUrl,
	truncateBetweenTests,
} from '@/testing/integration-module.js'
export { passThroughTransactions } from '@/testing/pass-through-transactions.js'
export { readQuery } from '@/testing/read-query.js'
export { schemaStatements } from '@/testing/schema-statements.js'
