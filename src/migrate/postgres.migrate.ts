import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** The part of `drizzle.config.ts` a migration needs. */
export type PostgresMigrationConfig = {
	dbCredentials: {
		url: string
	}
	/** drizzle-kit's own names when absent: `drizzle.__drizzle_migrations`. */
	migrations?: {
		schema?: string
		table?: string
	}
	/** The folder of the generated SQL files, from `directory`. */
	out?: string
}

/**
 * Applies the generated SQL files that the database does not have yet, as
 * `drizzle-kit migrate` does: the same migrator over the same journal table,
 * so a database it migrated before continues from where it is.
 *
 * Answers the files it applied.
 */
export async function migratePostgres(options: {
	config: PostgresMigrationConfig
	/** What `config.out` is relative to. */
	directory: string
	log?: (line: string) => void
}): Promise<string[]> {
	const { config, directory, log = () => {} } = options
	const { default: pg } = await import('pg')
	const { drizzle } = await import('drizzle-orm/node-postgres')
	const { migrate } = await import('drizzle-orm/node-postgres/migrator')
	const migrationsFolder = path.resolve(directory, config.out ?? 'drizzle')
	const migrationsSchema = config.migrations?.schema ?? 'drizzle'
	const migrationsTable = config.migrations?.table ?? '__drizzle_migrations'
	const journalTable = `${pg.escapeIdentifier(migrationsSchema)}.${pg.escapeIdentifier(migrationsTable)}`
	const journal = JSON.parse(
		await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
	) as {
		entries: {
			tag: string
			when: number
		}[]
	}
	const client = new pg.Client({
		connectionString: config.dbCredentials.url,
	})

	await client.connect()

	try {
		const found = await client.query('select to_regclass($1) as journal', [
			journalTable,
		])
		const last = found.rows[0].journal
			? await client.query(
					`select max(created_at) as applied_at from ${journalTable}`,
				)
			: undefined
		const appliedAt = Number(last?.rows[0].applied_at ?? 0)

		await migrate(drizzle(client), {
			migrationsFolder,
			migrationsSchema,
			migrationsTable,
		})

		const applied = journal.entries
			.filter((entry) => entry.when > appliedAt)
			.map((entry) => entry.tag)

		for (const tag of applied) {
			log(`applied ${tag}`)
		}

		return applied
	} finally {
		await client.end()
	}
}
