/**
 * What the `turystack-database` command runs, and the shape of
 * `dynamodb.config.ts`. An entry point of its own: an application never
 * migrates, so the root does not carry it.
 */
export {
	type DynamodbIndexDefinition,
	type DynamodbKeyAttribute,
	type DynamodbKeyType,
	type DynamodbMigrationConfig,
	type DynamodbTableDefinition,
	defineDynamodbMigration,
	dynamodbTablesOf,
} from '@/migrate/dynamodb.definition.js'
export {
	DYNAMODB_MANAGED_TAG,
	type DynamodbSyncOptions,
	type DynamodbSyncResult,
	syncDynamodbTables,
} from '@/migrate/dynamodb.sync.js'
export {
	migratePostgres,
	type PostgresMigrationConfig,
} from '@/migrate/postgres.migrate.js'
