import {
	type CreateTableCommandInput,
	ResourceInUseException,
	ResourceNotFoundException,
	type TableDescription,
	type UpdateTableCommandInput,
} from '@aws-sdk/client-dynamodb'
import { describe, expect, it } from 'vitest'

import {
	type DynamodbTableDefinition,
	defineDynamodbMigration,
	dynamodbTablesOf,
} from '@/migrate/dynamodb.definition.js'
import {
	DYNAMODB_MANAGED_TAG,
	type DynamodbSyncOptions,
	syncDynamodbTables,
} from '@/migrate/dynamodb.sync.js'

type StoredTable = {
	description: TableDescription
	pointInTimeRecovery: boolean
	tags: {
		Key?: string
		Value?: string
	}[]
	ttlAttribute?: string
}

const WRITES = [
	'CreateTableCommand',
	'DeleteTableCommand',
	'UpdateContinuousBackupsCommand',
	'UpdateTableCommand',
	'UpdateTimeToLiveCommand',
]

function validationError(message: string) {
	return Object.assign(new Error(message), {
		name: 'ValidationException',
	})
}

/**
 * DynamoDB's control plane in memory, as far as the sync sees it: a created
 * table and a new index take two reads to become active, a table being
 * changed refuses another change, and a repeated one is a validation error.
 */
