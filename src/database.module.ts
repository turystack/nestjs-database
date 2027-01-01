import {
	type DynamicModule,
	Inject,
	Injectable,
	Module,
	type OnApplicationShutdown,
	type OnModuleInit,
	type Provider,
} from '@nestjs/common'
import { ModuleRef, ModulesContainer } from '@nestjs/core'
import { ConfigService } from '@turystack/nestjs-config'

import type {
	DatabaseAdapter,
	TableRegistrationInput,
} from '@/database.adapter.interface.js'
import {
	DATABASE_ADAPTER,
	DATABASE_ENGINE,
	DATABASE_I18N_RUNTIME,
	DATABASE_MODULE_OPTIONS,
	DATABASE_REPOSITORIES,
	DATABASE_SERVICE,
} from '@/database.constants.js'
import { DatabaseService } from '@/database.service.js'
import type {
	DatabaseAdapterName,
	DatabaseModuleOptions,
	DatabaseRegistrationArgs,
} from '@/database.types.js'
import {
	getRepositoryToken,
	requestedRepositories,
} from '@/inject-repository.js'
import {
	bindEngine,
	getCurrentTransaction,
	type RegisteredEngine,
	registerEngine,
	unregisterEngine,
} from '@/transaction.context.js'

import type {
	RelationsResolverResult,
	SchemaResolverResult,
} from '@/drizzle/schema-builder.types.drizzle.js'
import { createI18nRuntime, type I18nRuntime } from '@/i18n/i18n.runtime.js'
import { I18nService } from '@/i18n/i18n.service.js'
import { SeedService } from '@/seed/seed.service.js'

/**
 * The engine registry.
 *
 * A record keyed by adapter rather than a `switch`, so a new engine is an entry
 * instead of an edit to the branch that already serves the others (`ADP-5`).
 * The mapped type is what narrows the options per key: the PostgreSQL factory
 * cannot be handed the DynamoDB block by accident.
 */
type AdapterFactories = {
	[AdapterName in DatabaseAdapterName]: (
		options: Extract<
			DatabaseModuleOptions,
			{
				adapter: AdapterName
			}
		>,
	) => Promise<DatabaseAdapter>
}

/**
 * Each entry imports its own engine, and only when that engine is the one
 * chosen. A static import here would put both drivers in every consumer's
 * module graph, which is how an "optional" peer quietly becomes required.
 */
const ADAPTERS: AdapterFactories = {
	dynamodb: async (options) => {
		const { createDynamodbAdapter } = await import(
			'@/dynamodb/dynamodb.adapter.js'
		)

		return createDynamodbAdapter(options)
	},
	postgresql: async (options) => {
		const { createPostgresqlAdapter } = await import(
			'@/drizzle/postgresql.adapter.js'
		)

		return createPostgresqlAdapter(options)
	},
}

/** What the engine provider resolves to, once connected. */
type ConnectedEngine = {
	adapter: DatabaseAdapter
	client: unknown
	/** The entry `@Transactional` resolves, removed again on close. */
	registered: RegisteredEngine
	tables: Record<string, unknown>
}

/**
 * Ties the engine to its application's lifetime.
 *
 * On init it binds every provider and controller instance of this
 * application to this engine, so `@Transactional` on them runs here even when
 * another application in the process booted later. On shutdown — after every
 * other provider's `onModuleDestroy`, which may still write — it takes the
 * engine out of the registry and closes its connections, once however many
 * times the application is closed.
 */
@Injectable()
class DatabaseLifecycle implements OnModuleInit, OnApplicationShutdown {
	private closing?: Promise<void>

	constructor(
		@Inject(DATABASE_ENGINE) private readonly engine: ConnectedEngine,
		// Named, not left to decorator metadata, which not every build emits.
		@Inject(ModulesContainer) private readonly modules: ModulesContainer,
	) {}

	onModuleInit(): void {
		for (const module of this.modules.values()) {
			for (const wrapper of [
				...module.providers.values(),
				...module.controllers.values(),
			]) {
				const instance: unknown = wrapper.instance

				if (typeof instance === 'object' && instance !== null) {
					bindEngine(instance, this.engine.registered)
				}
			}
		}
	}

