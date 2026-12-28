import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { generateId } from '@turystack/fields/id'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	copyDatabase,
	dropDatabase,
	integrationDatabase,
	truncateDatabase,
} from '@/integration/integration-database.js'

const SERVER = process.env.TEST_DATABASE_URL ?? ''

function migrationsFolder(): string {
	const folder = path.join(
		mkdtempSync(path.join(tmpdir(), 'drizzle-')),
		'drizzle',
	)

	mkdirSync(path.join(folder, 'meta'), {
		recursive: true,
	})
	writeFileSync(
		path.join(folder, 'meta', '_journal.json'),
		JSON.stringify({
			dialect: 'postgresql',
			entries: [
				{
					breakpoints: true,
					idx: 0,
					tag: '0000_first',
					version: '7',
					when: 1_700_000_000_000,
				},
			],
			version: '7',
		}),
	)
	writeFileSync(
		path.join(folder, '0000_first.sql'),
		'create table "workspace" ("workspace_id" text COLLATE "C" primary key, "name" text not null);',
	)

	return folder
}

async function databases(): Promise<string[]> {
	const client = new pg.Client({
		connectionString: SERVER,
	})

	await client.connect()

	try {
		const { rows } = await client.query<{
			datname: string
		}>('select datname from pg_database')

		return rows.map((row) => row.datname)
	} finally {
		await client.end()
	}
}

describe('integrationDatabase, against a real server', () => {
	const provided = new Map<string, unknown>()
	const lifecycle = integrationDatabase({
		environment: {
			TEST_DATABASE_URL: SERVER,
		},
		migrationsFolder: migrationsFolder(),
	})

	beforeAll(async () => {
		if (!SERVER) {
			throw new Error(
				'TEST_DATABASE_URL is not set: these Integration Tests run against a real Postgres (pnpm services:up). They never skip.',
			)
		}

		await lifecycle.setup({
			provide: (key, value) => provided.set(key, value),
		})
	})

	afterAll(async () => {
		await lifecycle.teardown()
	})

	it('creates a database of its own, migrated, and provides its URL', async () => {
		const url = String(provided.get('integrationDatabaseUrl'))
		const name = new URL(url).pathname.slice(1)
		const client = new pg.Client({
			connectionString: url,
		})

		expect(name).toMatch(/^turystack_test_[a-f0-9]{8}$/u)
		expect(await databases()).toContain(name)

		await client.connect()
		await client.query(
			`insert into workspace (workspace_id, name) values ('${generateId('wks')}', 'Main')`,
		)
		await truncateDatabase(url)

		const { rows } = await client.query(
			'select count(*)::int as rows from workspace',
		)

		await client.end()
		expect(rows).toEqual([
			{
				rows: 0,
			},
		])
	})

	it('copies the migrated database for one file, and drops only the copy', async () => {
		const url = String(provided.get('integrationDatabaseUrl'))
		const copyUrl = await copyDatabase(url)
		const copyName = new URL(copyUrl).pathname.slice(1)
		const client = new pg.Client({
			connectionString: copyUrl,
		})

		expect(copyName).not.toBe(new URL(url).pathname.slice(1))

		await client.connect()
		const { rows } = await client.query(
			"select to_regclass('public.workspace')::text as workspace",
		)
		await client.end()
		expect(rows).toEqual([
			{
				workspace: 'workspace',
			},
		])

		await dropDatabase(copyUrl)

		const names = await databases()
		expect(names).not.toContain(copyName)
		expect(names).toContain(new URL(url).pathname.slice(1))
	})

	it('has nothing to empty in a database with no table', async () => {
		const url = await copyDatabase(
			Object.assign(new URL(SERVER), {
				pathname: '/template0',
			}).toString(),
		)

		await expect(truncateDatabase(url)).resolves.toBeUndefined()
		await dropDatabase(url)
	})

	it('drops the database at teardown', async () => {
		const url = String(provided.get('integrationDatabaseUrl'))
		const name = new URL(url).pathname.slice(1)

		await lifecycle.teardown()

		expect(await databases()).not.toContain(name)
		// The run's own afterAll: nothing is left to drop.
		await expect(lifecycle.teardown()).resolves.toBeUndefined()
	})
})
