import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runMigrateCli } from '@/migrate/migrate.cli.js'

let directory = ''
let lines: string[] = []

const run = (...args: string[]) =>
	runMigrateCli(args, {
		directory,
		log: (line) => lines.push(line),
	})

describe('turystack-database', () => {
	beforeEach(async () => {
		directory = await mkdtemp(path.join(os.tmpdir(), 'turystack-database-'))
		lines = []
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		await rm(directory, {
			recursive: true,
		})
	})

	it.each([
		[],
		[
			'redis',
		],
		[
			'postgres',
			'--dry-run',
		],
		[
			'dynamodb',
			'postgres',
		],
	])('prints the usage for "%s %s" and exits 1', async (...args: string[]) => {
		expect(await run(...args)).toBe(1)
		expect(lines[0]).toContain('Usage: turystack-database <command>')
	})

	it('reads the tables from dynamodb.config and plans with --dry-run', async () => {
		vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(
			(async () => ({
				Table: {
					AttributeDefinitions: [
						{
							AttributeName: 'pk',
							AttributeType: 'S',
						},
					],
					KeySchema: [
						{
							AttributeName: 'pk',
							KeyType: 'HASH',
						},
					],
					TableName: 'dev-acme-keys',
					TableStatus: 'ACTIVE',
				},
			})) as never,
		)
		await writeFile(
			path.join(directory, 'tables.mjs'),
			`export default {
				endpoint: 'http://127.0.0.1:1',
				region: 'us-east-1',
				tablePrefix: 'dev-acme-',
				tables: [{ name: 'keys', partitionKey: 'pk', ttlAttribute: 'expires_at' }],
			}`,
		)

		expect(await run('dynamodb', '--dry-run', '--config', 'tables.mjs')).toBe(0)
		expect(lines).toEqual([
			'plan · dev-acme-keys: expire items by expires_at',
			'dynamodb: 1 change(s) planned, none made',
		])
	})

	it('leaves the endpoint, the region and the credentials to the environment on a stage', async () => {
		vi.stubEnv('AWS_PROFILE', undefined)
		vi.stubEnv('AWS_ACCESS_KEY_ID', 'from-the-environment')
		vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret')
		vi.stubEnv('AWS_REGION', 'sa-east-1')
		const seen: unknown[] = []
		vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(
			async function (this: DynamoDBClient) {
				seen.push({
					accessKeyId: (await this.config.credentials()).accessKeyId,
					region: await this.config.region(),
				})

				return {
					Table: {
						AttributeDefinitions: [
							{
								AttributeName: 'pk',
								AttributeType: 'S',
							},
						],
						KeySchema: [
							{
								AttributeName: 'pk',
								KeyType: 'HASH',
							},
						],
						TableName: 'prod-acme-keys',
						TableStatus: 'ACTIVE',
					},
				}
			} as never,
		)
		await writeFile(
			path.join(directory, 'stage.mjs'),
			`export default {
				tablePrefix: 'prod-acme-',
				tables: [{ name: 'keys', partitionKey: 'pk' }],
			}`,
		)

		expect(await run('dynamodb', '--config', 'stage.mjs')).toBe(0)
		expect(lines).toEqual([
			'dynamodb: up to date',
		])
		expect(seen[0]).toEqual({
			accessKeyId: 'from-the-environment',
			region: 'sa-east-1',
		})
	})

	it.each([
		[
			'postgres',
			'drizzle.config.ts',
		],
		[
			'dynamodb',
			'dynamodb.config.ts',
		],
	])('reads %s from %s when no --config is given', async (command, file) => {
		await writeFile(
			path.join(directory, file),
			`throw new Error('read ${file}')`,
		)

		await expect(run(command)).rejects.toThrow(`read ${file}`)
	})
})
