import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { migratePostgres } from '@/migrate/postgres.migrate.js'

const SERVER =
	process.env.TEST_DATABASE_URL ??
	'postgres://postgres:postgres@localhost:5434/postgres'
const DATABASE = 'migrate_postgres_e2e'
const ENTRIES = [
	{
		breakpoints: true,
		idx: 0,
		tag: '0000_first',
		version: '7',
		when: 1000,
	},
	{
		breakpoints: true,
		idx: 1,
		tag: '0001_second',
		version: '7',
		when: 2000,
	},
]
const server = new pg.Client({
	connectionString: SERVER,
})
const url = Object.assign(new URL(SERVER), {
	pathname: `/${DATABASE}`,
}).toString()

let directory = ''

/** The journal drizzle-kit writes, up to the migration given. */
async function writeJournal(count: number): Promise<void> {
	await writeFile(
		path.join(directory, 'drizzle/meta/_journal.json'),
		JSON.stringify({
			dialect: 'postgresql',
			entries: ENTRIES.slice(0, count),
			version: '7',
		}),
	)
}

async function apply(): Promise<string[]> {
	return await migratePostgres({
		config: {
			dbCredentials: {
				url,
			},
			out: './drizzle',
		},
		directory,
	})
}

describe('migratePostgres', () => {
	beforeAll(async () => {
		await server.connect()
		directory = await mkdtemp(path.join(os.tmpdir(), 'migrate-postgres-'))
		await mkdir(path.join(directory, 'drizzle/meta'), {
			recursive: true,
		})
		await writeFile(
			path.join(directory, 'drizzle/0000_first.sql'),
			'create table first (id text);--> statement-breakpoint\ncreate table other (id text);',
		)
		await writeFile(
			path.join(directory, 'drizzle/0001_second.sql'),
			'create table second (id text);',
		)
	})

	beforeEach(async () => {
		await server.query(`drop database if exists ${DATABASE} with (force)`)
		await server.query(`create database ${DATABASE}`)
	})

	afterAll(async () => {
		await server.query(`drop database if exists ${DATABASE} with (force)`)
		await server.end()
		await rm(directory, {
			recursive: true,
		})
	})

	it('applies every file on an empty database, and none the second time', async () => {
		await writeJournal(2)

		expect(await apply()).toEqual([
			'0000_first',
			'0001_second',
		])
		expect(await apply()).toEqual([])
	})

	it("continues a database drizzle's own migrator left behind", async () => {
		const database = drizzle(url)

		await writeJournal(1)
		await migrate(database, {
			migrationsFolder: path.join(directory, 'drizzle'),
		})
		await writeJournal(2)

		expect(await apply()).toEqual([
			'0001_second',
		])

		const { rows } = await database.$client.query(
			'select created_at from drizzle.__drizzle_migrations order by id',
		)

		await database.$client.end()
		expect(rows.map((row) => Number(row.created_at))).toEqual([
			1000,
			2000,
		])
	})

	it('fails with the statement that failed, and records nothing of it', async () => {
		await writeJournal(2)
		await apply()

		const client = new pg.Client({
			connectionString: url,
		})

		await client.connect()
		await client.query(
			'delete from drizzle.__drizzle_migrations where created_at = 2000',
		)

		await expect(apply()).rejects.toThrow('create table second')

		const { rowCount } = await client.query(
			'select 1 from drizzle.__drizzle_migrations',
		)

		await client.end()
		expect(rowCount).toBe(1)
	})
})