function fakeDynamodb() {
	const stored = new Map<string, StoredTable>()
	const readsLeft = new Map<string, number>()
	const calls: string[] = []

	const tableOf = (name: string): StoredTable => {
		const table = stored.get(name)

		if (!table) {
			throw new ResourceNotFoundException({
				$metadata: {},
				message: `${name} not found`,
			})
		}

		return table
	}
	const refuseWhileChanging = (name: string) => {
		if (stored.get(name)?.description.TableStatus !== 'ACTIVE') {
			throw new ResourceInUseException({
				$metadata: {},
				message: `${name} is being changed`,
			})
		}
	}
	const settleOnRead = (name: string) => {
		const table = tableOf(name)
		const left = (readsLeft.get(name) ?? 0) - 1

		readsLeft.set(name, left)

		if (left < 0) {
			table.description.TableStatus = 'ACTIVE'

			for (const index of table.description.GlobalSecondaryIndexes ?? []) {
				index.IndexStatus = 'ACTIVE'
			}
		}
	}
	const handlers: Record<string, (input: never) => unknown> = {
		CreateTableCommand: (input: CreateTableCommandInput) => {
			const name = input.TableName ?? ''

			if (stored.has(name)) {
				throw new ResourceInUseException({
					$metadata: {},
					message: `${name} already exists`,
				})
			}

			readsLeft.set(name, 2)
			stored.set(name, {
				description: {
					AttributeDefinitions: input.AttributeDefinitions,
					BillingModeSummary: {
						BillingMode: input.BillingMode,
					},
					GlobalSecondaryIndexes: input.GlobalSecondaryIndexes?.map(
						(index) => ({
							...index,
							IndexStatus: 'CREATING',
						}),
					) as TableDescription['GlobalSecondaryIndexes'],
					KeySchema: input.KeySchema,
					TableArn: `arn:${name}`,
					TableName: name,
					TableStatus: 'CREATING',
				},
				pointInTimeRecovery: false,
				tags: input.Tags ?? [],
			})
		},
		DescribeContinuousBackupsCommand: (input: { TableName: string }) => ({
			ContinuousBackupsDescription: {
				PointInTimeRecoveryDescription: {
					PointInTimeRecoveryStatus: tableOf(input.TableName)
						.pointInTimeRecovery
						? 'ENABLED'
						: 'DISABLED',
				},
			},
		}),
		DescribeTableCommand: (input: { TableName: string }) => {
			settleOnRead(input.TableName)

			return {
				Table: structuredClone(tableOf(input.TableName).description),
			}
		},
		DescribeTimeToLiveCommand: (input: { TableName: string }) => {
			const table = tableOf(input.TableName)

			return {
				TimeToLiveDescription: {
					AttributeName: table.ttlAttribute,
					TimeToLiveStatus: table.ttlAttribute ? 'ENABLED' : 'DISABLED',
				},
			}
		},
		ListTablesCommand: (input: { ExclusiveStartTableName?: string }) => {
			const names = [
				...stored.keys(),
			]
			const start = input.ExclusiveStartTableName
				? names.indexOf(input.ExclusiveStartTableName) + 1
				: 0

			return {
				LastEvaluatedTableName:
					start + 1 < names.length ? names[start] : undefined,
				TableNames: names.slice(start, start + 1),
			}
		},
		ListTagsOfResourceCommand: (input: { ResourceArn: string }) => ({
			Tags: tableOf(input.ResourceArn.replace('arn:', '')).tags,
		}),
		UpdateContinuousBackupsCommand: (input: { TableName: string }) => {
			tableOf(input.TableName).pointInTimeRecovery = true
		},
		UpdateTableCommand: (input: UpdateTableCommandInput) => {
			const name = input.TableName ?? ''
			const table = tableOf(name)

			refuseWhileChanging(name)

			for (const update of input.GlobalSecondaryIndexUpdates ?? []) {
				const isThere = table.description.GlobalSecondaryIndexes?.some(
					(index) => index.IndexName === update.Create?.IndexName,
				)

				if (isThere) {
					throw validationError('the index already exists')
				}

				table.description.AttributeDefinitions = [
					...(table.description.AttributeDefinitions ?? []),
					...(input.AttributeDefinitions ?? []),
				]
				table.description.GlobalSecondaryIndexes = [
					...(table.description.GlobalSecondaryIndexes ?? []),
					{
						...update.Create,
						IndexStatus: 'CREATING',
					},
				]
			}

			if (input.BillingMode) {
				table.description.BillingModeSummary = {
					BillingMode: input.BillingMode,
				}
			}

			table.description.TableStatus = 'UPDATING'
			readsLeft.set(name, 2)
		},
		UpdateTimeToLiveCommand: (input: {
			TableName: string
			TimeToLiveSpecification: {
				AttributeName: string
				Enabled: boolean
			}
		}) => {
			const table = tableOf(input.TableName)
			const specification = input.TimeToLiveSpecification

			if (specification.Enabled === (table.ttlAttribute !== undefined)) {
				throw validationError('TimeToLive is already as asked')
			}

			table.ttlAttribute = specification.Enabled
				? specification.AttributeName
				: undefined
		},
	}

	return {
		calls,
		client: {
			send: async (command: {
				constructor: {
					name: string
				}
				input: never
			}) => {
				await new Promise((resolve) => setImmediate(resolve))
				calls.push(command.constructor.name)

				const handler = handlers[command.constructor.name]

				if (!handler) {
					throw new Error(`unexpected ${command.constructor.name}`)
				}

				return handler(command.input) ?? {}
			},
		} as unknown as DynamodbSyncOptions['client'],
		stored,
		writes: () => calls.filter((name) => WRITES.includes(name)),
	}
}

const KEYS: DynamodbTableDefinition = {
	billingMode: 'PAY_PER_REQUEST',
	name: 'idempotent-requests',
	partitionKey: 'pk',
	ttlAttribute: 'expires_at',
}

const EVENTS: DynamodbTableDefinition = {
	indexes: {
		by_actor: {
			partitionKey: 'organization_id',
			sortKey: 'actor_id',
		},
	},
	name: 'audit_event',
	partitionKey: 'organization_id',
	pointInTimeRecovery: true,
	sortKey: {
		name: 'position',
		type: 'number',
	},
}

function sync(
	dynamodb: ReturnType<typeof fakeDynamodb>,
	tables: readonly DynamodbTableDefinition[],
	options: Partial<DynamodbSyncOptions> = {},
) {
	return syncDynamodbTables({
		client: dynamodb.client,
		pollMilliseconds: 0,
		tablePrefix: 'dev-acme-',
		tables,
		...options,
	})
}

