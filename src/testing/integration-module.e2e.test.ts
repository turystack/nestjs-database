import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'
import { DatabaseService } from '@/database.service.js'
import { getRepositoryToken } from '@/inject-repository.js'

import { integrationDatabase } from '@/integration/integration-database.js'
import type { TableRepository } from '@/repository/table-repository.js'
import {
	createIntegrationModule,
	integrationDatabaseUrl,
	truncateBetweenTests,
} from '@/testing/integration-module.js'

const provided = vi.hoisted(() => new Map<string, unknown>())

// What a global setup provides is fixed when the run starts: this file plays
// the setup itself, so `inject` reads what it provided.
vi.mock('vitest', async (importOriginal) => ({
	...(await importOriginal<typeof import('vitest')>()),
	inject: (key: string) => provided.get(key),
}))

const databaseSchema = defineDatabaseSchema((schema) => ({
	ims_boat: schema.table({
		boat_id: schema.id('bot'),
		name: schema.text().notNull(),
	}),
}))

const directory = mkdtempSync(path.join(tmpdir(), 'integration-module-'))
const lifecycle = integrationDatabase({
	environment: {
		TEST_DATABASE_URL:
			process.env.TEST_DATABASE_URL ??
			'postgres://turystack:turystack@localhost:5442/turystack_test',
	},
	migrationsFolder: directory,
})

beforeAll(async () => {
	mkdirSync(path.join(directory, 'meta'))
	writeFileSync(
		path.join(directory, 'meta/_journal.json'),
		JSON.stringify({
			dialect: 'postgresql',
			entries: [
				{
					breakpoints: true,
					idx: 0,
					tag: '0000_boat',
					version: '7',
					when: 1000,
				},
			],
			version: '7',
		}),
	)
	writeFileSync(
		path.join(directory, '0000_boat.sql'),
		'create table ims_boat (boat_id text primary key, name text not null, is_test boolean not null default false);',
	)
	await lifecycle.setup({
		provide: (key, value) => provided.set(key, value),
	})
})

afterAll(async () => {
	await lifecycle.teardown()
	rmSync(directory, {
		recursive: true,
	})
})

describe('createIntegrationModule, on the database the run provides', () => {
	truncateBetweenTests()

	const boot = () =>
		createIntegrationModule({
			providers: [],
			schemaResolver: databaseSchema,
			tables: {
				ims_boat: {},
			},
		})

	it('gives every registered table its repository', async () => {
		const integrationModule = await boot()
		const boatRepository = integrationModule.get<TableRepository>(
			getRepositoryToken('ims_boat'),
		)

		await boatRepository.insert({
			name: 'Vela',
		} as never)

		await expect(boatRepository.count()).resolves.toBe(1)
		await integrationModule.close()
	})

	it('starts each test from empty tables', async () => {
		const integrationModule = await boot()

		await expect(
			integrationModule
				.get<TableRepository>(getRepositoryToken('ims_boat'))
				.count(),
		).resolves.toBe(0)
		await integrationModule.close()
	})

	it('boots with no table registered, on the database whose URL it is given', async () => {
		const integrationModule = await createIntegrationModule({
			providers: [],
			schemaResolver: databaseSchema,
			tables: undefined as never,
			url: integrationDatabaseUrl(),
		})

		expect(integrationModule.get(DatabaseService).hasTable('ims_boat')).toBe(
			true,
		)
		await integrationModule.close()
	})
})