	onApplicationShutdown(): Promise<void> {
		unregisterEngine(this.engine.registered)
		this.closing ??= this.engine.adapter.close(this.engine.client)

		return this.closing
	}
}

@Module({})
export class DatabaseModule {
	static register<
		TResult extends SchemaResolverResult,
		TRelations extends RelationsResolverResult | undefined = undefined,
	>(
		options:
			| DatabaseModuleOptions<TResult, TRelations>
			| ((config: ConfigService) => DatabaseModuleOptions<TResult, TRelations>),
		...[registration]: DatabaseRegistrationArgs
	): DynamicModule {
		const providers = DatabaseModule._resolveProviders(
			options,
			registration?.tables ?? {},
		)

		// `providers` and `exports` are getters on purpose. Nest reads them when
		// it scans the module — after every file has been imported — while
		// `register()` may run earlier, from a module evaluated before the
		// domains whose `@InjectRepository` decorators name the tables. Reading
		// the requested names at scan time is what makes the order of imports
		// irrelevant.
		return Object.defineProperties(
			{
				global: true,
				module: DatabaseModule,
			} as DynamicModule,
			{
				exports: {
					enumerable: true,
					get: () => [
						DatabaseService,
						DATABASE_SERVICE,
						DATABASE_ADAPTER,
						I18nService,
						SeedService,
						...requestedRepositories().map(getRepositoryToken),
					],
				},
				providers: {
					enumerable: true,
					get: () => [
						...providers,
						...requestedRepositories().map(DatabaseModule._repositoryProvider),
					],
				},
			},
		)
	}

	/** One token per requested table, reading its entry out of the map. */
	private static _repositoryProvider(name: string): Provider {
		return {
			inject: [
				DATABASE_REPOSITORIES,
			],
			provide: getRepositoryToken(name),
			useFactory: (repositories: Map<string, object>) => {
				const repository = repositories.get(name)

				if (!repository) {
					throw new Error(
						`[DatabaseModule] @InjectRepository('${name}') names no table in the schema — known tables: ${[
							...repositories.keys(),
						].join(', ')}`,
					)
				}

				return repository
			},
		}
	}

	/**
	 * Builds every table's repository, once.
	 *
	 * A registration naming a table the schema does not declare is refused
	 * here: it is a typo or a table that moved, and either way the entity it
	 * names would silently never be built.
	 */
	private static _createRepositories(
		engine: ConnectedEngine,
		registrations: Record<string, TableRegistrationInput>,
		i18n: I18nRuntime,
	): Map<string, object> {
		const unknown = Object.keys(registrations).filter(
			(name) => !(name in engine.tables),
		)

		if (unknown.length > 0) {
			throw new Error(
				`[DatabaseModule] tables registered but not in the schema: ${unknown.join(', ')}`,
			)
		}

		return new Map(
			Object.entries(engine.tables).map(([tableName, table]) => [
				tableName,
				engine.adapter.createRepository({
					getClient: () => getCurrentTransaction() ?? engine.client,
					i18n,
					registration: registrations[tableName],
					registrations,
					table,
					tableName,
				}),
			]),
		)
	}

	private static async _createAdapter(
		options: DatabaseModuleOptions,
	): Promise<DatabaseAdapter> {
		// Indexing the record with a union gives a function whose parameter is the
		// intersection of every arm, which is `never`. The cast is confined to
		// this line; what protects the arms is the mapped type on ADAPTERS, where
		// each factory is still declared against its own options.
		const factory = ADAPTERS[options.adapter] as
			| ((options: DatabaseModuleOptions) => Promise<DatabaseAdapter>)
			| undefined

		if (!factory) {
			throw new Error(
				`[DatabaseModule] unknown adapter "${options.adapter}" — known adapters: ${Object.keys(ADAPTERS).join(', ')}`,
			)
		}

		return factory(options)
	}

