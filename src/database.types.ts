import type { Table } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { RelationalQueryBuilder } from 'drizzle-orm/pg-core/query-builders/query'

import type { TableRegistrationInput } from '@/database.adapter.interface.js'

import type {
	MaterializeSchema,
	MaterializeSchemaWithRelations,
} from '@/drizzle/schema-builder.drizzle.js'
import type {
	PgSchemaBuilder,
	RelationsHelpers,
	RelationsResolverResult,
	SchemaResolverResult,
} from '@/drizzle/schema-builder.types.drizzle.js'
import type { DynamoRepositoryFor } from '@/dynamodb/dynamodb.repository.types.js'
import type {
	DynamoSchemaBuilder,
	DynamoSchemaResolverResult,
	DynamoTable,
	MaterializeDynamoSchema,
} from '@/dynamodb/schema-builder.types.dynamodb.js'
import type {
	FullTableRepository,
	TablesByName,
	WithConfig,
} from '@/repository/table-repository.types.js'

export type DatabaseOptions = {
	url: string
}

/** Every engine this module can talk to. */
export type DatabaseAdapterName = 'dynamodb' | 'postgresql'

/** Connection details for the DynamoDB engine. */
export type DynamodbOptions = {
	credentials?: {
		accessKeyId: string
		secretAccessKey: string
	}
	/** Points at DynamoDB Local in tests. */
	endpoint?: string
	region: string
	/** Prepended to every table name, so one account can hold many environments. */
	tablePrefix?: string
}

/** SQL isolation levels. An engine without them refuses the option. */
export type IsolationLevel =
	| 'read uncommitted'
	| 'read committed'
	| 'repeatable read'
	| 'serializable'

/** What `@Transactional` passes down to the engine's transaction strategy. */
export type TransactionOptions = {
	isolationLevel?: IsolationLevel
}

/**
 * Options for {@link DatabaseModule.register} with the PostgreSQL engine.
 * The `schemaResolver` receives a typed schema builder with all column
 * helpers for PostgreSQL — no separate drizzle import needed.
 * The optional `relationsResolver` receives the materialized tables and
 * a `{ relations }` helper to define relations between tables.
 */
export type PostgresqlModuleOptions<
	TResult extends SchemaResolverResult = SchemaResolverResult,
	TRelations extends RelationsResolverResult | undefined = undefined,
> = {
	adapter: 'postgresql'
	postgresql: DatabaseOptions
	schemaResolver: (schema: PgSchemaBuilder) => TResult
	relationsResolver?: (
		tables: MaterializeSchema<TResult>,
		helpers: RelationsHelpers,
	) => TRelations & RelationsResolverResult
}

/**
 * Options for {@link DatabaseModule.register}.
 *
 * A union discriminated on `adapter`: each engine brings its own config block
 * and its own schema builder, so choosing one and passing the other's schema
 * does not compile.
 */
export type DynamodbModuleOptions<
	TResult extends DynamoSchemaResolverResult = DynamoSchemaResolverResult,
> = {
	adapter: 'dynamodb'
	dynamodb: DynamodbOptions
	schemaResolver: (schema: DynamoSchemaBuilder) => TResult
}

export type DatabaseModuleOptions<
	TResult extends SchemaResolverResult = SchemaResolverResult,
	TRelations extends RelationsResolverResult | undefined = undefined,
> = DynamodbModuleOptions | PostgresqlModuleOptions<TResult, TRelations>

/**
 * Type registry for module augmentation.
 * Augment this interface via `declare module` to provide concrete types
 * for the drizzle database instance and schema used by `DatabaseService`.
 *
 * @example
 * ```ts
 * import type { InferDatabaseConfig } from '@turystack/nestjs-database'
 * import type { databaseSchema, databaseRelations } from './database.schema.js'
 *
 * declare module '@turystack/nestjs-database' {
 *   interface DatabaseServiceRegistry
 *     extends InferDatabaseConfig<
 *       ReturnType<typeof databaseSchema>,
 *       ReturnType<typeof databaseRelations>
 *     > {}
 * }
 * ```
 */
export interface DatabaseServiceRegistry {}

/** Resolves to the augmented `raw` database type, or `unknown` when the registry is not augmented. */
export type ResolvedDatabase = DatabaseServiceRegistry extends {
	raw: infer TDatabase
}
	? TDatabase
	: unknown

/**
 * Per-table registrations — entity and soft delete — for module augmentation.
 *
 * Separate from {@link DatabaseServiceRegistry} because the two have different
 * owners. The schema is one declaration in the database package; an entity
 * belongs to the domain that owns its table, and the database package
 * importing every domain's entity would make the two depend on each other.
 * So each domain augments this interface for its own tables, and the
 * declarations merge.
 *
 * @example
 * ```ts
 * export const orderTables = defineDatabaseTables(databaseSchema, {
 *   order: { entity: OrderEntity, softDelete: 'deleted_at' },
 * })
 *
 * declare module '@turystack/nestjs-database' {
 *   interface DatabaseTableRegistry extends InferDatabaseTables<typeof orderTables> {}
 * }
 * ```
 */
export interface DatabaseTableRegistry {}

/** Turns a `defineDatabaseTables` result into a registry augmentation. */
export type InferDatabaseTables<TTables extends Record<string, unknown>> = {
	[K in keyof TTables]: TTables[K]
}

/** The table names a registry's schema declares; any string without one. */
export type RepositoryNameOf<TRegistry> = TRegistry extends {
	schema: infer TSchema
}
	? keyof TSchema & string
	: string

