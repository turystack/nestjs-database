/**
 * What `defineDatabaseTables` and `defineDatabaseRelations` leave for the
 * architecture document. Drizzle-free, because the helpers live in the
 * package barrel: only the resolvers and the registrations are kept here,
 * and `@turystack/nestjs-database/architecture` materializes them into
 * plain data when it is asked — nothing runs at boot.
 *
 * On `globalThis` under a `Symbol.for` key: the collector may import a
 * second copy of this package, and it must read what the app's copy wrote.
 */

export type ArchitectureSchemaResolver = (...args: never[]) => unknown

export type ArchitectureRelationsResolver = (...args: never[]) => unknown

export type DatabaseArchitectureRegistration = {
	/** The entity class's name, when the table hydrates into one. */
	entity?: string
	softDelete?: string
}

export type DatabaseArchitectureSchema = {
	relations: ArchitectureRelationsResolver[]
	tables: Map<string, DatabaseArchitectureRegistration>
}

export type DatabaseArchitectureRegistry = {
	/** Every schema some declaration named, with what was declared about it. */
	schemas: Map<ArchitectureSchemaResolver, DatabaseArchitectureSchema>
}

const REGISTRY = Symbol.for('@turystack/nestjs-database:architecture')

export function databaseArchitectureRegistry(): DatabaseArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		DatabaseArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {
		schemas: new Map(),
	}
	return scope[REGISTRY]
}

function entryOf(
	schema: ArchitectureSchemaResolver,
): DatabaseArchitectureSchema {
	const { schemas } = databaseArchitectureRegistry()
	const entry: DatabaseArchitectureSchema = schemas.get(schema) ?? {
		relations: [],
		tables: new Map(),
	}
	schemas.set(schema, entry)
	return entry
}

/** Records a `defineDatabaseTables`. Never throws. */
export function recordDatabaseTables(
	schema: unknown,
	tables: Record<string, unknown>,
): void {
	try {
		if (typeof schema !== 'function') {
			return
		}
		const entry = entryOf(schema as ArchitectureSchemaResolver)
		for (const [name, registration] of Object.entries(tables)) {
			const value = (registration ?? {}) as {
				entity?: {
					name?: unknown
				}
				softDelete?: unknown
			}
			entry.tables.set(name, {
				...(typeof value.entity?.name === 'string' &&
					value.entity.name !== '' && {
						entity: value.entity.name,
					}),
				...(typeof value.softDelete === 'string' && {
					softDelete: value.softDelete,
				}),
			})
		}
	} catch {
		// The declaration is still returned; only the summary is lost.
	}
}

/** Records a `defineDatabaseRelations`. Never throws. */
export function recordDatabaseRelations(
	schema: unknown,
	relations: unknown,
): void {
	try {
		if (typeof schema !== 'function' || typeof relations !== 'function') {
			return
		}
		const entry = entryOf(schema as ArchitectureSchemaResolver)
		if (!entry.relations.includes(relations as ArchitectureRelationsResolver)) {
			entry.relations.push(relations as ArchitectureRelationsResolver)
		}
	} catch {
		// As above.
	}
}
