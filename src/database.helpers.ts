import {
	recordDatabaseRelations,
	recordDatabaseTables,
} from '@/architecture.registry.js'

import type { MaterializeSchema } from '@/drizzle/schema-builder.drizzle.js'
import type {
	PgSchemaBuilder,
	RelationsHelpers,
	RelationsResolverResult,
	SchemaResolverResult,
} from '@/drizzle/schema-builder.types.drizzle.js'
import type { DynamoTableRegistration } from '@/dynamodb/dynamodb.repository.types.js'
import type {
	DynamoSchemaBuilder,
	DynamoSchemaResolverResult,
	MaterializeDynamoSchema,
} from '@/dynamodb/schema-builder.types.dynamodb.js'
import type { TableRegistration } from '@/repository/table-repository.types.js'

/**
 * Identity helper that preserves the inferred schema type of a resolver.
 * Use it in the domain lib that owns the database schema — annotating the
 * resolver with `DatabaseSchemaResolver` would widen the type and break
 * repository inference.
 *
 * @example
 * ```ts
 * export const databaseSchema = defineDatabaseSchema((schema) => ({
 *   users: schema.table({
 *     id: schema.id('usr'), // made by the repository on insert
 *     name: schema.text().notNull(),
 *   }),
 * }))
 * ```
 */
export function defineDatabaseSchema<TResult extends SchemaResolverResult>(
	resolver: (schema: PgSchemaBuilder) => TResult,
): (schema: PgSchemaBuilder) => TResult {
	return resolver
}

/**
 * Identity helper that types the `tables` parameter from a schema resolver
 * while preserving the inferred relations type.
 *
 * @example
 * ```ts
 * export const databaseRelations = defineDatabaseRelations(
 *   databaseSchema,
 *   (tables, { relations }) => ({
 *     usersRelations: relations(tables.users, ({ many }) => ({
 *       posts: many(tables.posts),
 *     })),
 *   }),
 * )
 * ```
 */
export function defineDatabaseRelations<
	TSchemaResolver extends (schema: PgSchemaBuilder) => SchemaResolverResult,
	TRelations extends RelationsResolverResult,
>(
	_schemaResolver: TSchemaResolver,
	resolver: (
		tables: MaterializeSchema<ReturnType<TSchemaResolver>>,
		helpers: RelationsHelpers,
	) => TRelations,
): (
	tables: MaterializeSchema<ReturnType<TSchemaResolver>>,
	helpers: RelationsHelpers,
) => TRelations {
	// For the architecture document; materialized only when it is asked.
	recordDatabaseRelations(_schemaResolver, resolver)
	return resolver
}

/**
 * The DynamoDB counterpart of {@link defineDatabaseSchema}.
 *
 * Separate rather than overloaded because the two builders have nothing in
 * common: one hands out column types, the other hands out attribute types plus
 * the key paths a read may take.
 *
 * @example
 * ```ts
 * export const databaseSchema = defineDynamoDatabaseSchema((t) => ({
 *   auditEvents: t.table({
 *     attributes: {
 *       occurredAt: t.string(),
 *       organizationId: t.string(),
 *     },
 *     key: { partition: 'organizationId', sort: 'occurredAt' },
 *   }),
 * }))
 * ```
 */
export function defineDynamoDatabaseSchema<
	TResult extends DynamoSchemaResolverResult,
>(
	resolver: (schema: DynamoSchemaBuilder) => TResult,
): (schema: DynamoSchemaBuilder) => TResult {
	return resolver
}

/** A key the schema does not declare is refused, not silently ignored. */
type OnlyKnown<TTables, TKnown> = TTables &
	Record<Exclude<keyof TTables, keyof TKnown>, never>

/**
 * Declares how a domain's tables are registered — the entity each one
 * hydrates into, and the soft-delete column.
 *
 * The schema is passed so the declaration is checked against it: a table the
 * schema does not have, a soft-delete column the table does not have, or an
 * entity whose constructor cannot take the table's row are compile errors
 * here, where they are written.
 *
 * The result goes to two places: `DatabaseModule.register(options, { tables })`
 * at runtime, and `DatabaseTableRegistry` in the types.
 *
 * @example
 * ```ts
 * export const orderTables = defineDatabaseTables(databaseSchema, {
 *   order: { entity: OrderEntity, softDelete: 'deleted_at' },
 *   order_item: { entity: OrderItemEntity },
 * })
 * ```
 */
export function defineDatabaseTables<
	TSchemaResolver extends (schema: PgSchemaBuilder) => SchemaResolverResult,
	const TTables extends {
		[K in keyof MaterializeSchema<
			ReturnType<TSchemaResolver>
		>]?: TableRegistration<MaterializeSchema<ReturnType<TSchemaResolver>>[K]>
	},
>(
	_schemaResolver: TSchemaResolver,
	tables: OnlyKnown<TTables, MaterializeSchema<ReturnType<TSchemaResolver>>>,
): TTables {
	// For the architecture document; materialized only when it is asked.
	recordDatabaseTables(_schemaResolver, tables)
	return tables
}

/** The DynamoDB counterpart of {@link defineDatabaseTables}: entity only. */
export function defineDynamoDatabaseTables<
	TSchemaResolver extends (
		schema: DynamoSchemaBuilder,
	) => DynamoSchemaResolverResult,
	const TTables extends {
		[K in keyof MaterializeDynamoSchema<
			ReturnType<TSchemaResolver>
		>]?: DynamoTableRegistration<
			MaterializeDynamoSchema<ReturnType<TSchemaResolver>>[K]
		>
	},
>(
	_schemaResolver: TSchemaResolver,
	tables: OnlyKnown<
		TTables,
		MaterializeDynamoSchema<ReturnType<TSchemaResolver>>
	>,
): TTables {
	return tables
}
