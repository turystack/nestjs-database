import { TrackedEntity } from '@turystack/entity'
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest'

import type { DynamoConnection } from '@/dynamodb/client.dynamodb.js'
import { createDynamoConnection } from '@/dynamodb/client.dynamodb.js'
import { DynamoRepository } from '@/dynamodb/dynamodb.repository.js'
import type { DynamoHandle } from '@/dynamodb/dynamodb.transaction.js'
import {
	createDynamoSchemaBuilder,
	materializeDynamoSchema,
} from '@/dynamodb/schema-builder.dynamodb.js'
import type { DynamoTable } from '@/dynamodb/schema-builder.types.dynamodb.js'
import {
	DatabaseStaleRecordError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'

/**
 * `update(entity)` against a local DynamoDB — DynamoDB Local or an AWS
 * emulator, never AWS itself: the endpoint must be a loopback address and the
 * credentials are dummies set here, so an ambient AWS profile is never read.
 */
const ENDPOINT = process.env.TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:8100'
const LOOPBACK = new Set([
	'localhost',
	'127.0.0.1',
	'[::1]',
])

if (!LOOPBACK.has(new URL(ENDPOINT).hostname)) {
	throw new Error(
		`[e2e] refusing ${ENDPOINT}: this suite creates and deletes tables, and only runs against a local endpoint`,
	)
}

process.env.AWS_ACCESS_KEY_ID = 'test'
process.env.AWS_SECRET_ACCESS_KEY = 'test'
process.env.AWS_REGION = 'us-east-1'
delete process.env.AWS_PROFILE
delete process.env.AWS_SESSION_TOKEN

const CREDENTIALS = {
	accessKeyId: 'test',
	secretAccessKey: 'test',
}
/** Every table this suite makes starts with it, and afterAll drops them. */
const PREFIX = `zzdirty-${Date.now().toString(36)}-`

const schema = createDynamoSchemaBuilder()

const profile = schema.table({
	attributes: {
		bio: schema.string().optional(),
		name: schema.string(),
		profileId: schema.string(),
		updated_at: schema.string(),
	},
	key: {
		partition: 'profileId',
	},
})

const counter = schema.table({
	attributes: {
		counterId: schema.string(),
		total: schema.number(),
		updated_at: schema.number(),
	},
	key: {
		partition: 'counterId',
	},
})

const tables = materializeDynamoSchema({
	counter,
	profile,
})

type ProfileRow = {
	bio?: string
	is_test: boolean
	name: string
	profileId: string
	updated_at: string
}

class Profile extends TrackedEntity {
	bio!: string | null
	is_test!: boolean
	name!: string
	profileId!: string
	updated_at!: string

	constructor(row: ProfileRow) {
		super()
		this.bio = row.bio ?? null
		this.is_test = row.is_test
		this.name = row.name
		this.profileId = row.profileId
		this.updated_at = row.updated_at
	}
}

class Counter extends TrackedEntity {
	counterId!: string
	is_test!: boolean
	total!: number
	updated_at!: number

	constructor(row: {
		counterId: string
		is_test: boolean
		total: number
		updated_at: number
	}) {
		super()
		Object.assign(this, row)
	}
}

let connection: DynamoConnection
let profiles: DynamoRepository
let counters: DynamoRepository
const created: string[] = []

async function adminClient() {
	const core = await import('@aws-sdk/client-dynamodb')

	return {
		client: new core.DynamoDBClient({
			credentials: CREDENTIALS,
			endpoint: ENDPOINT,
			region: 'us-east-1',
		}),
		core,
	}
}

async function raw(key: Record<string, unknown>, table: string) {
	const result = await connection.client.send(
		new connection.sdk.GetCommand({
			ConsistentRead: true,
			Key: key,
			TableName: `${PREFIX}${table}`,
		}),
	)

	return result.Item as Record<string, unknown> | undefined
}

beforeAll(async () => {
	const { client, core } = await adminClient()

	for (const [name, partition] of [
		[
			'profile',
			'profileId',
		],
		[
			'counter',
			'counterId',
		],
	] as const) {
		const tableName = `${PREFIX}${name}`

		await client.send(
			new core.CreateTableCommand({
				AttributeDefinitions: [
					{
						AttributeName: partition,
						AttributeType: 'S',
					},
				],
				BillingMode: 'PAY_PER_REQUEST',
				KeySchema: [
					{
						AttributeName: partition,
						KeyType: 'HASH',
					},
				],
				TableName: tableName,
			}),
		)
		created.push(tableName)
		await core.waitUntilTableExists(
			{
				client,
				maxWaitTime: 30,
			},
			{
				TableName: tableName,
			},
		)
	}

	client.destroy()

	connection = await createDynamoConnection({
		credentials: CREDENTIALS,
		endpoint: ENDPOINT,
		region: 'us-east-1',
		tablePrefix: PREFIX,
	})
	profiles = new DynamoRepository(
		() => connection as DynamoHandle,
		tables.profile as DynamoTable,
		{
			entity: Profile,
		},
	)
	counters = new DynamoRepository(
		() => connection as DynamoHandle,
		tables.counter as DynamoTable,
		{
			entity: Counter,
		},
	)
})

afterAll(async () => {
	const { client, core } = await adminClient()

	for (const tableName of created) {
		await client.send(
			new core.DeleteTableCommand({
				TableName: tableName,
			}),
		)
	}

	client.destroy()
	connection?.base?.destroy()
})

async function loadProfile(profileId: string): Promise<Profile> {
	return (await profiles.findById({
		profileId,
	})) as unknown as Profile
}

describe('DynamoRepository update(entity) against a local DynamoDB', () => {
	it('writes only the dirty attribute and restamps the version', async () => {
		await profiles.insert({
			bio: 'keeps',
			name: 'Ana',
			profileId: 'p-dirty',
		})

		const before = await raw(
			{
				profileId: 'p-dirty',
			},
			'profile',
		)
		const loaded = await loadProfile('p-dirty')

		loaded.name = 'Bia'

		// Another writer's change to a field this entity did not touch.
		await connection.client.send(
			new connection.sdk.UpdateCommand({
				ExpressionAttributeValues: {
					':bio': 'theirs',
				},
				Key: {
					profileId: 'p-dirty',
				},
				TableName: `${PREFIX}profile`,
				UpdateExpression: 'SET bio = :bio',
			}),
		)

		const result = await profiles.update(loaded)
		const after = await raw(
			{
				profileId: 'p-dirty',
			},
			'profile',
		)

		expect(result).toBe(loaded)
		expect(after?.name).toBe('Bia')
		// Not dirty, so not written: the other writer's value stands.
		expect(after?.bio).toBe('theirs')
		expect(String(after?.updated_at) > String(before?.updated_at)).toBe(true)
		expect(loaded.updated_at).toBe(after?.updated_at)
		expect(loaded.bio).toBe('theirs')
		expect(loaded.changes()).toEqual({})
	})

	it('writes nothing for a clean entity', async () => {
		await profiles.insert({
			name: 'Ana',
			profileId: 'p-clean',
		})

		const loaded = await loadProfile('p-clean')
		const version = loaded.updated_at

		await new Promise((resolve) => setTimeout(resolve, 5))
		await expect(profiles.update(loaded)).resolves.toBe(loaded)

		const after = await raw(
			{
				profileId: 'p-clean',
			},
			'profile',
		)

		expect(after?.updated_at).toBe(version)
	})

	it('bumps the version alone with touch', async () => {
		await profiles.insert({
			name: 'Ana',
			profileId: 'p-touch',
		})

		const loaded = await loadProfile('p-touch')
		const version = loaded.updated_at

		await profiles.update(loaded, {
			touch: true,
		})

		const after = await raw(
			{
				profileId: 'p-touch',
			},
			'profile',
		)

		expect(String(after?.updated_at) > version).toBe(true)
		expect(after?.name).toBe('Ana')
		expect(loaded.updated_at).toBe(after?.updated_at)
	})

	it('removes an attribute cleared to null', async () => {
		await profiles.insert({
			bio: 'gone soon',
			name: 'Ana',
			profileId: 'p-remove',
		})

		const loaded = await loadProfile('p-remove')

		loaded.bio = null
		await profiles.update(loaded)

		const after = await raw(
			{
				profileId: 'p-remove',
			},
			'profile',
		)

		expect(after).toBeDefined()
		expect(after && 'bio' in after).toBe(false)
		expect(loaded.isDirty()).toBe(false)
	})

	it('refuses an entity read before another write with DatabaseStaleRecordError', async () => {
		await profiles.insert({
			name: 'Ana',
			profileId: 'p-stale',
		})

		const first = await loadProfile('p-stale')
		const second = await loadProfile('p-stale')

		first.name = 'First'
		await profiles.update(first)

		second.name = 'Second'

		const refusal = (await profiles
			.update(second)
			.catch((error: unknown) => error)) as DatabaseStaleRecordError

		expect(refusal).toBeInstanceOf(DatabaseStaleRecordError)
		expect(refusal.code).toBe('database.stale_record')

		const after = await raw(
			{
				profileId: 'p-stale',
			},
			'profile',
		)

		expect(after?.name).toBe('First')
		expect(after?.updated_at).toBe(first.updated_at)
	})

	it('answers a deleted item with RecordNotFoundError and never recreates it', async () => {
		await profiles.insert({
			name: 'Ana',
			profileId: 'p-missing',
		})

		const loaded = await loadProfile('p-missing')

		await profiles.deleteById({
			profileId: 'p-missing',
		})
		loaded.name = 'Ghost'

		await expect(profiles.update(loaded)).rejects.toBeInstanceOf(
			RecordNotFoundError,
		)
		await expect(
			raw(
				{
					profileId: 'p-missing',
				},
				'profile',
			),
		).resolves.toBeUndefined()
	})

	it('keeps a number version strictly increasing across back-to-back writes', async () => {
		await counters.insert({
			counterId: 'c-1',
			total: 0,
		})

		const loaded = (await counters.findById({
			counterId: 'c-1',
		})) as unknown as Counter
		const versions = [
			loaded.updated_at,
		]

		for (let total = 1; total <= 5; total += 1) {
			loaded.total = total
			await counters.update(loaded)
			versions.push(loaded.updated_at)
		}

		for (let index = 1; index < versions.length; index += 1) {
			expect(versions[index]).toBeGreaterThan(versions[index - 1])
		}

		const after = await raw(
			{
				counterId: 'c-1',
			},
			'counter',
		)

		expect(after).toMatchObject({
			total: 5,
			updated_at: versions[versions.length - 1],
		})
	})
	it('refuses a stale entity after another write in the same millisecond', async () => {
		const at = Date.now()

		await counters.insert({
			counterId: 'c-same-ms',
			total: 0,
			updated_at: at,
		})

		const first = (await counters.findById({
			counterId: 'c-same-ms',
		})) as unknown as Counter
		const second = (await counters.findById({
			counterId: 'c-same-ms',
		})) as unknown as Counter

		// Every write below reads the same clock as the one the entities were
		// loaded at: only the repository can move the version.
		vi.useFakeTimers({
			now: at,
			toFake: [
				'Date',
			],
		})

		await counters.updateById(
			{
				counterId: 'c-same-ms',
			},
			{
				total: 1,
			},
		)

		const afterUpdate = await raw(
			{
				counterId: 'c-same-ms',
			},
			'counter',
		)

		expect(afterUpdate?.updated_at).toBe(at + 1)

		first.total = 10
		await expect(counters.update(first)).rejects.toBeInstanceOf(
			DatabaseStaleRecordError,
		)

		await counters.upsert({
			counterId: 'c-same-ms',
			total: 2,
		})

		const afterUpsert = await raw(
			{
				counterId: 'c-same-ms',
			},
			'counter',
		)

		expect(afterUpsert).toMatchObject({
			total: 2,
			updated_at: at + 2,
		})

		second.total = 20
		await expect(counters.update(second)).rejects.toBeInstanceOf(
			DatabaseStaleRecordError,
		)
		expect(
			(
				await raw(
					{
						counterId: 'c-same-ms',
					},
					'counter',
				)
			)?.total,
		).toBe(2)
	})

	it('conditions a Date version on the form the item stored', async () => {
		class DatedProfile extends TrackedEntity {
			name!: string
			profileId!: string
			updated_at!: Date

			constructor(row: ProfileRow) {
				super()
				this.name = row.name
				this.profileId = row.profileId
				this.updated_at = new Date(row.updated_at)
			}
		}

		const dated = new DynamoRepository(
			() => connection as DynamoHandle,
			tables.profile as DynamoTable,
			{
				entity: DatedProfile,
			},
		)
		const foreign = '2026-01-01T00:00:00+00:00'

		// Written by something else, in a form `toISOString()` never gives.
		await connection.client.send(
			new connection.sdk.PutCommand({
				Item: {
					name: 'Ana',
					profileId: 'p-foreign',
					updated_at: foreign,
				},
				TableName: `${PREFIX}profile`,
			}),
		)

		const loaded = (await dated.findById({
			profileId: 'p-foreign',
		})) as unknown as DatedProfile

		loaded.name = 'Bia'
		await dated.update(loaded)

		const after = await raw(
			{
				profileId: 'p-foreign',
			},
			'profile',
		)

		expect(after?.name).toBe('Bia')
		expect(Date.parse(String(after?.updated_at))).toBeGreaterThan(
			Date.parse(foreign),
		)
		expect(loaded.updated_at.getTime()).toBe(
			Date.parse(String(after?.updated_at)),
		)
	})
})

afterEach(() => {
	vi.useRealTimers()
})