describe('syncDynamodbTables', () => {
	it('creates what is missing, with its key, indexes, expiry and recovery', async () => {
		const dynamodb = fakeDynamodb()

		await sync(
			dynamodb,
			[
				KEYS,
				EVENTS,
			],
			{
				tags: {
					'turystack:stage': 'dev',
				},
			},
		)

		expect(dynamodb.stored.get('dev-acme-idempotent-requests')).toMatchObject({
			description: {
				BillingModeSummary: {
					BillingMode: 'PAY_PER_REQUEST',
				},
				KeySchema: [
					{
						AttributeName: 'pk',
						KeyType: 'HASH',
					},
				],
			},
			tags: [
				{
					Key: 'turystack:stage',
					Value: 'dev',
				},
				DYNAMODB_MANAGED_TAG,
			],
			ttlAttribute: 'expires_at',
		})
		expect(dynamodb.stored.get('dev-acme-audit_event')).toMatchObject({
			description: {
				AttributeDefinitions: [
					{
						AttributeName: 'organization_id',
						AttributeType: 'S',
					},
					{
						AttributeName: 'position',
						AttributeType: 'N',
					},
					{
						AttributeName: 'actor_id',
						AttributeType: 'S',
					},
				],
				GlobalSecondaryIndexes: [
					{
						IndexName: 'by_actor',
						Projection: {
							ProjectionType: 'ALL',
						},
					},
				],
			},
			pointInTimeRecovery: true,
		})
	})

	it('changes nothing on a second run', async () => {
		const dynamodb = fakeDynamodb()
		const tables = [
			KEYS,
			EVENTS,
		]

		await sync(dynamodb, tables)
		dynamodb.calls.length = 0

		expect(await sync(dynamodb, tables)).toEqual({
			changes: [],
			leftovers: [],
		})
		expect(dynamodb.writes()).toEqual([])
	})

	it('says the plan and writes nothing with dryRun', async () => {
		const dynamodb = fakeDynamodb()
		const lines: string[] = []

		await sync(
			dynamodb,
			[
				KEYS,
			],
			{
				dryRun: true,
				log: (line) => lines.push(line),
			},
		)

		expect(lines).toEqual([
			'plan · create dev-acme-idempotent-requests, key pk (S)',
			'plan · dev-acme-idempotent-requests: expire items by expires_at',
		])
		expect(dynamodb.writes()).toEqual([])
	})

	it('updates in place the billing, a new index, the expiry and the recovery', async () => {
		const dynamodb = fakeDynamodb()

		await sync(dynamodb, [
			{
				name: 'audit_event',
				partitionKey: 'organization_id',
				sortKey: EVENTS.sortKey,
			},
		])

		const table = dynamodb.stored.get('dev-acme-audit_event')

		if (table) {
			table.description.BillingModeSummary = undefined
			table.description.ProvisionedThroughput = {
				ReadCapacityUnits: 5,
			}
		}

		const { changes } = await sync(dynamodb, [
			{
				...EVENTS,
				ttlAttribute: 'expires_at',
			},
		])

		expect(changes).toEqual([
			'dev-acme-audit_event: bill on demand',
			'dev-acme-audit_event: add the index by_actor on organization_id (S) + actor_id (S)',
			'dev-acme-audit_event: expire items by expires_at',
			'dev-acme-audit_event: turn on point-in-time recovery',
		])
	})

	it('refuses a changed key before writing anything, the other tables included', async () => {
		const dynamodb = fakeDynamodb()

		await sync(dynamodb, [
			EVENTS,
		])
		dynamodb.calls.length = 0

		await expect(
			sync(dynamodb, [
				KEYS,
				{
					...EVENTS,
					partitionKey: 'account_id',
				},
			]),
		).rejects.toThrow(
			'dev-acme-audit_event: the key is organization_id (S) + position (N), the definition says account_id (S) + position (N)',
		)
		expect(dynamodb.writes()).toEqual([])
	})

	it('refuses an index on another key, and another expiry attribute', async () => {
		const dynamodb = fakeDynamodb()

		await sync(dynamodb, [
			EVENTS,
			KEYS,
		])

		await expect(
			sync(dynamodb, [
				{
					...EVENTS,
					indexes: {
						by_actor: {
							partitionKey: 'actor_id',
						},
					},
				},
				{
					...KEYS,
					ttlAttribute: 'gone_at',
				},
			]),
		).rejects.toThrow(
			/the index by_actor is on[\s\S]*items expire by expires_at/,
		)
	})

	it('reports an index and a table that left the definition, and keeps both', async () => {
		const dynamodb = fakeDynamodb()

		await sync(dynamodb, [
			EVENTS,
			KEYS,
		])
		dynamodb.stored.set('dev-acme-idempotency-table', {
			description: {
				TableArn: 'arn:dev-acme-idempotency-table',
				TableName: 'dev-acme-idempotency-table',
				TableStatus: 'ACTIVE',
			},
			pointInTimeRecovery: false,
			tags: [],
		})
		dynamodb.calls.length = 0

		const { leftovers } = await sync(dynamodb, [
			{
				...EVENTS,
				indexes: {},
			},
		])

		expect(leftovers).toEqual([
			'dev-acme-audit_event: the index by_actor left the definition',
			'dev-acme-idempotent-requests: the table left the definition',
		])
		expect(dynamodb.writes()).toEqual([])
	})

	it('is harmless when two runs meet, on a create and on an update', async () => {
		const dynamodb = fakeDynamodb()
		const withoutIndex = [
			{
				...EVENTS,
				indexes: {},
				pointInTimeRecovery: undefined,
			},
			KEYS,
		]
		const withIndex = [
			EVENTS,
			KEYS,
		]

		await Promise.all([
			sync(dynamodb, withoutIndex),
			sync(dynamodb, withoutIndex),
		])
		await Promise.all([
			sync(dynamodb, withIndex),
			sync(dynamodb, withIndex),
		])

		expect((await sync(dynamodb, withIndex)).changes).toEqual([])
	})

	it('fails with what DynamoDB answered when nobody else made the change', async () => {
		const dynamodb = fakeDynamodb()
		const denied = new Error('AccessDeniedException')
		const { send } = dynamodb.client

		await expect(
			sync(
				dynamodb,
				[
					KEYS,
				],
				{
					client: {
						send: (async (command: object) => {
							if (command.constructor.name === 'CreateTableCommand') {
								throw denied
							}

							return send(command as never)
						}) as unknown as DynamodbSyncOptions['client']['send'],
					},
				},
			),
		).rejects.toBe(denied)
	})
})

