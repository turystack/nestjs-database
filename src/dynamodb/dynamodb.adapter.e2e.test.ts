import { Test } from '@nestjs/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { defineDynamoDatabaseSchema } from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { getRepositoryToken, InjectRepository } from '@/inject-repository.js'
import { Transactional } from '@/transactional.js'

import type { DynamoRepository } from '@/dynamodb/dynamodb.repository.js'

/** Against a local DynamoDB only, with dummy credentials: never AWS. */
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

const CREDENTIALS = {
	accessKeyId: 'local',
	secretAccessKey: 'local',
}
const PREFIX = `adapter-${process.pid}-`

const databaseSchema = defineDynamoDatabaseSchema((schema) => ({
	ticket: schema.table({
		attributes: {
			seat: schema.string(),
			ticket_id: schema.id('tck'),
		},
		key: {
			partition: 'ticket_id',
		},
	}),
}))

class SellTicketsUseCase {
	constructor(
		@InjectRepository('ticket')
		private readonly ticketRepository: DynamoRepository,
	) {}

	@Transactional()
	async execute(seats: string[], fails: boolean) {
		const tickets: Record<string, unknown>[] = []

		for (const seat of seats) {
			tickets.push(
				(await this.ticketRepository.insert({
					seat,
				} as never)) as Record<string, unknown>,
			)
		}

		if (fails) {
			throw new Error('sold out')
		}

		return tickets
	}
}

async function admin() {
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

beforeAll(async () => {
	const { client, core } = await admin()

	await client.send(
		new core.CreateTableCommand({
			AttributeDefinitions: [
				{
					AttributeName: 'ticket_id',
					AttributeType: 'S',
				},
			],
			BillingMode: 'PAY_PER_REQUEST',
			KeySchema: [
				{
					AttributeName: 'ticket_id',
					KeyType: 'HASH',
				},
			],
			TableName: `${PREFIX}ticket`,
		}),
	)
	await core.waitUntilTableExists(
		{
			client,
			maxWaitTime: 30,
		},
		{
			TableName: `${PREFIX}ticket`,
		},
	)
	client.destroy()
})

afterAll(async () => {
	const { client, core } = await admin()

	await client.send(
		new core.DeleteTableCommand({
			TableName: `${PREFIX}ticket`,
		}),
	)
	client.destroy()
})

describe('DatabaseModule on DynamoDB', () => {
	it('injects the repositories, and commits or drops the writes of a method together', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				DatabaseModule.register({
					adapter: 'dynamodb',
					dynamodb: {
						credentials: CREDENTIALS,
						endpoint: ENDPOINT,
						region: 'us-east-1',
						tablePrefix: PREFIX,
					},
					schemaResolver: databaseSchema,
				}),
			],
			providers: [
				SellTicketsUseCase,
			],
		}).compile()
		await moduleRef.init()

		const sellTickets = moduleRef.get(SellTicketsUseCase)
		const ticketRepository = moduleRef.get<DynamoRepository>(
			getRepositoryToken('ticket'),
		)
		const tickets = await sellTickets.execute(
			[
				'A1',
				'A2',
			],
			false,
		)

		expect(tickets).toHaveLength(2)
		for (const ticket of tickets) {
			await expect(
				ticketRepository.findById({
					ticket_id: ticket.ticket_id,
				} as never),
			).resolves.toMatchObject({
				seat: ticket.seat,
			})
		}

		await expect(
			sellTickets.execute(
				[
					'A3',
				],
				true,
			),
		).rejects.toThrow('sold out')

		const { client, core } = await admin()
		const { Count } = await client.send(
			new core.ScanCommand({
				ConsistentRead: true,
				TableName: `${PREFIX}ticket`,
			}),
		)
		client.destroy()
		await moduleRef.close()

		expect(Count).toBe(2)
	})
})