/** The table names the schema declares; any string before augmentation. */
export type RepositoryName = RepositoryNameOf<DatabaseServiceRegistry>

type RegistrationOf<TTables, TName extends string> = TName extends keyof TTables
	? TTables[TName]
	: undefined

/**
 * The repository of one table, from a registry and a table registration map.
 *
 * Which repository depends on the engine the registry was augmented with: a
 * DynamoDB schema resolves to the narrower surface, so a call the engine cannot
 * serve is a type error in the app rather than a scan in production.
 *
 * Parameterised so it can be checked against a registry that is not the
 * global one; applications name {@link Repository} instead.
 */
export type RepositoryFor<
	TRegistry,
	TTables,
	TName extends string,
> = TRegistry extends {
	schema: infer TSchema extends Record<string, DynamoTable>
}
	? TName extends keyof TSchema
		? DynamoRepositoryFor<TSchema[TName], RegistrationOf<TTables, TName>>
		: never
	: TRegistry extends {
				raw: infer TDatabase
				schema: infer TSchema extends Record<string, Table>
			}
		? TName extends keyof TSchema
			? FullTableRepository<
					TDatabase,
					TName,
					TSchema[TName],
					RegistrationOf<TTables, TName>,
					TTables
				>
			: never
		: never

/**
 * The repository `@InjectRepository(name)` hands out.
 *
 * Derived from the schema and the table's registration, never written out:
 * `Repository<'order'>` returns `OrderEntity` once `order` registered it,
 * and loses `deleteById` once it soft deletes.
 */
export type Repository<TName extends RepositoryName> = RepositoryFor<
	DatabaseServiceRegistry,
	DatabaseTableRegistry,
	TName
>

/**
 * The `with` block a relational read of one table accepts, from a registry.
 *
 * Parameterised so it can be checked against a registry that is not the
 * global one; applications name {@link RepositoryWith} instead.
 */
export type RepositoryWithFor<
	TRegistry,
	TName extends string,
	TTables = {},
> = TRegistry extends {
	raw: infer TDatabase
}
	? TDatabase extends {
			query: infer TQuery
		}
		? TName extends keyof TQuery
			? TQuery[TName] extends RelationalQueryBuilder<
					infer TSchema,
					infer TFields
				>
				? WithConfig<TSchema, TFields, TTables>
				: never
			: never
		: never
	: never

/**
 * The `with` block `findFirst`, `findMany` and `findPage` of one table accept:
 * which relations it may name, and which columns each may load.
 *
 * A relations constant declares it with `satisfies`, so a renamed relation or
 * column fails the build where the constant is written, not in the read that
 * spreads it.
 *
 * @example
 * ```ts
 * export const ORDER_RELATIONS = {
 *   items: { columns: { sku: true } },
 * } as const satisfies RepositoryWith<'order'>
 * ```
 */
export type RepositoryWith<TName extends RepositoryName> = RepositoryWithFor<
	DatabaseServiceRegistry,
	TName,
	TablesByName
>

/**
 * The second argument of `DatabaseModule.register`.
 *
 * Typed by {@link DatabaseTableRegistry} once a domain augments it, so what
 * the app passes at runtime and what the types promise cannot drift: leaving
 * out a registered table, or naming another entity, does not compile.
 */
export type DatabaseRegistration = {
	tables: keyof DatabaseTableRegistry extends never
		? Record<string, TableRegistrationInput>
		: DatabaseTableRegistry
}

/** Optional until a table is registered in the types, required after. */
export type DatabaseRegistrationArgs = keyof DatabaseTableRegistry extends never
	? [
			registration?: DatabaseRegistration,
		]
	: [
			registration: DatabaseRegistration,
		]

/**
 * Registry augmentation payload for a DynamoDB app.
 *
 * There is no `raw` worth exposing: the engine's client is a command bus, not a
 * query builder, and handing it out would invite the scans this adapter exists
 * to prevent.
 */
export type InferDynamoDatabaseConfig<
	TSchemaResult extends DynamoSchemaResolverResult,
> = {
	schema: MaterializeDynamoSchema<TSchemaResult>
}

/**
 * Infers the fully-typed drizzle database instance from a schema and optional relations.
 */
export type InferDatabase<
	TSchema extends SchemaResolverResult,
	TRelations extends RelationsResolverResult | undefined = undefined,
> = NodePgDatabase<MaterializeSchemaWithRelations<TSchema, TRelations>>

/**
 * Convenience type for augmenting `DatabaseServiceRegistry` in a single declaration.
 * Provides both `raw` (drizzle client typed with tables + relations) and
 * `schema` (materialized tables only, for repository inference).
 *
 * @example
 * ```ts
 * declare module '@turystack/nestjs-database' {
 *   interface DatabaseServiceRegistry
 *     extends InferDatabaseConfig<
 *       ReturnType<typeof databaseSchema>,
 *       ReturnType<typeof databaseRelations>
 *     > {}
 * }
 * ```
 */
export type InferDatabaseConfig<
	TSchemaResult extends SchemaResolverResult,
	TRelationsResult extends RelationsResolverResult | undefined = undefined,
> = {
	raw: InferDatabase<TSchemaResult, TRelationsResult>
	schema: MaterializeSchema<TSchemaResult>
}

export type DatabaseSchemaResolver = (
	schema: PgSchemaBuilder,
) => SchemaResolverResult

export type DatabaseRelationsResolver<
	TSchemaResult extends SchemaResolverResult,
> = (
	tables: MaterializeSchema<TSchemaResult>,
	helpers: RelationsHelpers,
) => RelationsResolverResult