describe('dynamodbTablesOf', () => {
	it('reads the tables, keys and indexes of a schema', () => {
		expect(
			dynamodbTablesOf((schema) => ({
				audit_event: schema.table({
					attributes: {
						actor_id: schema.string(),
						audit_event_id: schema.id('aud'),
						position: schema.number(),
					},
					indexes: {
						by_actor: {
							partition: 'actor_id',
							sort: 'position',
						},
					},
					key: {
						partition: 'audit_event_id',
					},
				}),
			})),
		).toEqual([
			{
				indexes: {
					by_actor: {
						partitionKey: {
							name: 'actor_id',
							type: 'string',
						},
						sortKey: {
							name: 'position',
							type: 'number',
						},
					},
				},
				name: 'audit_event',
				partitionKey: {
					name: 'audit_event_id',
					type: 'string',
				},
			},
		])
	})

	it('gives a table with no index an empty map, in a config read as written', () => {
		const config = {
			tablePrefix: 'dev-acme-',
			tables: dynamodbTablesOf((schema) => ({
				counter: schema.table({
					attributes: {
						counter_id: schema.id('cnt'),
					},
					key: {
						partition: 'counter_id',
					},
				}),
			})),
		}

		expect(defineDynamodbMigration(config)).toBe(config)
		expect(config.tables).toEqual([
			{
				indexes: {},
				name: 'counter',
				partitionKey: {
					name: 'counter_id',
					type: 'string',
				},
			},
		])
	})
})
