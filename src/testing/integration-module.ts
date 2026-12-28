import type {
	DynamicModule,
	ForwardReference,
	INestApplicationContext,
	Provider,
	Type,
} from '@nestjs/common'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { afterEach, inject } from 'vitest'

import { DatabaseModule } from '@/database.module.js'
import { requestRepositories } from '@/inject-repository.js'

import {
	INTEGRATION_DATABASE_PROVIDED_KEY,
	truncateDatabase,
} from '@/integration/integration-database.js'

declare module 'vitest' {
	export interface ProvidedContext {
		[INTEGRATION_DATABASE_PROVIDED_KEY]: string
	}
}

type DatabaseOptions = Extract<
	Parameters<typeof DatabaseModule.register>[0],
	{
		adapter: 'postgresql'
	}
>

type DatabaseRegistration = Parameters<typeof DatabaseModule.register>[1]

export type IntegrationModuleOptions = {
	/**
	 * The project's `databaseSchema`. Typed loosely on purpose: a resolver of
	 * concrete tables is narrower than the module's generic one, and the
	 * module re-reads it at boot.
	 */
	schemaResolver: (schema: never) => unknown
	/** The project's `databaseRelations`. */
	relationsResolver?: (tables: never, helpers: never) => unknown
	/** The domain's tables (`iamTables`): the repositories its use-cases inject. */
	tables: NonNullable<DatabaseRegistration>['tables']
	/** The use-cases under test, and every port that leaves the process as a mock (`useValue`). */
	providers: Provider[]
	/** What the use-cases need besides the database: `ContextModule.register()` for the clock. */
	imports?: (DynamicModule | ForwardReference | Type)[]
	/** The database to boot on. Default: the run's (`integrationDatabaseUrl()`). */
	url?: string
}

/** The URL of the run's disposable database, as the global setup provided it. */
export function integrationDatabaseUrl(): string {
	const url = inject(INTEGRATION_DATABASE_PROVIDED_KEY)

	if (!url) {
		throw new Error(
			"No test database: the vitest config's global setup creates it (`testDatabase` from @turystack/nestjs-testing/database).",
		)
	}

	return url
}

/** Empties the database after every test of the file. Called once, in the setup file. */
export function truncateBetweenTests(): void {
	afterEach(async () => {
		await truncateDatabase(integrationDatabaseUrl())
	})
}

/**
 * What an Integration Test runs: the use-cases with the real repositories, on
 * the run's disposable database — no API, no controller, no HTTP. Every table
 * of `tables` has its repository, for the test to arrange and read back. Every port
 * that leaves the process is the test's mock, passed in `providers`. Close it
 * in `afterAll`.
 *
 * @example
 * ```ts
 * const integrationModule = await createIntegrationModule({
 *   imports: [ContextModule.register()],
 *   providers: [RegisterUser],
 *   relationsResolver: databaseRelations,
 *   schemaResolver: databaseSchema,
 *   tables: iamTables,
 * })
 * const registerUser = integrationModule.get(RegisterUser)
 * ```
 */
export async function createIntegrationModule(
	options: IntegrationModuleOptions,
): Promise<INestApplicationContext> {
	// Every registered table gets its repository, so a test arranges and reads
	// back through the same repositories the product writes with.
	requestRepositories(Object.keys(options.tables ?? {}))

	const database = DatabaseModule.register as (
		options: DatabaseOptions,
		registration: DatabaseRegistration,
	) => DynamicModule

	@Module({
		imports: [
			database(
				{
					adapter: 'postgresql',
					postgresql: {
						url: options.url ?? integrationDatabaseUrl(),
					},
					relationsResolver: options.relationsResolver,
					schemaResolver: options.schemaResolver,
				} as unknown as DatabaseOptions,
				{
					tables: options.tables,
				} as DatabaseRegistration,
			),
			...(options.imports ?? []),
		],
		providers: options.providers,
	})
	class IntegrationModule {}

	// A provider the module cannot resolve fails the test that booted it,
	// with Nest's message, instead of aborting the worker and every file in it.
	return NestFactory.createApplicationContext(IntegrationModule, {
		abortOnError: false,
		logger: false,
	})
}
