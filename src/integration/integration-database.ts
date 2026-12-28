import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { env as processEnvironment } from 'node:process'
import { parseEnv } from 'node:util'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'

/** The variable that names the Postgres server the database tests use. */
export const INTEGRATION_DATABASE_VARIABLE = 'TEST_DATABASE_URL'

/** The key the global setup provides the disposable database's URL under. */
export const INTEGRATION_DATABASE_PROVIDED_KEY = 'integrationDatabaseUrl'

const CONNECTION_TIMEOUT_MILLISECONDS = 3000
const NAME_LENGTH = 63

export type IntegrationDatabaseOptions = {
	/** The drizzle migrations folder (`packages/database/drizzle`), absolute or relative to the working directory. */
	migrationsFolder: string
	/** The `.env` read when the shell does not export the variable. */
	environmentFile?: string
	/** The environment, for a test of this setup. Default: the process's. */
	environment?: Record<string, string | undefined>
}

/** What a vitest global setup is handed: a way to pass values to the test files. */
export type IntegrationProject = {
	provide(key: string, value: unknown): void
}

/** The server URL, read from the shell first and the `.env` second. */
export function integrationServerUrl(
	options: Pick<IntegrationDatabaseOptions, 'environment' | 'environmentFile'>,
): string {
	const environment = options.environment ?? processEnvironment
	const fromShell = environment[INTEGRATION_DATABASE_VARIABLE]

	if (fromShell) {
		return fromShell
	}

	const file = options.environmentFile
	const fromFile =
		file && existsSync(file)
			? parseEnv(readFileSync(file, 'utf8'))[INTEGRATION_DATABASE_VARIABLE]
			: undefined

	if (!fromFile) {
		throw new Error(
			`${INTEGRATION_DATABASE_VARIABLE} is not set: the database tests need a Postgres server to create their database on. Add it to .env (see .env.example) or export it.`,
		)
	}

	return fromFile
}

/** The disposable database's name: the server URL's database, a suffix per run. */
export function disposableDatabaseName(serverUrl: string): string {
	const base =
		decodeURIComponent(new URL(serverUrl).pathname.replace(/^\//u, '')) ||
		'integration'
	const suffix = `_${randomBytes(4).toString('hex')}`

	return `${base.replace(/[^a-z0-9_]/giu, '_').slice(0, NAME_LENGTH - suffix.length)}${suffix}`.toLowerCase()
}

function withDatabase(serverUrl: string, database: string): string {
	const url = new URL(serverUrl)

	url.pathname = `/${database}`

	return url.toString()
}

/** Where a URL points, without its credentials — what an error may say. */
function addressOf(serverUrl: string): string {
	const url = new URL(serverUrl)

	return `${url.hostname}:${url.port || '5432'}`
}

async function onMaintenance<T>(
	serverUrl: string,
	work: (client: pg.Client) => Promise<T>,
): Promise<T> {
	const client = new pg.Client({
		connectionString: withDatabase(serverUrl, 'postgres'),
		connectionTimeoutMillis: CONNECTION_TIMEOUT_MILLISECONDS,
	})

	try {
		await client.connect()
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)

		throw new Error(
			`The database tests need Postgres, and ${addressOf(serverUrl)} is not answering (${reason}). Start the services with \`docker compose up --wait\` — the suite never skips a test for a missing database.`,
		)
	}

	try {
		return await work(client)
	} finally {
		await client.end()
	}
}

/**
 * The global setup of the database tests: a disposable database per run.
 *
 * `setup` connects to the server in `TEST_DATABASE_URL` — failing loud
 * when it does not answer, never skipping — creates a database of its own,
 * applies the project's migrations to it and provides its URL to the test
 * files (`integrationDatabaseUrl()`). `teardown` drops it. Nothing touches the
 * database the URL names, nor the development one.
 *
 * @example
 * ```ts
 * // vitest.integration.global.ts
 * export const { setup, teardown } = integrationDatabase({
 *   environmentFile: '../../.env',
 *   migrationsFolder: '../../packages/database/drizzle',
 * })
 * ```
 */
export function integrationDatabase(options: IntegrationDatabaseOptions): {
	setup(project: IntegrationProject): Promise<void>
	teardown(): Promise<void>
} {
	let created:
		| {
				database: string
				serverUrl: string
		  }
		| undefined

	return {
		async setup(project) {
			const serverUrl = integrationServerUrl(options)
			const migrationsFolder = path.resolve(options.migrationsFolder)
			const journal = path.join(migrationsFolder, 'meta', '_journal.json')

			if (!existsSync(journal)) {
				throw new Error(
					`No migrations in ${migrationsFolder}: the database tests apply the project's migrations — run \`pnpm database:generate\` first.`,
				)
			}

			const database = disposableDatabaseName(serverUrl)

			await onMaintenance(serverUrl, (client) =>
				client.query(`create database "${database}"`),
			)
			created = {
				database,
				serverUrl,
			}

			const url = withDatabase(serverUrl, database)
			const connection = drizzle(url, {
				casing: 'snake_case',
			})

			try {
				await migrate(connection, {
					migrationsFolder,
				})
			} finally {
				await connection.$client.end()
			}

			project.provide(INTEGRATION_DATABASE_PROVIDED_KEY, url)
		},
		async teardown() {
			if (!created) {
				return
			}

			const { database, serverUrl } = created

			created = undefined
			await onMaintenance(serverUrl, (client) =>
				client.query(`drop database if exists "${database}" with (force)`),
			)
		},
	}
}

/**
 * Empties every table of the database, keeping the schema: what runs between
 * two tests, so each one starts from nothing and seeds what it needs.
 */
export async function truncateDatabase(url: string): Promise<void> {
	const client = new pg.Client({
		connectionString: url,
	})

	await client.connect()

	try {
		const { rows } = await client.query<{
			tablename: string
		}>("select tablename from pg_tables where schemaname = 'public'")

		if (rows.length === 0) {
			return
		}

		const tables = rows.map((row) => `"public"."${row.tablename}"`).join(', ')

		await client.query(`truncate table ${tables} restart identity cascade`)
	} finally {
		await client.end()
	}
}

/**
 * A database of its own for one test file: a copy of the run's migrated
 * database (`create database … template …`), so files running side by side
 * never meet in the same rows. Returns its URL; `dropDatabase` removes it.
 */
export async function copyDatabase(templateUrl: string): Promise<string> {
	const template = decodeURIComponent(
		new URL(templateUrl).pathname.replace(/^\//u, ''),
	)
	const database = disposableDatabaseName(templateUrl)

	await onMaintenance(templateUrl, (client) =>
		client.query(`create database "${database}" template "${template}"`),
	)

	return withDatabase(templateUrl, database)
}

/** Drops a database `copyDatabase` made, closing whatever still holds it. */
export async function dropDatabase(url: string): Promise<void> {
	const database = decodeURIComponent(new URL(url).pathname.replace(/^\//u, ''))

	await onMaintenance(url, (client) =>
		client.query(`drop database if exists "${database}" with (force)`),
	)
}
