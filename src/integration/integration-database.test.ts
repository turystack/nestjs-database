import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	disposableDatabaseName,
	integrationDatabase,
	integrationServerUrl,
} from '@/integration/integration-database.js'

const SERVER = 'postgresql://acme:acme@localhost:40910/acme_integration'

afterEach(() => {
	vi.unstubAllEnvs()
})

describe('integrationServerUrl', () => {
	it('reads the environment of the process when none is given', () => {
		vi.stubEnv('TEST_DATABASE_URL', SERVER)

		expect(integrationServerUrl({})).toBe(SERVER)
	})

	it('reads the shell before the .env file', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'integration-'))
		const file = path.join(directory, '.env')

		writeFileSync(file, 'TEST_DATABASE_URL=postgresql://file/db\n')

		expect(
			integrationServerUrl({
				environment: {
					TEST_DATABASE_URL: SERVER,
				},
				environmentFile: file,
			}),
		).toBe(SERVER)
		expect(
			integrationServerUrl({
				environment: {},
				environmentFile: file,
			}),
		).toBe('postgresql://file/db')
	})

	it('fails loud when nothing names the server', () => {
		expect(() =>
			integrationServerUrl({
				environment: {},
				environmentFile: '/nowhere/.env',
			}),
		).toThrow(/TEST_DATABASE_URL is not set/u)
	})
})

describe('disposableDatabaseName', () => {
	it('is the server database plus a suffix per run, within the 63 bytes Postgres keeps', () => {
		const name = disposableDatabaseName(SERVER)

		expect(name).toMatch(/^acme_integration_[a-f0-9]{8}$/u)
		expect(disposableDatabaseName(SERVER)).not.toBe(name)
		expect(
			disposableDatabaseName(`postgresql://localhost/${'x'.repeat(80)}`).length,
		).toBeLessThanOrEqual(63)
	})

	it('has a name of its own when the server URL names no database', () => {
		expect(disposableDatabaseName('postgresql://localhost')).toMatch(
			/^integration_[a-f0-9]{8}$/u,
		)
	})
})

describe('integrationDatabase', () => {
	it('refuses to start without the project migrations', async () => {
		const { setup } = integrationDatabase({
			environment: {
				TEST_DATABASE_URL: SERVER,
			},
			migrationsFolder: '/nowhere/drizzle',
		})

		await expect(
			setup({
				provide: () => undefined,
			}),
		).rejects.toThrow(/run `pnpm database:generate`/u)
	})

	it('says the database is not answering, and how to start it, instead of skipping', async () => {
		const migrations = path.join(
			mkdtempSync(path.join(tmpdir(), 'migrations-')),
			'drizzle',
		)

		mkdirSync(path.join(migrations, 'meta'), {
			recursive: true,
		})
		writeFileSync(path.join(migrations, 'meta', '_journal.json'), '{}')

		const { setup } = integrationDatabase({
			environment: {
				TEST_DATABASE_URL:
					'postgresql://acme:acme@127.0.0.1:1/acme_integration',
			},
			migrationsFolder: migrations,
		})

		await expect(
			setup({
				provide: () => undefined,
			}),
		).rejects.toThrow(
			/127\.0\.0\.1:1 is not answering.*docker compose up --wait/u,
		)
	})
})
