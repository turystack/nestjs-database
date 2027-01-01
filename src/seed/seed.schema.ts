import type { createSchemaBuilder } from '@/drizzle/schema-builder.drizzle.js'

type SchemaBuilder = ReturnType<typeof createSchemaBuilder>

/** The table `SeedService` keeps what it applied in. */
export const APPLIED_SEED_TABLE = 'applied_seed'

/**
 * What each seed last applied, as a table of the project's schema. The project
 * owns it: spread it into `defineDatabaseSchema`, and its migrations create it
 * like any other table.
 *
 * - `seed_key` — the seed's key, `platform_plan:provider`.
 * - `fingerprint` — the SHA-256 of the content applied.
 * - `applied_at` — when it was applied, by the database's clock.
 *
 * @example
 * ```ts
 * export const databaseSchema = defineDatabaseSchema((schema) => ({
 *   user: schema.table({ … }),
 *   ...seedTables(schema),
 * }))
 * ```
 */
export function seedTables(schema: SchemaBuilder) {
	return {
		applied_seed: schema.table({
			applied_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			fingerprint: schema.text().notNull(),
			seed_key: schema.text().primaryKey(),
		}),
	}
}
