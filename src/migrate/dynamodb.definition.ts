import {
	createDynamoSchemaBuilder,
	materializeDynamoSchema,
} from '@/dynamodb/schema-builder.dynamodb.js'
import type {
	AnyDynamoTableDefinition,
	DynamoSchemaBuilder,
	DynamoSchemaResolverResult,
} from '@/dynamodb/schema-builder.types.dynamodb.js'

export type DynamodbKeyType = 'binary' | 'number' | 'string'

/** An attribute of a key: its name, a string unless `type` says otherwise. */
export type DynamodbKeyAttribute =
	| string
	| {
			name: string
			type: DynamodbKeyType
	  }

export type DynamodbIndexDefinition = {
	partitionKey: DynamodbKeyAttribute
	sortKey?: DynamodbKeyAttribute
}

/**
 * A DynamoDB table as the sync brings it to: the shape a library exports
 * (`IDEMPOTENCY_TABLE` of `@turystack/nestjs-idempotency/table`), or what
 * {@link dynamodbTablesOf} reads from a database schema.
 */
export type DynamodbTableDefinition = DynamodbIndexDefinition & {
	/** On demand is the only mode the sync writes. */
	billingMode?: 'PAY_PER_REQUEST'
	/** Global secondary indexes, by name; each one projects every attribute. */
	indexes?: Readonly<Record<string, DynamodbIndexDefinition>>
	/** The name, without the environment's prefix. */
	name: string
	/** Turned on when declared; never turned off, which would drop the backups. */
	pointInTimeRecovery?: true
	/** The Number attribute, epoch seconds, an item expires at. */
	ttlAttribute?: string
}

export type DynamodbMigrationConfig = {
	/** The local emulator's endpoint, answered with test credentials. Absent on a stage. */
	endpoint?: string
	/** The environment's credentials chain and region when absent. */
	region?: string
	/** `dev-acme-`: every table of the environment starts with it. */
	tablePrefix: string
	tables: readonly DynamodbTableDefinition[]
	/** Written on the tables the sync creates. */
	tags?: Readonly<Record<string, string>>
}

/** The default export of `dynamodb.config.ts`. */
export function defineDynamodbMigration(
	config: DynamodbMigrationConfig,
): DynamodbMigrationConfig {
	return config
}

/** The tables of a schema written with `defineDynamoDatabaseSchema`. */
export function dynamodbTablesOf(
	databaseSchema: (schema: DynamoSchemaBuilder) => DynamoSchemaResolverResult,
): DynamodbTableDefinition[] {
	const tables = materializeDynamoSchema(
		databaseSchema(createDynamoSchemaBuilder()),
	) as Record<string, AnyDynamoTableDefinition>

	return Object.entries(tables).map(([name, table]) => {
		const keyAttribute = (attribute: string) => ({
			name: attribute,
			type: table.attributes[attribute]?.__type as DynamodbKeyType,
		})
		const keyOf = (key: {
			partition: string
			sort?: string
		}): DynamodbIndexDefinition => ({
			partitionKey: keyAttribute(key.partition),
			...(key.sort
				? {
						sortKey: keyAttribute(key.sort),
					}
				: {}),
		})

		return {
			...keyOf(table.key),
			indexes: Object.fromEntries(
				Object.entries(table.indexes ?? {}).map(([index, key]) => [
					index,
					keyOf(key),
				]),
			),
			name,
		}
	})
}
