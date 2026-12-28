import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import type { DynamodbMigrationConfig } from '@/migrate/dynamodb.definition.js'
import { syncDynamodbTables } from '@/migrate/dynamodb.sync.js'
import type { PostgresMigrationConfig } from '@/migrate/postgres.migrate.js'
import { migratePostgres } from '@/migrate/postgres.migrate.js'

const USAGE = `Usage: turystack-database <command> [--config <file>]

  postgres             apply the generated SQL files the database does not have
                       (reads drizzle.config.ts)
  dynamodb [--dry-run] bring the DynamoDB tables to their definitions
                       (reads dynamodb.config.ts)`

/** The emulator checks no signature, and holds nothing of an account. */
const LOCAL_CREDENTIALS = {
	accessKeyId: 'test',
	secretAccessKey: 'test',
}

async function readConfig<TConfig>(file: string): Promise<TConfig> {
	const loaded = (await import(pathToFileURL(file).href)) as {
		default: TConfig
	}

	return loaded.default
}

async function runPostgres(
	file: string,
	log: (line: string) => void,
): Promise<void> {
	const applied = await migratePostgres({
		config: await readConfig<PostgresMigrationConfig>(file),
		directory: path.dirname(file),
		log,
	})

	log(
		applied.length > 0
			? `postgres: ${applied.length} migration(s) applied`
			: 'postgres: up to date',
	)
}

async function runDynamodb(
	file: string,
	dryRun: boolean,
	log: (line: string) => void,
): Promise<void> {
	const config = await readConfig<DynamodbMigrationConfig>(file)
	const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb')
	const client = new DynamoDBClient({
		...(config.endpoint
			? {
					credentials: LOCAL_CREDENTIALS,
					endpoint: config.endpoint,
				}
			: {}),
		...(config.region
			? {
					region: config.region,
				}
			: {}),
	})
	const { changes } = await syncDynamodbTables({
		client,
		dryRun,
		log,
		tablePrefix: config.tablePrefix,
		tables: config.tables,
		tags: config.tags,
	})

	log(
		changes.length > 0
			? `dynamodb: ${changes.length} change(s) ${dryRun ? 'planned, none made' : 'made'}`
			: 'dynamodb: up to date',
	)
}

/** One run of the command: its exit code. */
export async function runMigrateCli(
	args: readonly string[],
	context: {
		directory: string
		log: (line: string) => void
	},
): Promise<number> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		args: [
			...args,
		],
		options: {
			config: {
				type: 'string',
			},
			'dry-run': {
				type: 'boolean',
			},
		},
	})
	const [command, ...rest] = positionals
	const isDryRun = values['dry-run'] ?? false
	const isValid =
		rest.length === 0 &&
		(command === 'dynamodb' || (command === 'postgres' && !isDryRun))

	if (!isValid) {
		context.log(USAGE)

		return 1
	}

	const file = path.resolve(
		context.directory,
		values.config ??
			(command === 'postgres' ? 'drizzle.config.ts' : 'dynamodb.config.ts'),
	)

	if (command === 'postgres') {
		await runPostgres(file, context.log)
	} else {
		await runDynamodb(file, isDryRun, context.log)
	}

	return 0
}