	/**
	 * A provider of the app whose class has `token`'s name — the same class
	 * from a second installed copy of its package (a workspace that resolves
	 * the events package twice), which a lookup by class identity misses.
	 */
	private static _providedByName(
		modules: ModulesContainer,
		token: unknown,
	): unknown {
		const name = (
			token as {
				name?: unknown
			}
		)?.name

		if (typeof name !== 'string' || name === '') {
			return undefined
		}

		for (const module of modules.values()) {
			for (const [key, wrapper] of module.providers) {
				if (
					typeof key === 'function' &&
					key.name === name &&
					wrapper.instance
				) {
					return wrapper.instance
				}
			}
		}

		return undefined
	}

	private static _resolveOptions<
		TResult extends SchemaResolverResult,
		TRelations extends RelationsResolverResult | undefined,
	>(
		options:
			| DatabaseModuleOptions<TResult, TRelations>
			| ((config: ConfigService) => DatabaseModuleOptions<TResult, TRelations>),
		config?: ConfigService,
	): DatabaseModuleOptions<TResult, TRelations> {
		if (typeof options !== 'function') {
			return options
		}

		if (!config) {
			throw new Error(
				'[DatabaseModule] register((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
			)
		}

		return options(config)
	}

	private static _resolveProviders<
		TResult extends SchemaResolverResult,
		TRelations extends RelationsResolverResult | undefined,
	>(
		optionsOrFactory:
			| DatabaseModuleOptions<TResult, TRelations>
			| ((config: ConfigService) => DatabaseModuleOptions<TResult, TRelations>),
		registrations: Record<string, TableRegistrationInput>,
	): Provider[] {
		return [
			{
				inject: [
					{
						optional: true,
						token: ConfigService,
					},
				],
				provide: DATABASE_MODULE_OPTIONS,
				useFactory: (config?: ConfigService) =>
					DatabaseModule._resolveOptions(optionsOrFactory, config),
			},
			{
				inject: [
					DATABASE_MODULE_OPTIONS,
				],
				provide: DATABASE_ADAPTER,
				useFactory: (options: DatabaseModuleOptions) =>
					DatabaseModule._createAdapter(options),
			},
			{
				inject: [
					DATABASE_ADAPTER,
				],
				provide: DATABASE_ENGINE,
				useFactory: async (
					adapter: DatabaseAdapter,
				): Promise<ConnectedEngine> => {
					const { client, tables } = await adapter.initialize()
					const registered = {
						adapter,
						client,
					}

					registerEngine(registered)

					return {
						adapter,
						client,
						registered,
						tables,
					}
				},
			},
			{
				inject: [
					DATABASE_ENGINE,
				],
				provide: DatabaseService,
				useFactory: (engine: ConnectedEngine) =>
					new DatabaseService(engine.client, engine.tables),
			},
			{
				inject: [
					ModuleRef,
					ModulesContainer,
				],
				provide: DATABASE_I18N_RUNTIME,
				// The app's PublisherService, looked up on the first i18n write:
				// any module of the app may provide it.
				useFactory: (ref: ModuleRef, modules: ModulesContainer): I18nRuntime =>
					createI18nRuntime((token) => {
						try {
							return ref.get(token as never, {
								strict: false,
							})
						} catch {
							return DatabaseModule._providedByName(modules, token)
						}
					}),
			},
			{
				inject: [
					DATABASE_ENGINE,
					DATABASE_I18N_RUNTIME,
				],
				provide: DATABASE_REPOSITORIES,
				useFactory: (engine: ConnectedEngine, i18n: I18nRuntime) =>
					DatabaseModule._createRepositories(engine, registrations, i18n),
			},
			{
				inject: [
					DATABASE_ENGINE,
					DATABASE_I18N_RUNTIME,
				],
				provide: I18nService,
				useFactory: (engine: ConnectedEngine, i18n: I18nRuntime) =>
					new I18nService(
						() => getCurrentTransaction() ?? engine.client,
						engine.tables,
						registrations,
						i18n,
					),
			},
			{
				inject: [
					DATABASE_ENGINE,
				],
				provide: SeedService,
				useFactory: (engine: ConnectedEngine) =>
					new SeedService(
						() => getCurrentTransaction() ?? engine.client,
						engine.tables,
					),
			},
			{
				provide: DATABASE_SERVICE,
				useExisting: DatabaseService,
			},
			DatabaseLifecycle,
		]
	}
}
