import { Test, type TestingModule } from '@nestjs/testing'
import pg from 'pg'
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'

import { seedTables } from '@/seed/seed.schema.js'
import { SeedService } from '@/seed/seed.service.js'
import { schemaStatements } from '@/testing/schema-statements.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => seedTables(schema))

const KEY = 'platform_plan:provider'

describe('SeedService on PostgreSQL', () => {
	const pool = new pg.Pool({
		connectionString: URL,
	})
	let moduleRef: TestingModule
	let seedService: SeedService

	const stored = async () =>
		(
			await pool.query(
				'SELECT seed_key, fingerprint, applied_at, is_test FROM applied_seed',
			)
		).rows

	beforeAll(async () => {
		await pool.query('DROP TABLE IF EXISTS applied_seed')

		for (const statement of schemaStatements(databaseSchema)) {
			await pool.query(statement)
		}

		moduleRef = await Test.createTestingModule({
			imports: [
				DatabaseModule.register({
					adapter: 'postgresql',
					postgresql: {
						url: URL,
					},
					schemaResolver: databaseSchema,
				}),
			],
		}).compile()
		await moduleRef.init()
		seedService = moduleRef.get(SeedService)
	})

	beforeEach(async () => {
		await pool.query('TRUNCATE applied_seed')
	})

	afterAll(async () => {
		await moduleRef.close()
		await pool.query('DROP TABLE applied_seed')
		await pool.end()
	})

	it('applies the first time and not again while the content is the same', async () => {
		const apply = vi.fn().mockResolvedValue(undefined)

		expect(
			await seedService.applyOnce(
				KEY,
				{
					limit: 1,
				},
				apply,
			),
		).toBe(true)

		const first = await stored()

		expect(
			await seedService.applyOnce(
				KEY,
				{
					limit: 1,
				},
				apply,
			),
		).toBe(false)
		expect(apply).toHaveBeenCalledTimes(1)
		expect(await stored()).toEqual(first)
		expect(first).toMatchObject([
			{
				is_test: false,
				seed_key: KEY,
			},
		])
	})

	it('applies again once the content changes, moving the fingerprint and the date', async () => {
		const apply = vi.fn().mockResolvedValue(undefined)

		await seedService.applyOnce(
			KEY,
			{
				limit: 1,
			},
			apply,
		)

		const [before] = await stored()

		expect(
			await seedService.applyOnce(
				KEY,
				{
					limit: 3,
				},
				apply,
			),
		).toBe(true)

		const after = await stored()

		expect(apply).toHaveBeenCalledTimes(2)
		expect(after).toHaveLength(1)
		expect(after[0].fingerprint).not.toBe(before.fingerprint)
		expect(after[0].applied_at.getTime()).toBeGreaterThan(
			before.applied_at.getTime(),
		)
	})

	it('keeps each key on its own', async () => {
		const apply = vi.fn().mockResolvedValue(undefined)

		await seedService.applyOnce(KEY, {}, apply)
		await seedService.applyOnce('platform_plan:free', {}, apply)

		expect(apply).toHaveBeenCalledTimes(2)
	})

	it('records nothing when the work fails, so the next run tries again', async () => {
		await expect(
			seedService.applyOnce(KEY, {}, () =>
				Promise.reject(new Error('refused')),
			),
		).rejects.toThrow('refused')
		expect(await stored()).toEqual([])

		expect(await seedService.applyOnce(KEY, {}, () => Promise.resolve())).toBe(
			true,
		)
	})

	it('applies once when two processes seed at the same time', async () => {
		const apply = vi
			.fn()
			.mockImplementation(
				() => new Promise((resolve) => setTimeout(resolve, 200)),
			)

		const applied = await Promise.all([
			seedService.applyOnce(KEY, {}, apply),
			seedService.applyOnce(KEY, {}, apply),
		])

		expect(
			[
				...applied,
			].sort(),
		).toEqual([
			false,
			true,
		])
		expect(apply).toHaveBeenCalledTimes(1)
	})
})
