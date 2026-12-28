/**
 * The global setup of the Integration Tests: a disposable database per run,
 * migrated, dropped at the end. A separate entry point free of `vitest` — a
 * global setup runs outside the test files — and of the module: only `pg`
 * and drizzle's migrator, both peers the PostgreSQL adapter already asks for.
 *
 * @example
 * ```ts
 * // vitest.integration.global.ts
 * import { integrationDatabase } from '@turystack/nestjs-database/integration'
 *
 * export const { setup, teardown } = integrationDatabase({
 *   environmentFile: '../../.env',
 *   migrationsFolder: '../../packages/database/drizzle',
 * })
 * ```
 */
export {
	copyDatabase,
	disposableDatabaseName,
	dropDatabase,
	INTEGRATION_DATABASE_PROVIDED_KEY,
	INTEGRATION_DATABASE_VARIABLE,
	type IntegrationDatabaseOptions,
	type IntegrationProject,
	integrationDatabase,
	integrationServerUrl,
	truncateDatabase,
} from '@/integration/integration-database.js'
