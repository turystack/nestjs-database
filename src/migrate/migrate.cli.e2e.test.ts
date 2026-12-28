import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { runMigrateCli } from '@/migrate/migrate.cli.js'

/** Local services only, with dummy credentials: never AWS. */
const DYNAMODB = process.env.TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:8100'
const SERVER =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'
const LOOPBACK = new Set([
	'localhost',
	'127.0.0.1',
	'[::1]',
])

if (!LOOPBACK.has(new URL(DYNAMODB).hostname)) {
	throw new Error(
		`[e2e] refusing ${DYNAMODB}: this suite creates and deletes tables, and only runs against a local endpoint`,
	)
}

const DATABASE = 'migrate_cli_e2e'
const TABLE_PREFIX = `migrate-cli-${process.pid}-`
const server = new pg.Client({
	connectionString: SERVER,
})

let directory = ''

async function run(...args: string[]) {
	const lines: string[] = []
	const code = await runMigrateCli(args, {
		directory,
		log: (line) => lines.push(line),
	})

	return {
		code,
		lines,
	}
}

/** The bin, as the shell runs it: its output and exit code. */
async function runBin(...args: string[]) {
	const { argv } = process
	const output = vi.spyOn(console, 'log').mockReturnValue()
	const errors = vi.spyOn(console, 'error').mockReturnValue()

	process.argv = [
		'node',
		'turystack-database',
		...args,
	]
	vi.spyOn(process, 'cwd').mockReturnValue(directory)
	process.exitCode = undefined

	try {
		vi.resetModules()
		await import('@/migrate/migrate.bin.js')
		await vi.waitUntil(() => process.exitCode !== undefined, {
			timeout: 20_000,
		})

		return {
			code: process.exitCode,
			errors: errors.mock.calls.flat(),
			output: output.mock.calls.flat(),
		}
	} finally {
		process.argv = argv
		process.exitCode = undefined
		vi.restoreAllMocks()
	}
}

async function writeMigrations(folder: string, statement: string) {
	await mkdir(path.join(directory, folder, 'meta'), {
		recursive: true,
	})
	await writeFile(path.join(directory, folder, '0000_first.sql'), statement)
	await writeFile(
		path.join(directory, folder, 'meta/_journal.json'),
		JSON.stringify({
			dialect: 'postgresql',
			entries: [
				{
					breakpoints: true,
					idx: 0,
					tag: '0000_first',
					version: '7',
					when: 1000,
				},
			],
			version: '7',
		}),
	)

	const url = Object.assign(new URL(SERVER), {
		pathname: `/${DATABASE}`,
	}).toString()

	await writeFile(
		path.join(directory, `${folder}.mjs`),
		`export default ${JSON.stringify({
			dbCredentials: {
				url,
			},
			migrations: {
				table: folder,
			},
			out: folder,
		})}`,
	)
}

beforeAll(async () => {
	directory = await mkdtemp(path.join(os.tmpdir(), 'migrate-cli-'))
	await server.connect()
	await server.query(`drop database if exists ${DATABASE} with (force)`)
	await server.query(`create database ${DATABASE}`)
	await writeMigrations('good', 'create table first (id text);')
	await writeMigrations('broken', 'alter table missing add column id text;')
	await writeFile(
		path.join(directory, 'tables.mjs'),
		`export default ${JSON.stringify({
			endpoint: DYNAMODB,
			region: 'us-east-1',
			tablePrefix: TABLE_PREFIX,
			tables: [
				{
					name: 'keys',
					partitionKey: 'pk',
				},
			],
		})}`,
	)
})

afterAll(async () => {
	const client = new DynamoDBClient({
		credentials: {
			accessKeyId: 'test',
			secretAccessKey: 'test',
		},
		endpoint: DYNAMODB,
		region: 'us-east-1',
	})

	await client.send(
		new DeleteTableCommand({
			TableName: `${TABLE_PREFIX}keys`,
		}),
	)
	client.destroy()
	await server.query(`drop database if exists ${DATABASE} with (force)`)
	await server.end()
	await rm(directory, {
		recursive: true,
	})
})

describe('turystack-database, against real services', () => {
	it('applies the SQL files once, and says when there is none left', async () => {
		await expect(run('postgres', '--config', 'good.mjs')).resolves.toEqual({
			code: 0,
			lines: [
				'applied 0000_first',
				'postgres: 1 migration(s) applied',
			],
		})
		await expect(run('postgres', '--config', 'good.mjs')).resolves.toEqual({
			code: 0,
			lines: [
				'postgres: up to date',
			],
		})
	})

	it('creates the DynamoDB tables once', async () => {
		const first = await run('dynamodb', '--config', 'tables.mjs')

		expect(first.code).toBe(0)
		expect(first.lines.at(-1)).toMatch(/^dynamodb: \d+ change\(s\) made$/u)
		await expect(run('dynamodb', '--config', 'tables.mjs')).resolves.toEqual({
			code: 0,
			lines: [
				'dynamodb: up to date',
			],
		})
	})
})

describe('the turystack-database bin', () => {
	it('exits with the code of the command, and prints its lines', async () => {
		const { code, errors, output } = await runBin('redis')

		expect(code).toBe(1)
		expect(output[0]).toContain('Usage: turystack-database <command>')
		expect(errors).toEqual([])
	})

	it('says which statement failed and why Postgres refused it', async () => {
		const { code, errors } = await runBin('postgres', '--config', 'broken.mjs')

		expect(code).toBe(1)
		expect(errors).toEqual([
			expect.stringContaining('alter table missing'),
			'relation "missing" does not exist',
		])
	})

	it('prints what a config threw, even when it is not an error', async () => {
		await writeFile(
			path.join(directory, 'thrown.mjs'),
			"throw 'DATABASE_URL is not set'",
		)

		await expect(runBin('dynamodb', '--config', 'thrown.mjs')).resolves.toEqual(
			{
				code: 1,
				errors: [
					'DATABASE_URL is not set',
				],
				output: [],
			},
		)
	})
})
