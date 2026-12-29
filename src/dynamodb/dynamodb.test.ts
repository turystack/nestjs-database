import { isTrackedEntity, TrackedEntity, trackEntity } from '@turystack/entity'
import { BadRequestError, ConflictError } from '@turystack/exceptions'
import { generateId, idTimestamp, isId } from '@turystack/fields/id'
import { CursorPaginationSchema, maxCursorLength } from '@turystack/query-dsl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'

import { createDynamoConnection } from '@/dynamodb/client.dynamodb.js'
import { createDynamodbAdapter } from '@/dynamodb/dynamodb.adapter.js'
import { DynamoRepository } from '@/dynamodb/dynamodb.repository.js'
import type { DynamoHandle } from '@/dynamodb/dynamodb.transaction.js'
import { dynamoTransaction } from '@/dynamodb/dynamodb.transaction.js'
import {
	createDynamoSchemaBuilder,
	materializeDynamoSchema,
} from '@/dynamodb/schema-builder.dynamodb.js'
import type { DynamoTable } from '@/dynamodb/schema-builder.types.dynamodb.js'
import {
	DatabaseStaleRecordError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'

/** A cursor refusal whose operator-only `detail` names `text`. */
const refusedWith = (text: string) =>
	expect.objectContaining({
		detail: expect.stringContaining(text),
	})

const schema = createDynamoSchemaBuilder()

const audit_event = schema.table({
	attributes: {
		actorId: schema.string(),
		auditEventId: schema.string(),
		occurredAt: schema.string(),
		organizationId: schema.string(),
		version: schema.number().optional(),
	},
	indexes: {
		byActor: {
			partition: 'organizationId',
			sort: 'actorId',
		},
	},
	key: {
		partition: 'organizationId',
		sort: 'occurredAt',
	},
})

/** Records what was sent instead of talking to AWS. */
function createFakeConnection(reply: Record<string, unknown> = {}) {
	const send = vi.fn(async (command: object) => ({
		...reply,
		...(
			command as {
				input?: Record<string, unknown>
			}
		).input,
	}))

	const command = (name: string) =>
		class {
			readonly name = name
			constructor(readonly input: Record<string, unknown>) {}
		}

	return {
		client: {
			send,
		},
		sdk: {
			BatchGetCommand: command('BatchGet'),
			BatchWriteCommand: command('BatchWrite'),
			DeleteCommand: command('Delete'),
			GetCommand: command('Get'),
			PutCommand: command('Put'),
			QueryCommand: command('Query'),
			TransactWriteCommand: command('TransactWrite'),
			UpdateCommand: command('Update'),
		},
		send,
		tablePrefix: 'test-',
	} as unknown as DynamoHandle & {
		send: ReturnType<typeof vi.fn>
	}
}

/** Answers a batch read with every item asked for, and anything else empty. */
async function foundOrEmpty(command: Sent) {
	return command.name === 'BatchGet'
		? {
				Responses: Object.fromEntries(
					Object.entries(
						command.input.RequestItems as Record<
							string,
							{
								Keys: unknown[]
							}
						>,
					).map(([table, { Keys }]) => [
						table,
						Keys,
					]),
				),
			}
		: {}
}

function sentNamed(
	handle: ReturnType<typeof createFakeConnection>,
	name: string,
): Sent[] {
	return handle.send.mock.calls
		.map(([command]) => command as Sent)
		.filter((command) => command.name === name)
}

function createRepository(handle: DynamoHandle) {
	const tables = materializeDynamoSchema({
		audit_event,
	})

	return new DynamoRepository(() => handle, tables.audit_event as DynamoTable)
}

/** What every write outside a test adds to its condition. */
const NOT_A_TEST = 'attribute_not_exists(#is_test) OR #is_test <> :is_test'

describe('dynamodb adapter', () => {
	it('destroys the DynamoDBClient that holds the sockets when the application closes', async () => {
		const sdk = await import('@aws-sdk/client-dynamodb')
		const destroy = vi.spyOn(sdk.DynamoDBClient.prototype, 'destroy')
		const adapter = createDynamodbAdapter({
			adapter: 'dynamodb',
			dynamodb: {
				region: 'us-east-1',
			},
			schemaResolver: () => ({}),
		} as never)
		// The real SDK classes, the way the adapter builds them.
		const connection = await createDynamoConnection({
			region: 'us-east-1',
		})

		try {
			await adapter.close(connection)

			expect(destroy).toHaveBeenCalledTimes(1)
			expect(destroy.mock.contexts[0]).toBe(connection.base)
			// A stand-in connection without one is left alone.
			await expect(
				adapter.close({
					client: {
						send: vi.fn(),
					},
				}),
			).resolves.toBeUndefined()
		} finally {
			destroy.mockRestore()
		}
	})
})

describe('dynamo schema builder', () => {
	it('names each table after the key it was declared under', () => {
		const tables = materializeDynamoSchema({
			audit_event,
		})

		expect(tables.audit_event.name).toBe('audit_event')
		expect(tables.audit_event.key).toEqual({
			partition: 'organizationId',
			sort: 'occurredAt',
		})
	})

	it('refuses a key naming an attribute that was never declared', () => {
		const broken = schema.table({
			attributes: {
				id: schema.string(),
			},
			key: {
				partition: 'organizationId' as 'id',
			},
		})

		expect(() =>
			materializeDynamoSchema({
				broken,
			}),
		).toThrow('no such attribute exists')
	})
})

describe('DynamoRepository reads', () => {
	it('prefixes the table name and addresses one item on findById', async () => {
		const handle = createFakeConnection({
			Item: {
				auditEventId: 'e1',
			},
		})
		const repository = createRepository(handle)

		const found = await repository.findById({
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		})

		expect(found).toMatchObject({
			auditEventId: 'e1',
		})
		expect(handle.send.mock.calls[0][0].input).toMatchObject({
			TableName: 'test-audit_event',
		})
	})

	it('returns the item from findByIdOrThrow, or throws the caller error', async () => {
		const key = {
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		}
		const error = vi.fn(() => new Error('event gone'))

		await expect(
			createRepository(
				createFakeConnection({
					Item: {
						auditEventId: 'e1',
					},
				}),
			).findByIdOrThrow(key, error),
		).resolves.toMatchObject({
			auditEventId: 'e1',
		})
		expect(error).not.toHaveBeenCalled()

		await expect(
			createRepository(createFakeConnection({})).findByIdOrThrow(key, error),
		).rejects.toThrow('event gone')
	})

	it('walks the sort key backwards and hands back a cursor', async () => {
		const handle = createFakeConnection({
			Items: [
				{
					auditEventId: 'e1',
				},
			],
			LastEvaluatedKey: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
		})
		const repository = createRepository(handle)

		const page = await repository.query({
			direction: 'desc',
			limit: 20,
			partition: 'org-1',
		})

		expect(page.has_more).toBe(true)
		expect(page.next_cursor).toBeTypeOf('string')
		expect(handle.send.mock.calls[0][0].input).toMatchObject({
			KeyConditionExpression: '#partition = :partition',
			Limit: 20,
			ScanIndexForward: false,
		})
	})

	it('refuses a row lock on query and findPage, before any request', async () => {
		const handle = createFakeConnection()
		const repository = createRepository(handle)

		await expect(
			repository.query({
				lock: 'update',
				partition: 'org-1',
			} as never),
		).rejects.toThrow('query cannot take a lock: DynamoDB has no row lock')
		await expect(
			repository.findPage({
				lock: 'update',
				pagination: {
					limit: 20,
					mode: 'cursor',
				},
				partition: 'org-1',
			} as never),
		).rejects.toThrow('findPage cannot take a lock: DynamoDB has no row lock')
		expect(handle.send).not.toHaveBeenCalled()
	})

	it('refuses a reader on query, findPage and count, before any request', async () => {
		const handle = createFakeConnection()
		const repository = createRepository(handle)
		const reader = {
			kind: 'team',
			organization_id: 'org-1',
		}

		await expect(
			repository.query({
				partition: 'org-1',
				reader,
			} as never),
		).rejects.toThrow(
			'query cannot take a reader: DynamoDB tables declare no readers',
		)
		await expect(
			repository.findPage({
				pagination: {
					limit: 20,
					mode: 'cursor',
				},
				partition: 'org-1',
				reader,
			} as never),
		).rejects.toThrow('findPage cannot take a reader')
		await expect(
			repository.count({
				partition: 'org-1',
				reader,
			} as never),
		).rejects.toThrow('count cannot take a reader')
		expect(handle.send).not.toHaveBeenCalled()
	})

	it('refuses readers on the registration, at boot', () => {
		expect(
			() =>
				new DynamoRepository(
					() => createFakeConnection() as never,
					audit_event as never,
					{
						readers: {
							filters: {},
							table: audit_event,
						},
					},
				),
		).toThrow('registered readers, which DynamoDB tables do not support')
	})

	it('resumes from a cursor it issued', async () => {
		const handle = createFakeConnection()
		handle.send
			.mockResolvedValueOnce({
				Items: [],
				LastEvaluatedKey: {
					occurredAt: '2026-01-01',
					organizationId: 'org-1',
				},
			})
			.mockResolvedValueOnce({
				Items: [],
			})
		const repository = createRepository(handle)
		const first = await repository.query({
			partition: 'org-1',
		})

		// The partition stays out of the cursor; the request puts it back.
		expect(
			JSON.parse(
				Buffer.from(first.next_cursor as string, 'base64url').toString(),
			),
		).toEqual({
			key: {
				occurredAt: '2026-01-01',
			},
			signature: expect.any(String),
			version: 1,
		})

		await repository.query({
			cursor: first.next_cursor,
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		})
	})

	it('issues a cursor within the cap however long the partition', async () => {
		const partition = `org-${'x'.repeat(4000)}`
		const handle = createFakeConnection({
			Items: [],
			LastEvaluatedKey: {
				occurredAt: '2026-01-01',
				organizationId: partition,
			},
		})

		const page = await createRepository(handle).query({
			partition,
		})

		expect((page.next_cursor as string).length).toBeLessThanOrEqual(
			maxCursorLength,
		)
		expect(
			CursorPaginationSchema().safeParse({
				next_cursor: page.next_cursor,
			}).success,
		).toBe(true)
	})

	it('refuses a cursor replayed on another partition, index, order or sort', async () => {
		const handle = createFakeConnection({
			Items: [],
			LastEvaluatedKey: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
		})
		const repository = createRepository(handle)
		const { next_cursor: cursor } = await repository.query({
			partition: 'org-1',
		})
		handle.send.mockClear()

		for (const elsewhere of [
			{
				partition: 'org-2',
			},
			{
				direction: 'desc' as const,
				partition: 'org-1',
			},
			{
				index: 'byActor' as const,
				partition: 'org-1',
			},
			{
				partition: 'org-1',
				sort: {
					greaterThanOrEqual: '2026-01-01',
				},
			},
		]) {
			await expect(
				repository.query({
					...elsewhere,
					cursor,
				}),
			).rejects.toMatchObject({
				code: 'database.cursor_sort_mismatch',
			})
		}

		expect(handle.send).not.toHaveBeenCalled()
	})

	it('refuses, as a bad request, a cursor of the wrong shape or type', async () => {
		const handle = createFakeConnection({
			Items: [],
			LastEvaluatedKey: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
		})
		const repository = createRepository(handle)
		const { next_cursor: cursor } = await repository.query({
			partition: 'org-1',
		})
		const issued = JSON.parse(
			Buffer.from(cursor as string, 'base64url').toString(),
		)
		const forge = (payload: Record<string, unknown>) =>
			Buffer.from(JSON.stringify(payload)).toString('base64url')
		handle.send.mockClear()

		for (const forged of [
			'!!!',
			// The raw `LastEvaluatedKey` the method used to hand out.
			forge({
				occurredAt: '2026-01-01',
				organizationId: 'org-2',
			}),
			// An edge cursor: only `findPage` issues one.
			forge({
				edge: 1,
				signature: issued.signature,
				version: 1,
			}),
			// A number where the table declares a string.
			forge({
				...issued,
				key: {
					occurredAt: 5,
				},
			}),
			// The partition, which the cursor never carries.
			forge({
				...issued,
				key: {
					...issued.key,
					organizationId: 'org-2',
				},
			}),
		]) {
			await expect(
				repository.query({
					cursor: forged,
					partition: 'org-1',
				}),
			).rejects.toMatchObject({
				code: 'database.invalid_cursor',
			})
		}

		expect(handle.send).not.toHaveBeenCalled()
	})

	it('answers an engine refusal of a cursor key as a bad request', async () => {
		const handle = createFakeConnection({
			Items: [],
			LastEvaluatedKey: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
		})
		const repository = createRepository(handle)
		const { next_cursor: cursor } = await repository.query({
			partition: 'org-1',
		})
		const refusal = Object.assign(
			new Error(
				'The provided starting key does not match the range key predicate',
			),
			{
				name: 'ValidationException',
			},
		)

		handle.send.mockRejectedValueOnce(refusal)
		const error = await repository
			.query({
				cursor,
				partition: 'org-1',
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(BadRequestError)
		expect(error).toMatchObject({
			cause: refusal,
			code: 'database.invalid_cursor',
		})

		// Without a cursor the same refusal is the server's, and stays as is.
		handle.send.mockRejectedValueOnce(refusal)
		await expect(
			repository.query({
				partition: 'org-1',
			}),
		).rejects.toBe(refusal)

		// From a cursor, any other failure stays as is too.
		const throttled = Object.assign(new Error('slow down'), {
			name: 'ProvisionedThroughputExceededException',
		})
		handle.send.mockRejectedValueOnce(throttled)
		await expect(
			repository.query({
				cursor,
				partition: 'org-1',
			}),
		).rejects.toBe(throttled)
	})

	it('reads a declared index by the index key, not the table key', async () => {
		const handle = createFakeConnection({
			Items: [],
		})
		const repository = createRepository(handle)

		await repository.query({
			index: 'byActor',
			partition: 'org-1',
			sort: {
				equal: 'actor-9',
			},
		})

		const input = handle.send.mock.calls[0][0].input

		expect(input.IndexName).toBe('byActor')
		expect(input.ExpressionAttributeNames['#sort']).toBe('actorId')
	})

	it('refuses an index the schema never declared', async () => {
		const repository = createRepository(createFakeConnection())

		await expect(
			repository.query({
				index: 'byResource' as 'byActor',
				partition: 'org-1',
			}),
		).rejects.toThrow('declares no index "byResource"')
	})

	it('refuses a cursor it did not issue', async () => {
		const repository = createRepository(createFakeConnection())

		await expect(
			repository.query({
				cursor: 'not-a-cursor',
				partition: 'org-1',
			}),
		).rejects.toThrow(refusedWith('not a cursor this table issued'))
	})

	it('refuses a findPage cursor', async () => {
		const handle = createFakeConnection({
			Items: [
				{
					actorId: 'actor-1',
					auditEventId: 'e1',
					occurredAt: '2026-01-01',
					organizationId: 'org-1',
				},
				{
					actorId: 'actor-1',
					auditEventId: 'e2',
					occurredAt: '2026-01-02',
					organizationId: 'org-1',
				},
			],
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: {
				limit: 1,
				mode: 'cursor',
			},
			partition: 'org-1',
		})

		await expect(
			repository.query({
				cursor: page.meta.next_cursor as string,
				partition: 'org-1',
			}),
		).rejects.toMatchObject({
			code: 'database.cursor_sort_mismatch',
		})
	})
})

describe('DynamoRepository writes', () => {
	it('updates by key with a plain SET and no condition', async () => {
		const handle = createFakeConnection({
			Attributes: {
				actorId: 'actor-2',
			},
		})
		const repository = createRepository(handle)

		await repository.updateById(
			{
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
			{
				actorId: 'actor-2',
			},
		)

		const input = handle.send.mock.calls[0][0].input

		expect(input.ConditionExpression).toBe(NOT_A_TEST)
		expect(input.UpdateExpression).toContain('#actorId = :actorId')
		expect(input.ReturnValues).toBe('ALL_NEW')
	})

	it('skips a key whose value is undefined in the SET', async () => {
		const handle = createFakeConnection({
			Attributes: {
				actorId: 'actor-2',
			},
		})
		const repository = createRepository(handle)

		await repository.updateById(
			{
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
			{
				action: undefined,
				actorId: 'actor-2',
			},
		)

		const input = handle.send.mock.calls[0][0].input

		expect(input.UpdateExpression).toBe('SET #actorId = :actorId')
		expect(Object.keys(input.ExpressionAttributeValues)).toEqual([
			':actorId',
			':is_test',
		])
	})

	it('chunks a batch write at the engine limit', async () => {
		const handle = createFakeConnection()
		const repository = createRepository(handle)

		await repository.insertMany(
			Array.from(
				{
					length: 26,
				},
				(_, index) => ({
					actorId: 'actor-1',
					auditEventId: `e${index}`,
					occurredAt: `2026-01-01#${index}`,
					organizationId: 'org-1',
				}),
			),
		)

		expect(handle.send).toHaveBeenCalledTimes(2)
	})
})

describe('DynamoRepository audit stamping', () => {
	it('stamps the acting principal on an insert when the table declared it', async () => {
		registerAuditActor(() => 'user-7')

		const stamped = createDynamoSchemaBuilder()
		const withAudit = stamped.table({
			attributes: {
				created_by: stamped.string().optional(),
				id: stamped.string(),
				updated_by: stamped.string().optional(),
			},
			key: {
				partition: 'id',
			},
		})
		const tables = materializeDynamoSchema({
			withAudit,
		})
		const handle = createFakeConnection()
		const repository = new DynamoRepository(
			() => handle,
			tables.withAudit as DynamoTable,
		)

		await repository.insert({
			id: 'a',
		})

		expect(handle.send.mock.calls[0][0].input.Item).toMatchObject({
			created_by: 'user-7',
		})

		registerAuditActor(undefined)
	})

	it('leaves a table that declared no audit attribute untouched', async () => {
		registerAuditActor(() => 'user-7')

		const handle = createFakeConnection()
		const repository = createRepository(handle)

		await repository.insert({
			actorId: 'actor-1',
			auditEventId: 'e1',
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		})

		expect(handle.send.mock.calls[0][0].input.Item.created_by).toBeUndefined()

		registerAuditActor(undefined)
	})
})

describe('dynamo transactions', () => {
	it('refuses an isolation level instead of ignoring it', async () => {
		await expect(
			dynamoTransaction.run(createFakeConnection(), async () => undefined, {
				isolationLevel: 'serializable',
			}),
		).rejects.toThrow('has no isolation levels')
	})

	it('buffers the writes and sends them as one atomic batch', async () => {
		const connection = createFakeConnection()

		await dynamoTransaction.run(connection, async (handle) => {
			const repository = createRepository(handle as DynamoHandle)

			await repository.insert({
				actorId: 'actor-1',
				auditEventId: 'e1',
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			})
			await repository.insert({
				actorId: 'actor-1',
				auditEventId: 'e2',
				occurredAt: '2026-01-02',
				organizationId: 'org-1',
			})
		})

		expect(connection.send).toHaveBeenCalledTimes(1)
		expect(connection.send.mock.calls[0][0].input.TransactItems).toHaveLength(2)
	})

	it('sends nothing when the operation wrote nothing', async () => {
		const connection = createFakeConnection()

		await dynamoTransaction.run(connection, async () => 'done')

		expect(connection.send).not.toHaveBeenCalled()
	})

	it('refuses a batch over the engine ceiling rather than splitting it', async () => {
		const connection = createFakeConnection()

		await expect(
			dynamoTransaction.run(connection, async (handle) => {
				const repository = createRepository(handle as DynamoHandle)

				await repository.insertMany(
					Array.from(
						{
							length: 101,
						},
						(_, index) => ({
							actorId: 'actor-1',
							auditEventId: `e${index}`,
							occurredAt: `2026-01-01#${index}`,
							organizationId: 'org-1',
						}),
					),
				)
			}),
		).rejects.toThrow("over DynamoDB's limit of 100")
	})

	it('refuses updateById inside a transaction, and says why', async () => {
		const connection = createFakeConnection()

		await expect(
			dynamoTransaction.run(connection, async (handle) => {
				const repository = createRepository(handle as DynamoHandle)

				await repository.updateById(
					{
						occurredAt: '2026-01-01',
						organizationId: 'org-1',
					},
					{
						actorId: 'actor-2',
					},
				)
			}),
		).rejects.toThrow('cannot run inside @Transactional')
	})
})

type Sent = {
	input: Record<string, unknown>
	name: string
}

function key(index: number) {
	return {
		occurredAt: `2026-01-${index}`,
		organizationId: 'org-1',
	}
}

function keys(length: number) {
	return Array.from(
		{
			length,
		},
		(_, index) => key(index),
	)
}

describe('DynamoRepository batches', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('reads many keys a hundred per BatchGetItem', async () => {
		const handle = createFakeConnection()
		handle.send.mockImplementation(async (command: Sent) => ({
			Responses: {
				'test-audit_event': (
					command.input.RequestItems as Record<
						string,
						{
							Keys: unknown[]
						}
					>
				)['test-audit_event'].Keys.map(() => ({
					auditEventId: 'e',
				})),
			},
		}))

		const found = await createRepository(handle).findManyByKeys(keys(150))

		expect(found).toHaveLength(150)
		expect(handle.send).toHaveBeenCalledTimes(2)
		expect(handle.send.mock.calls[0][0].name).toBe('BatchGet')
	})

	it('asks again for the keys the engine left unprocessed', async () => {
		const handle = createFakeConnection()
		handle.send
			.mockResolvedValueOnce({
				Responses: {
					'test-audit_event': [
						{
							auditEventId: 'first',
						},
					],
				},
				UnprocessedKeys: {
					'test-audit_event': {
						Keys: [
							key(2),
						],
					},
				},
			})
			.mockResolvedValueOnce({
				Responses: {
					'test-audit_event': [
						{
							auditEventId: 'second',
						},
					],
				},
				UnprocessedKeys: {},
			})

		const found = await createRepository(handle).findManyByKeys(keys(2))

		expect(found.map((item) => item.auditEventId)).toEqual([
			'first',
			'second',
		])
		// The retry carries exactly what came back unprocessed.
		expect(handle.send.mock.calls[1][0].input.RequestItems).toEqual({
			'test-audit_event': {
				Keys: [
					key(2),
				],
			},
		})
	})

	it('deletes many keys twenty-five per BatchWriteItem', async () => {
		const handle = createFakeConnection()
		handle.send.mockImplementation(foundOrEmpty)

		await createRepository(handle).deleteManyByKeys(keys(30))

		const batches = sentNamed(handle, 'BatchWrite').map(
			(command) =>
				(command.input.RequestItems as Record<string, unknown[]>)[
					'test-audit_event'
				],
		)

		expect(batches.map((batch) => batch.length)).toEqual([
			25,
			5,
		])
		expect(batches[0][0]).toEqual({
			DeleteRequest: {
				Key: key(0),
			},
		})
	})

	it('resends unprocessed writes on insertMany until none are left', async () => {
		const handle = createFakeConnection()
		const leftOver = {
			'test-audit_event': [
				{
					PutRequest: {
						Item: {
							auditEventId: 'e1',
						},
					},
				},
			],
		}
		handle.send
			.mockResolvedValueOnce({
				UnprocessedItems: leftOver,
			})
			.mockResolvedValueOnce({
				UnprocessedItems: {},
			})

		await createRepository(handle).insertMany([
			{
				actorId: 'actor-1',
				auditEventId: 'e1',
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
		])

		expect(handle.send).toHaveBeenCalledTimes(2)
		expect(handle.send.mock.calls[1][0].input.RequestItems).toEqual(leftOver)
	})

	it('gives up at the deadline and says how much is left', async () => {
		vi.useFakeTimers()

		const handle = createFakeConnection()
		handle.send.mockImplementation(async (command: Sent) =>
			command.name === 'BatchGet'
				? foundOrEmpty(command)
				: {
						UnprocessedItems: command.input.RequestItems,
					},
		)

		const deleting = createRepository(handle).deleteManyByKeys(keys(3))
		const settled = expect(deleting).rejects.toThrow(
			'3 items on "test-audit_event" were still unprocessed after 30s',
		)

		await vi.advanceTimersByTimeAsync(31_000)
		await settled
	})

	it('joins the atomic batch inside a transaction instead of sending', async () => {
		const connection = createFakeConnection()
		connection.send.mockImplementation(foundOrEmpty)

		await dynamoTransaction.run(connection, async (handle) => {
			await createRepository(handle as DynamoHandle).deleteManyByKeys(keys(2))
		})

		expect(connection.send).toHaveBeenCalledTimes(2)
		expect(connection.send.mock.calls[1][0].input.TransactItems).toEqual([
			{
				Delete: {
					Key: key(0),
					TableName: 'test-audit_event',
				},
			},
			{
				Delete: {
					Key: key(1),
					TableName: 'test-audit_event',
				},
			},
		])
	})
})

describe('DynamoRepository entity', () => {
	class AuditEvent {
		readonly id: string

		constructor(row: Record<string, unknown>) {
			this.id = row.auditEventId as string
		}
	}

	function createEntityRepository(handle: DynamoHandle) {
		const tables = materializeDynamoSchema({
			audit_event,
		})

		return new DynamoRepository(
			() => handle,
			tables.audit_event as DynamoTable,
			{
				entity: AuditEvent,
			},
		)
	}

	it('hydrates reads and writes', async () => {
		const handle = createFakeConnection({
			Item: {
				auditEventId: 'e1',
			},
			Items: [
				{
					auditEventId: 'e2',
				},
			],
		})
		const repository = createEntityRepository(handle)

		await expect(repository.findById(key(1))).resolves.toBeInstanceOf(
			AuditEvent,
		)
		expect(
			(
				await repository.query({
					partition: 'org-1',
				})
			).items[0],
		).toBeInstanceOf(AuditEvent)
		await expect(
			repository.insert({
				actorId: 'actor-1',
				auditEventId: 'e3',
				occurredAt: '2026-01-03',
				organizationId: 'org-1',
			}),
		).resolves.toEqual({
			id: 'e3',
		})
	})

	it('refuses soft delete, which this engine would pay for on every read', () => {
		const tables = materializeDynamoSchema({
			audit_event,
		})

		expect(
			() =>
				new DynamoRepository(
					() => createFakeConnection(),
					tables.audit_event as DynamoTable,
					{
						softDelete: 'occurredAt',
					},
				),
		).toThrow('registered softDelete, which DynamoDB tables do not support')
	})
})

describe('DynamoRepository findPage', () => {
	const cursorPage = {
		limit: 2,
		mode: 'cursor',
	} as const

	function items(...occurredAt: string[]) {
		return occurredAt.map((at) => ({
			actorId: 'actor-1',
			auditEventId: `e-${at}`,
			occurredAt: at,
			organizationId: 'org-1',
		}))
	}

	it('refuses page mode at runtime too', async () => {
		await expect(
			createRepository(createFakeConnection()).findPage({
				pagination: {
					limit: 10,
					mode: 'page',
				},
				partition: 'org-1',
			}),
		).rejects.toThrow('pages by cursor only')
	})

	it('reads one past the page and resumes from the last item', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)

		const first = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[0][0].input).toMatchObject({
			Limit: 3,
			ScanIndexForward: true,
		})
		expect(first.data.map((item) => item.occurredAt)).toEqual([
			'2026-01-01',
			'2026-01-02',
		])
		expect(first.meta).toMatchObject({
			has_more: true,
			mode: 'cursor',
		})

		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-03'),
		})

		const second = await repository.findPage({
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next',
					value: first.meta.next_cursor as string,
				},
			},
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
			occurredAt: '2026-01-02',
			organizationId: 'org-1',
		})
		expect(second.meta.has_more).toBe(false)
		expect(second.meta.previous_cursor).toBeTypeOf('string')
	})

	it('walks back by flipping the read and the page', async () => {
		const handle = createFakeConnection()
		const repository = createRepository(handle)
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-03', '2026-01-04', '2026-01-05'),
		})
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-05'),
		})
		const later = await repository.findPage({
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next',
					value: page.meta.next_cursor as string,
				},
			},
			partition: 'org-1',
		})
		// Read backwards from the later page, the engine hands the items in
		// reverse, and only two exist before it.
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-04', '2026-01-03'),
		})

		const back = await repository.findPage({
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'previous',
					value: later.meta.previous_cursor as string,
				},
			},
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[2][0].input).toMatchObject({
			ExclusiveStartKey: {
				occurredAt: '2026-01-05',
				organizationId: 'org-1',
			},
			ScanIndexForward: false,
		})
		expect(back.data.map((item) => item.occurredAt)).toEqual([
			'2026-01-03',
			'2026-01-04',
		])
		expect(back.meta.previous_cursor).toBeUndefined()
		expect(back.meta.next_cursor).toBeTypeOf('string')
	})

	it('refuses a cursor issued for another index or order', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})

		await expect(
			repository.findPage({
				direction: 'desc',
				pagination: {
					...cursorPage,
					cursor: {
						direction: 'next',
						value: page.meta.next_cursor as string,
					},
				},
				partition: 'org-1',
			}),
		).rejects.toThrow(
			refusedWith(
				'issued for another table, index, order, partition or filter',
			),
		)
		await expect(
			repository.findPage({
				pagination: {
					...cursorPage,
					cursor: {
						direction: 'next',
						value: 'garbage',
					},
				},
				partition: 'org-1',
			}),
		).rejects.toThrow(refusedWith('not a cursor this table issued'))
	})

	it('reads on past a 1 MB stop instead of ending the listing', async () => {
		const handle = createFakeConnection()
		handle.send
			.mockResolvedValueOnce({
				Items: items('2026-01-01'),
				LastEvaluatedKey: {
					occurredAt: '2026-01-01',
					organizationId: 'org-1',
				},
			})
			.mockResolvedValueOnce({
				Items: items('2026-01-02', '2026-01-03'),
			})

		const page = await createRepository(handle).findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})

		expect(handle.send).toHaveBeenCalledTimes(2)
		expect(handle.send.mock.calls[1][0].input).toMatchObject({
			ExclusiveStartKey: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
			Limit: 100,
		})
		expect(page.data).toHaveLength(2)
		expect(page.meta.has_more).toBe(true)
	})

	it('refuses, as a bad request, a cursor from another partition or of the wrong shape', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})

		await expect(
			repository.findPage({
				pagination: {
					...cursorPage,
					cursor: {
						direction: 'next',
						value: page.meta.next_cursor as string,
					},
				},
				partition: 'org-2',
			}),
		).rejects.toBeInstanceOf(BadRequestError)

		// The digest matches; the key names the partition, which the cursor
		// never carries, and lacks the sort key it always does.
		const wrongShape = Buffer.from(
			JSON.stringify({
				...JSON.parse(
					Buffer.from(page.meta.next_cursor as string, 'base64url').toString(),
				),
				key: {
					organizationId: 'org-1',
				},
			}),
		).toString('base64url')

		await expect(
			repository.findPage({
				pagination: {
					...cursorPage,
					cursor: {
						direction: 'next',
						value: wrongShape,
					},
				},
				partition: 'org-1',
			}),
		).rejects.toThrow(refusedWith('not a cursor this table issued'))
	})

	it('refuses a key value of another type than the attribute declares', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})
		const issued = JSON.parse(
			Buffer.from(page.meta.next_cursor as string, 'base64url').toString(),
		)
		handle.send.mockClear()

		for (const occurredAt of [
			5,
			true,
			null,
		]) {
			await expect(
				repository.findPage({
					pagination: {
						...cursorPage,
						cursor: {
							direction: 'next',
							value: Buffer.from(
								JSON.stringify({
									...issued,
									key: {
										occurredAt,
									},
								}),
							).toString('base64url'),
						},
					},
					partition: 'org-1',
				}),
			).rejects.toMatchObject({
				code: 'database.invalid_cursor',
			})
		}

		expect(handle.send).not.toHaveBeenCalled()
	})

	it('answers an engine refusal of a cursor key as a bad request, and only that', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})
		const fromCursor = {
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next' as const,
					value: page.meta.next_cursor as string,
				},
			},
			partition: 'org-1',
		}
		const refusal = Object.assign(
			new Error(
				'The provided starting key does not match the range key predicate',
			),
			{
				name: 'ValidationException',
			},
		)

		handle.send.mockRejectedValueOnce(refusal)
		const error = await repository
			.findPage(fromCursor)
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(BadRequestError)
		expect(error).toMatchObject({
			cause: refusal,
			code: 'database.invalid_cursor',
		})

		// A first page carries no cursor: the refusal is the server's.
		handle.send.mockRejectedValueOnce(refusal)
		await expect(
			repository.findPage({
				pagination: cursorPage,
				partition: 'org-1',
			}),
		).rejects.toBe(refusal)

		// A read resumed from the engine's own key carries no cursor either.
		handle.send
			.mockResolvedValueOnce({
				Items: [],
				LastEvaluatedKey: {
					occurredAt: '2026-01-05',
					organizationId: 'org-1',
				},
			})
			.mockRejectedValueOnce(refusal)
		await expect(repository.findPage(fromCursor)).rejects.toBe(refusal)

		// From a cursor, any other failure stays as is.
		const throttled = Object.assign(new Error('slow down'), {
			name: 'ProvisionedThroughputExceededException',
		})
		handle.send.mockRejectedValueOnce(throttled)
		await expect(repository.findPage(fromCursor)).rejects.toBe(throttled)
	})

	it('hands an empty page its cursor back the other way', async () => {
		const handle = createFakeConnection()
		handle.send
			.mockResolvedValueOnce({
				Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
			})
			.mockResolvedValueOnce({
				Items: [],
			})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			pagination: cursorPage,
			partition: 'org-1',
		})
		const cursor = page.meta.next_cursor as string

		const empty = await repository.findPage({
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next',
					value: cursor,
				},
			},
			partition: 'org-1',
		})

		expect(empty.data).toEqual([])
		expect(empty.meta.next_cursor).toBeUndefined()

		// Not the incoming key: a resume key is exclusive, and turning around
		// on it would skip the item it names. An edge cursor reads back from
		// the end of the path, with no key at all.
		const turned = JSON.parse(
			Buffer.from(empty.meta.previous_cursor as string, 'base64url').toString(),
		)

		expect(turned).toMatchObject({
			edge: 1,
		})
		expect(turned.key).toBeUndefined()

		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-03', '2026-01-02', '2026-01-01'),
		})

		const back = await repository.findPage({
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'previous',
					value: empty.meta.previous_cursor as string,
				},
			},
			partition: 'org-1',
		})
		const query = handle.send.mock.calls[2][0].input

		expect(query.ExclusiveStartKey).toBeUndefined()
		expect(query.ScanIndexForward).toBe(false)
		expect(back.data.map((item) => item.occurredAt)).toEqual([
			'2026-01-02',
			'2026-01-03',
		])
		// The empty page said nothing lies past this one.
		expect(back.meta.next_cursor).toBeUndefined()
		expect(back.meta.previous_cursor).toBeTypeOf('string')
	})

	it('resumes an index read from the table key and the index key', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03'),
		})
		const repository = createRepository(handle)
		const page = await repository.findPage({
			index: 'byActor',
			pagination: cursorPage,
			partition: 'org-1',
		})
		handle.send.mockResolvedValueOnce({
			Items: [],
		})

		await repository.findPage({
			index: 'byActor',
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next',
					value: page.meta.next_cursor as string,
				},
			},
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
			actorId: 'actor-1',
			occurredAt: '2026-01-02',
			organizationId: 'org-1',
		})
	})

	it('carries neither the partition nor the filter, so their length never reaches the cap', async () => {
		const partition = 'é'.repeat(1000)
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03').map((item) => ({
				...item,
				organizationId: partition,
			})),
		})
		const repository = createRepository(handle)
		const filter = {
			occurredAt: {
				operator: 'equal',
				value: 'x'.repeat(3000),
			},
		} as never
		const page = await repository.findPage({
			filter,
			pagination: cursorPage,
			partition,
		})
		const cursor = page.meta.next_cursor as string

		expect(cursor.length).toBeLessThanOrEqual(maxCursorLength)
		expect(
			JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
		).toEqual({
			key: {
				occurredAt: '2026-01-02',
			},
			signature: expect.stringMatching(/^[\w-]{43}$/),
			version: 1,
		})
		expect(
			CursorPaginationSchema().parse({
				next_cursor: cursor,
			}).cursor?.value,
		).toBe(cursor)

		handle.send.mockResolvedValueOnce({
			Items: [],
		})

		await repository.findPage({
			filter,
			pagination: {
				...cursorPage,
				cursor: {
					direction: 'next',
					value: cursor,
				},
			},
			partition,
		})

		// The request puts the partition back into the resume key.
		expect(handle.send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
			occurredAt: '2026-01-02',
			organizationId: partition,
		})
		await expect(
			repository.findPage({
				pagination: {
					...cursorPage,
					cursor: {
						direction: 'next',
						value: cursor,
					},
				},
				partition,
			}),
		).rejects.toThrow(
			refusedWith(
				'issued for another table, index, order, partition or filter',
			),
		)
	})

	it('refuses to issue a cursor whose resume key cannot fit the cap', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValueOnce({
			Items: items('2026-01-01', '2026-01-02', '2026-01-03').map((item) => ({
				...item,
				actorId: 'a'.repeat(1000),
				occurredAt: `${item.occurredAt}${'t'.repeat(3000)}`,
			})),
		})

		await expect(
			createRepository(handle).findPage({
				index: 'byActor',
				pagination: cursorPage,
				partition: 'org-1',
			}),
		).rejects.toThrow(`past the ${maxCursorLength} a cursor may have`)
	})

	it('turns a date range on the sort key into an inclusive BETWEEN', async () => {
		const handle = createFakeConnection({
			Items: [],
		})

		await createRepository(handle).findPage({
			filter: {
				occurredAt: {
					operator: 'equal',
					value: {
						date: '2026-10-23',
						kind: 'date',
					},
				},
			},
			pagination: cursorPage,
			partition: 'org-1',
			timeZone: 'UTC',
		})

		const input = handle.send.mock.calls[0][0].input

		expect(input.KeyConditionExpression).toBe(
			'#partition = :partition AND #sort BETWEEN :sortFrom AND :sortTo',
		)
		expect(input.ExpressionAttributeValues).toMatchObject({
			':sortFrom': '2026-10-23T00:00:00.000Z',
			// The day ends before midnight: the exclusive end, a millisecond in.
			':sortTo': '2026-10-23T23:59:59.999Z',
		})
	})

	it('refuses what a key condition cannot say', async () => {
		const repository = createRepository(createFakeConnection())

		await expect(
			repository.findPage({
				filter: {
					actorId: {
						operator: 'equal',
						value: 1,
					},
				} as never,
				pagination: cursorPage,
				partition: 'org-1',
			}),
		).rejects.toThrow('filters the sort key of the path it reads')
		await expect(
			repository.findPage({
				filter: {
					occurredAt: {
						greaterThan: 1,
						lessThan: 5,
						operator: 'range',
					},
				} as never,
				pagination: cursorPage,
				partition: 'org-1',
			}),
		).rejects.toThrow('exclusive end has no key condition')
	})

	it('translates a single number bound to one comparison', async () => {
		const handle = createFakeConnection({
			Items: [],
		})

		await createRepository(handle).findPage({
			filter: {
				occurredAt: {
					greaterThan: 5,
					operator: 'range',
				},
			} as never,
			pagination: cursorPage,
			partition: 'org-1',
		})

		expect(handle.send.mock.calls[0][0].input.KeyConditionExpression).toBe(
			'#partition = :partition AND #sort > :sort',
		)
	})
})

describe('DynamoRepository insert', () => {
	it('writes only a new key, and says so on a duplicate', async () => {
		const handle = createFakeConnection()
		const repository = createRepository(handle)
		const item = {
			actorId: 'actor-1',
			auditEventId: 'e1',
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		}

		await repository.insert(item)

		expect(handle.send.mock.calls[0][0].input).toMatchObject({
			ConditionExpression: 'attribute_not_exists(#partition)',
			ExpressionAttributeNames: {
				'#partition': 'organizationId',
			},
		})

		handle.send.mockRejectedValueOnce(
			Object.assign(new Error('exists'), {
				name: 'ConditionalCheckFailedException',
			}),
		)

		const error = await repository
			.insert(item)
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(ConflictError)
		expect(error).toMatchObject({
			code: 'database.duplicate_key',
			key: {
				occurredAt: '2026-01-01',
				organizationId: 'org-1',
			},
			statusCode: 409,
			table: 'audit_event',
		})
		expect((error as ConflictError).metadata).toBeUndefined()
	})

	it('keeps upsert an overwrite: every declared attribute set or removed', async () => {
		const handle = createFakeConnection()

		await createRepository(handle).upsert({
			actorId: 'actor-1',
			auditEventId: 'e1',
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		})

		const input = handle.send.mock.calls[0][0].input

		expect(handle.send.mock.calls[0][0].name).toBe('Update')
		expect(input.ConditionExpression).toBe(NOT_A_TEST)
		expect(input.Key).toEqual({
			occurredAt: '2026-01-01',
			organizationId: 'org-1',
		})
		// `is_test` is the one kept attribute: written on the first write only.
		expect(input.UpdateExpression).toBe(
			'SET #a0 = :v0, #a1 = :v1, #a3 = if_not_exists(#a3, :v3) REMOVE #a2',
		)
		expect(input.ExpressionAttributeNames).toEqual({
			'#a0': 'actorId',
			'#a1': 'auditEventId',
			'#a2': 'version',
			'#a3': 'is_test',
			'#is_test': 'is_test',
		})
		expect(input.ExpressionAttributeValues[':v3']).toBe(false)
	})

	it('keeps created_by on an overwrite and stamps updated_by', async () => {
		registerAuditActor(() => 'user-9')

		const stamped = createDynamoSchemaBuilder()
		const tables = materializeDynamoSchema({
			withAudit: stamped.table({
				attributes: {
					created_by: stamped.string().optional(),
					id: stamped.string(),
					name: stamped.string(),
					updated_by: stamped.string().optional(),
				},
				key: {
					partition: 'id',
				},
			}),
		})
		const handle = createFakeConnection()
		const repository = new DynamoRepository(
			() => handle,
			tables.withAudit as DynamoTable,
		)

		try {
			await repository.upsert({
				id: 'a',
				name: 'A',
			})

			const input = handle.send.mock.calls[0][0].input
			const placeholder = (attribute: string) =>
				Object.entries(
					input.ExpressionAttributeNames as Record<string, string>,
				).find(([, name]) => name === attribute)?.[0]
			const created = placeholder('created_by')
			const updated = placeholder('updated_by')

			expect(input.UpdateExpression).toContain(
				`${created} = if_not_exists(${created}, `,
			)
			expect(input.UpdateExpression).toMatch(new RegExp(`${updated} = :v\\d+`))
			expect(Object.values(input.ExpressionAttributeValues)).toEqual(
				expect.arrayContaining([
					'user-9',
				]),
			)

			// Inside a transaction the same update joins the batch.
			const connection = createFakeConnection()

			await dynamoTransaction.run(connection, async (transaction) => {
				await new DynamoRepository(
					() => transaction as DynamoHandle,
					tables.withAudit as DynamoTable,
				).upsert({
					id: 'b',
					name: 'B',
				})
			})

			expect(
				connection.send.mock.calls[0][0].input.TransactItems[0].Update
					.UpdateExpression,
			).toContain('if_not_exists')
		} finally {
			registerAuditActor(undefined)
		}
	})

	it('carries the condition into a transaction and reports the conflict', async () => {
		const connection = createFakeConnection()
		connection.send.mockRejectedValueOnce(
			Object.assign(new Error('cancelled'), {
				CancellationReasons: [
					{
						Code: 'ConditionalCheckFailed',
					},
				],
				name: 'TransactionCanceledException',
			}),
		)

		const error = await dynamoTransaction
			.run(connection, async (handle) => {
				await createRepository(handle as DynamoHandle).insert({
					actorId: 'actor-1',
					auditEventId: 'e1',
					occurredAt: '2026-01-01',
					organizationId: 'org-1',
				})
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(ConflictError)
		expect(error).toMatchObject({
			code: 'database.transaction_conflict',
			reasons: expect.arrayContaining([
				'ConditionalCheckFailed',
			]),
			statusCode: 409,
		})
		expect((error as ConflictError).metadata).toBeUndefined()
		expect(
			connection.send.mock.calls[0][0].input.TransactItems[0].Put,
		).toMatchObject({
			ConditionExpression: 'attribute_not_exists(#partition)',
		})
	})
})

describe('DynamoRepository de-duplication', () => {
	it('asks for a repeated key once', async () => {
		const handle = createFakeConnection()
		handle.send.mockResolvedValue({})

		await createRepository(handle).findManyByKeys([
			key(1),
			key(1),
			key(2),
		])

		expect(
			handle.send.mock.calls[0][0].input.RequestItems['test-audit_event'].Keys,
		).toEqual([
			key(1),
			key(2),
		])
	})

	it('deletes a repeated key once, and writes the last of a repeated item', async () => {
		const handle = createFakeConnection()
		handle.send.mockImplementation(foundOrEmpty)
		const repository = createRepository(handle)

		await repository.deleteManyByKeys([
			key(1),
			key(1),
		])
		await repository.insertMany([
			{
				...key(1),
				actorId: 'first',
				auditEventId: 'e1',
			},
			{
				...key(1),
				actorId: 'last',
				auditEventId: 'e1',
			},
		])

		expect(
			handle.send.mock.calls[1][0].input.RequestItems['test-audit_event'],
		).toHaveLength(1)
		expect(
			handle.send.mock.calls[2][0].input.RequestItems['test-audit_event'],
		).toEqual([
			{
				PutRequest: {
					Item: {
						...key(1),
						actorId: 'last',
						auditEventId: 'e1',
						is_test: false,
					},
				},
			},
		])
	})
})

describe('DynamoRepository update(entity)', () => {
	const tracked = createDynamoSchemaBuilder()
	const profile = tracked.table({
		attributes: {
			bio: tracked.string().optional(),
			name: tracked.string(),
			orgId: tracked.string(),
			profileId: tracked.string(),
			updated_at: tracked.string(),
			updated_by: tracked.string().optional(),
		},
		key: {
			partition: 'orgId',
			sort: 'profileId',
		},
	})
	const counter = tracked.table({
		attributes: {
			counterId: tracked.string(),
			total: tracked.number(),
			updated_at: tracked.number(),
		},
		key: {
			partition: 'counterId',
		},
	})
	const plain = tracked.table({
		attributes: {
			label: tracked.string(),
			plainId: tracked.string(),
		},
		key: {
			partition: 'plainId',
		},
	})
	const tables = materializeDynamoSchema({
		counter,
		plain,
		profile,
	})

	type ProfileRow = {
		bio?: string | null
		is_test: boolean
		name: string
		orgId: string
		profileId: string
		updated_at: string
		updated_by?: string
	}

	class Profile extends TrackedEntity {
		bio!: string | null
		is_test!: boolean
		name!: string
		orgId!: string
		profileId!: string
		updated_at!: string
		updated_by!: string | null

		constructor(row: ProfileRow) {
			super()
			this.bio = row.bio ?? null
			this.is_test = row.is_test
			this.name = row.name
			this.orgId = row.orgId
			this.profileId = row.profileId
			this.updated_at = row.updated_at
			this.updated_by = row.updated_by ?? null
		}

		rename(name: string): void {
			this.name = name
		}
	}

	/** The same item, holding its version as a `Date`. */
	class DatedProfile extends TrackedEntity {
		name!: string
		orgId!: string
		profileId!: string
		updated_at!: Date

		constructor(row: ProfileRow) {
			super()
			this.name = row.name
			this.orgId = row.orgId
			this.profileId = row.profileId
			this.updated_at = new Date(row.updated_at)
		}
	}

	class Counter extends TrackedEntity {
		counterId!: string
		total!: number
		updated_at!: number

		constructor(row: {
			counterId: string
			total: number
			updated_at: number
		}) {
			super()
			this.counterId = row.counterId
			this.total = row.total
			this.updated_at = row.updated_at
		}
	}

	class Plain extends TrackedEntity {
		label!: string
		plainId!: string

		constructor(row: {
			label: string
			plainId: string
		}) {
			super()
			this.label = row.label
			this.plainId = row.plainId
		}
	}

	const LOADED = '2026-01-01T00:00:00.000Z'
	const stored: ProfileRow = {
		bio: 'first',
		is_test: false,
		name: 'Ana',
		orgId: 'org-1',
		profileId: 'p-1',
		updated_at: LOADED,
	}

	/**
	 * A connection that answers a `Get` with `item` and an `Update` with the
	 * item the expression would leave — or with `updateError`.
	 */
	function createItemConnection(
		item: Record<string, unknown> | undefined,
		updateError?: Error,
	) {
		const handle = createFakeConnection()

		handle.send.mockImplementation(async (command: Sent) => {
			if (command.name === 'Get') {
				return {
					Item: item,
				}
			}

			if (command.name !== 'Update') {
				return {}
			}

			if (updateError) {
				throw updateError
			}

			const input = command.input as {
				ExpressionAttributeNames: Record<string, string>
				ExpressionAttributeValues?: Record<string, unknown>
				UpdateExpression: string
			}
			const next: Record<string, unknown> = {
				...item,
			}
			const [, setPart = '', removePart = ''] =
				/^(?:SET (.*?))?(?: ?REMOVE (.*))?$/.exec(input.UpdateExpression) ?? []

			for (const assignment of setPart.split(', ').filter(Boolean)) {
				const [name, value] = assignment.split(' = ')
				next[input.ExpressionAttributeNames[name]] =
					input.ExpressionAttributeValues?.[value]
			}

			for (const name of removePart.split(', ').filter(Boolean)) {
				delete next[input.ExpressionAttributeNames[name]]
			}

			return {
				Attributes: next,
			}
		})

		return handle
	}

	function repositoryOf(
		handle: DynamoHandle,
		table: DynamoTable,
		entity: new (row: never) => object,
	) {
		return new DynamoRepository(() => handle, table, {
			entity,
		})
	}

	async function loadProfile(handle: DynamoHandle) {
		const repository = repositoryOf(
			handle,
			tables.profile as DynamoTable,
			Profile,
		)
		const loaded = (await repository.findById({
			orgId: 'org-1',
			profileId: 'p-1',
		})) as unknown as Profile

		return {
			loaded,
			repository,
		}
	}

	function updateInput(handle: { send: ReturnType<typeof vi.fn> }) {
		const call = handle.send.mock.calls.find(
			([command]) => (command as Sent).name === 'Update',
		)

		return (call?.[0] as Sent | undefined)?.input as Record<string, unknown>
	}

	const stale = () =>
		Object.assign(new Error('The conditional request failed'), {
			name: 'ConditionalCheckFailedException',
		})

	afterEach(() => {
		vi.useRealTimers()
		registerAuditActor(undefined)
	})

	it('tracks the entities every read hydrates', async () => {
		const handle = createItemConnection(stored)
		const { loaded } = await loadProfile(handle)

		expect(loaded).toBeInstanceOf(Profile)
		expect(isTrackedEntity(loaded)).toBe(true)
		expect(loaded.isDirty()).toBe(false)

		loaded.rename('Bia')

		expect(loaded.changes()).toEqual({
			name: {
				after: 'Bia',
				before: 'Ana',
			},
		})

		handle.send.mockResolvedValue({
			Items: [
				stored,
			],
			Responses: {
				'test-profile': [
					stored,
				],
			},
		})

		const repository = repositoryOf(
			handle,
			tables.profile as DynamoTable,
			Profile,
		)
		const listed = await repository.query({
			partition: 'org-1',
		})
		const batch = await repository.findManyByKeys([
			{
				orgId: 'org-1',
				profileId: 'p-1',
			},
		])
		const page = await repository.findPage({
			pagination: {
				limit: 5,
				mode: 'cursor',
			},
			partition: 'org-1',
		})

		for (const entity of [
			listed.items[0],
			batch[0],
			page.data[0],
		]) {
			expect(isTrackedEntity(entity as object)).toBe(true)
		}
	})

	it('writes nothing for a clean entity and hands back the same instance', async () => {
		const handle = createItemConnection(stored)
		const { loaded, repository } = await loadProfile(handle)

		handle.send.mockClear()

		await expect(repository.update(loaded)).resolves.toBe(loaded)
		expect(handle.send).not.toHaveBeenCalled()
	})

	it('writes only the dirty attributes, conditioned on the loaded version', async () => {
		vi.useFakeTimers({
			now: new Date('2026-06-01T12:00:00.000Z'),
			toFake: [
				'Date',
			],
		})
		registerAuditActor(() => 'user-9')

		const handle = createItemConnection(stored)
		const { loaded, repository } = await loadProfile(handle)

		loaded.rename('Bia')

		const result = await repository.update(loaded)
		const input = updateInput(handle)

		expect(result).toBe(loaded)
		expect(input).toMatchObject({
			ConditionExpression: `attribute_exists(#key) AND #version = :version AND (${NOT_A_TEST})`,
			Key: {
				orgId: 'org-1',
				profileId: 'p-1',
			},
			ReturnValues: 'ALL_NEW',
			TableName: 'test-profile',
			UpdateExpression: 'SET #a0 = :a0, #a1 = :a1, #a2 = :a2',
		})
		expect(input.ExpressionAttributeNames).toEqual({
			'#a0': 'name',
			'#a1': 'updated_by',
			'#a2': 'updated_at',
			'#is_test': 'is_test',
			'#key': 'orgId',
			'#version': 'updated_at',
		})
		expect(input.ExpressionAttributeValues).toEqual({
			':a0': 'Bia',
			':a1': 'user-9',
			':a2': '2026-06-01T12:00:00.000Z',
			':is_test': true,
			':version': LOADED,
		})
		// Refreshed from the written item, with a fresh snapshot.
		expect(loaded.updated_at).toBe('2026-06-01T12:00:00.000Z')
		expect(loaded.updated_by).toBe('user-9')
		expect(loaded.isDirty()).toBe(false)
		expect(loaded.changes()).toEqual({})
	})

	it('removes an attribute cleared to null or undefined', async () => {
		const handle = createItemConnection(stored)
		const { loaded, repository } = await loadProfile(handle)

		loaded.bio = undefined as never

		await repository.update(loaded)

		const input = updateInput(handle)

		expect(input.UpdateExpression).toBe('SET #a1 = :a1 REMOVE #a0')
		expect(input.ExpressionAttributeNames).toMatchObject({
			'#a0': 'bio',
			'#a1': 'updated_at',
		})
		expect(loaded.bio).toBeNull()
		expect(loaded.isDirty()).toBe(false)
	})

	it('writes the version alone with touch', async () => {
		const handle = createItemConnection(stored)
		const { loaded, repository } = await loadProfile(handle)

		await repository.update(loaded, {
			touch: true,
		})

		const input = updateInput(handle)

		expect(input.UpdateExpression).toBe('SET #a0 = :a0')
		expect(input.ExpressionAttributeNames).toMatchObject({
			'#a0': 'updated_at',
		})
		expect(loaded.updated_at > LOADED).toBe(true)
	})

	it('keeps the version strictly increasing past a clock behind it', async () => {
		const ahead = Date.now() + 60_000
		const handle = createItemConnection({
			counterId: 'c-1',
			total: 1,
			updated_at: ahead,
		})
		const repository = repositoryOf(
			handle,
			tables.counter as DynamoTable,
			Counter,
		)
		const loaded = (await repository.findById({
			counterId: 'c-1',
		})) as unknown as Counter

		loaded.total = 2

		await repository.update(loaded)

		expect(updateInput(handle).ExpressionAttributeValues).toEqual({
			':a0': 2,
			':a1': ahead + 1,
			':is_test': true,
			':version': ahead,
		})
		expect(loaded.updated_at).toBe(ahead + 1)
	})

	it('compares an entity holding its version as a Date by the stored form', async () => {
		const handle = createItemConnection(stored)
		const repository = repositoryOf(
			handle,
			tables.profile as DynamoTable,
			DatedProfile,
		)
		const loaded = (await repository.findById({
			orgId: 'org-1',
			profileId: 'p-1',
		})) as unknown as DatedProfile

		loaded.name = 'Bia'

		await repository.update(loaded)

		expect(updateInput(handle).ExpressionAttributeValues).toMatchObject({
			':version': LOADED,
		})
		expect(loaded.updated_at).toBeInstanceOf(Date)
		expect(loaded.updated_at.getTime()).toBeGreaterThan(Date.parse(LOADED))
	})

	it('is last-writer-wins on a table without a version', async () => {
		const handle = createItemConnection({
			label: 'a',
			plainId: 'x',
		})
		const repository = repositoryOf(handle, tables.plain as DynamoTable, Plain)
		const loaded = (await repository.findById({
			plainId: 'x',
		})) as unknown as Plain

		loaded.label = 'b'

		await repository.update(loaded)

		const input = updateInput(handle)

		expect(input.ConditionExpression).toBe(
			`attribute_exists(#key) AND (${NOT_A_TEST})`,
		)
		expect(input.UpdateExpression).toBe('SET #a0 = :a0')
		expect(loaded.label).toBe('b')
	})

	it('reads the item back on touch when there is nothing to stamp', async () => {
		const handle = createItemConnection({
			label: 'a',
			plainId: 'x',
		})
		const repository = repositoryOf(handle, tables.plain as DynamoTable, Plain)
		const loaded = (await repository.findById({
			plainId: 'x',
		})) as unknown as Plain

		await expect(
			repository.update(loaded, {
				touch: true,
			}),
		).resolves.toBe(loaded)
		expect(updateInput(handle)).toBeUndefined()

		handle.send.mockResolvedValue({})

		await expect(
			repository.update(loaded, {
				touch: true,
			}),
		).rejects.toBeInstanceOf(RecordNotFoundError)
	})

	it('refuses an item another write changed since with DatabaseStaleRecordError', async () => {
		const handle = createItemConnection(stored, stale())
		const { loaded, repository } = await loadProfile(handle)

		loaded.rename('Bia')

		const refusal = (await repository
			.update(loaded)
			.catch((error: unknown) => error)) as DatabaseStaleRecordError

		expect(refusal).toBeInstanceOf(DatabaseStaleRecordError)
		expect(refusal).toBeInstanceOf(ConflictError)
		expect(refusal.code).toBe('database.stale_record')
		expect(refusal.table).toBe('profile')
		// Nothing was written, and the entity keeps its edit.
		expect(loaded.isDirty()).toBe(true)
	})

	it('answers a missing item with RecordNotFoundError, never creating it', async () => {
		const handle = createItemConnection(stored, stale())
		const { loaded, repository } = await loadProfile(handle)

		handle.send.mockImplementation(async (command: Sent) => {
			if (command.name === 'Update') {
				throw stale()
			}

			return {}
		})
		loaded.rename('Bia')

		await expect(repository.update(loaded)).rejects.toBeInstanceOf(
			RecordNotFoundError,
		)
	})

	it('passes any other engine failure through', async () => {
		const handle = createItemConnection(stored, new Error('throttled'))
		const { loaded, repository } = await loadProfile(handle)

		loaded.rename('Bia')

		await expect(repository.update(loaded)).rejects.toThrow('throttled')
	})

	it('refuses an entity no repository loaded, or not this table’s', async () => {
		const handle = createItemConnection(stored)
		const { repository } = await loadProfile(handle)

		await expect(repository.update(new Profile(stored))).rejects.toThrow(
			/no repository loaded/,
		)
		await expect(
			repository.update(
				new Plain({
					label: 'a',
					plainId: 'x',
				}) as never,
			),
		).rejects.toThrow('takes the entity this table registered (Profile)')
		await expect(
			new DynamoRepository(() => handle, tables.profile as DynamoTable).update(
				{},
			),
		).rejects.toThrow('and it registered none')
	})

	it('refuses a changed key, a hand-set version, an undeclared attribute or is_test', async () => {
		const handle = createItemConnection(stored)

		for (const [field, value, message] of [
			[
				'profileId',
				'p-2',
				'the key never changes',
			],
			[
				'updated_at',
				'2030-01-01T00:00:00.000Z',
				'the repository stamps updated_at',
			],
			[
				'nickname',
				'bee',
				'not a declared attribute',
			],
			[
				'is_test',
				true,
				'which no caller writes',
			],
		] as const) {
			const { loaded, repository } = await loadProfile(handle)

			;(loaded as unknown as Record<string, unknown>)[field] = value

			// `nickname` is not a field the snapshot holds: make it one.
			if (field === 'nickname') {
				;(loaded as unknown as Record<string, unknown>)[field] = undefined
				trackEntity(loaded)
				;(loaded as unknown as Record<string, unknown>)[field] = value
			}

			await expect(repository.update(loaded)).rejects.toThrow(message)
		}

		expect(updateInput(handle)).toBeUndefined()
	})

	it('refuses an entity without its key attributes', async () => {
		const handle = createItemConnection(stored)
		const { loaded, repository } = await loadProfile(handle)

		Object.defineProperty(loaded, 'orgId', {
			enumerable: false,
			value: undefined,
		})
		loaded.rename('Bia')

		await expect(repository.update(loaded)).rejects.toThrow(
			'without its key attribute "orgId"',
		)
	})

	it('refuses to run inside a transaction, and says why', async () => {
		const connection = createItemConnection(stored)
		const { loaded } = await loadProfile(connection)

		loaded.rename('Bia')

		await expect(
			dynamoTransaction.run(connection, async (handle) =>
				repositoryOf(
					handle as DynamoHandle,
					tables.profile as DynamoTable,
					Profile,
				).update(loaded),
			),
		).rejects.toThrow('update cannot run inside @Transactional')
	})

	it('stamps the version on every other write that leaves it out', async () => {
		vi.useFakeTimers({
			now: new Date('2026-06-01T12:00:00.000Z'),
			toFake: [
				'Date',
			],
		})

		const handle = createItemConnection(stored)
		const repository = new DynamoRepository(
			() => handle,
			tables.profile as DynamoTable,
		)
		const row = {
			name: 'Ana',
			orgId: 'org-1',
			profileId: 'p-1',
		}

		await repository.insert(row)
		await repository.insert({
			...row,
			updated_at: LOADED,
		})
		await repository.upsert(row)
		await repository.updateById(
			{
				orgId: 'org-1',
				profileId: 'p-1',
			},
			{
				name: 'Bia',
			},
		)

		const sent = handle.send.mock.calls.map(
			([command]) => (command as Sent).input,
		)

		expect((sent[0].Item as Record<string, unknown>).updated_at).toBe(
			'2026-06-01T12:00:00.000Z',
		)
		// A caller's value is kept.
		expect((sent[1].Item as Record<string, unknown>).updated_at).toBe(LOADED)
		// An update moves it from the clock, conditioned on the stored one
		// being older.
		for (const update of [
			sent[2],
			sent[3],
		]) {
			expect(update.ConditionExpression).toBe(
				`(attribute_not_exists(#version) OR #version < :version) AND (${NOT_A_TEST})`,
			)
			expect(update.ExpressionAttributeValues).toMatchObject({
				':version': '2026-06-01T12:00:00.000Z',
			})
		}
	})

	it("stamps the version on every insertMany item that leaves it out, and keeps a caller's", async () => {
		vi.useFakeTimers({
			now: new Date('2026-06-01T12:00:00.000Z'),
			toFake: [
				'Date',
			],
		})

		const handle = createItemConnection(undefined)
		const repository = new DynamoRepository(
			() => handle,
			tables.profile as DynamoTable,
		)

		const written = await repository.insertMany([
			{
				name: 'Ana',
				orgId: 'org-1',
				profileId: 'p-1',
			},
			{
				name: 'Bia',
				orgId: 'org-1',
				profileId: 'p-2',
				updated_at: LOADED,
			},
		])

		const [command] = handle.send.mock.calls[0] as [
			Sent,
		]
		const items = (
			(command.input.RequestItems as Record<string, unknown[]>)[
				'test-profile'
			] as {
				PutRequest: {
					Item: Record<string, unknown>
				}
			}[]
		).map((request) => request.PutRequest.Item)

		expect(command.name).toBe('BatchWrite')
		expect(items.map((item) => item.updated_at)).toEqual([
			'2026-06-01T12:00:00.000Z',
			LOADED,
		])
		expect(written.map((item) => item.updated_at)).toEqual([
			'2026-06-01T12:00:00.000Z',
			LOADED,
		])

		// A number version is epoch milliseconds.
		const counters = createItemConnection(undefined)

		await new DynamoRepository(
			() => counters,
			tables.counter as DynamoTable,
		).insertMany([
			{
				counterId: 'c-1',
				total: 0,
			},
		])

		const [counterCommand] = counters.send.mock.calls[0] as [
			Sent,
		]

		expect(
			(
				(counterCommand.input.RequestItems as Record<string, unknown[]>)[
					'test-counter'
				] as {
					PutRequest: {
						Item: Record<string, unknown>
					}
				}[]
			)[0].PutRequest.Item.updated_at,
		).toBe(Date.parse('2026-06-01T12:00:00.000Z'))
	})
})

describe('DynamoRepository version moves strictly forward', () => {
	const versioned = createDynamoSchemaBuilder()
	const tables = materializeDynamoSchema({
		counter: versioned.table({
			attributes: {
				counterId: versioned.string(),
				total: versioned.number(),
				updated_at: versioned.number(),
			},
			key: {
				partition: 'counterId',
			},
		}),
		profile: versioned.table({
			attributes: {
				name: versioned.string(),
				profileId: versioned.string(),
				updated_at: versioned.string(),
			},
			key: {
				partition: 'profileId',
			},
		}),
	})
	const NOW = Date.parse('2026-06-01T12:00:00.000Z')

	type Stored = {
		item: Record<string, unknown> | undefined
	}

	/**
	 * A connection that keeps one item and applies an `Update` only when its
	 * condition holds — evaluated the way the engine would, for the few
	 * conditions the repository writes.
	 */
	function createStore(initial: Record<string, unknown> | undefined) {
		const handle = createFakeConnection()
		const store: Stored = {
			item: initial
				? {
						...initial,
					}
				: undefined,
		}

		const holds = (
			condition: string | undefined,
			names: Record<string, string>,
			values: Record<string, unknown>,
		): boolean => {
			if (!condition) {
				return true
			}

			const item = store.item
			const attribute = (name: string) => item?.[names[name]]

			return condition
				.replace(/[()]/g, '')
				.split(' AND ')
				.every((clause) =>
					clause.split(' OR ').some((term) => {
						const presence = /^attribute_(not_)?exists(#\w+)$/.exec(term.trim())

						if (presence) {
							return (attribute(presence[2]) === undefined) === !!presence[1]
						}

						const [left, operator, right] = term.trim().split(' ')
						const stored = attribute(left)
						const given = values[right]

						if (operator === '=') {
							return stored === given
						}

						if (operator === '<>') {
							return stored !== given
						}

						return (
							typeof stored === typeof given &&
							(stored as number | string) < (given as number | string)
						)
					}),
				)
		}

		handle.send.mockImplementation(async (command: Sent) => {
			const input = command.input as {
				ConditionExpression?: string
				ExpressionAttributeNames?: Record<string, string>
				ExpressionAttributeValues?: Record<string, unknown>
				Key: Record<string, unknown>
				UpdateExpression: string
			}

			if (command.name === 'Get') {
				return {
					Item: store.item,
				}
			}

			if (command.name !== 'Update') {
				return {}
			}

			const names = input.ExpressionAttributeNames ?? {}
			const values = input.ExpressionAttributeValues ?? {}

			if (!holds(input.ConditionExpression, names, values)) {
				throw Object.assign(new Error('The conditional request failed'), {
					name: 'ConditionalCheckFailedException',
				})
			}

			const next: Record<string, unknown> = {
				...input.Key,
				...store.item,
			}
			const [, setPart = ''] =
				/^(?:SET (.*?))?(?: ?REMOVE (.*))?$/.exec(input.UpdateExpression) ?? []

			for (const assignment of setPart.split(', ').filter(Boolean)) {
				const [name, value] = assignment.split(' = ')
				const kept = /^if_not_exists\((#\w+), (:\w+)\)$/.exec(value)

				next[names[name]] = kept
					? (next[names[kept[1]]] ?? values[kept[2]])
					: values[value]
			}

			store.item = next

			return {
				Attributes: next,
			}
		})

		return {
			handle,
			store,
		}
	}

	const sentOf = (
		handle: {
			send: ReturnType<typeof vi.fn>
		},
		name: string,
	) =>
		handle.send.mock.calls
			.map(([command]) => command as Sent)
			.filter((command) => command.name === name)
			.map((command) => command.input as Record<string, unknown>)

	function counters(handle: DynamoHandle) {
		return new DynamoRepository(() => handle, tables.counter as DynamoTable)
	}

	afterEach(() => {
		vi.useRealTimers()
	})

	function freezeClock() {
		vi.useFakeTimers({
			now: NOW,
			toFake: [
				'Date',
			],
		})
	}

	it('updateById moves a version written in the same millisecond past it, so a stale update(entity) is refused', async () => {
		freezeClock()

		// Read at `NOW`, then another write lands in the same millisecond.
		const { handle, store } = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW,
		})

		await counters(handle).updateById(
			{
				counterId: 'c-1',
			},
			{
				total: 1,
			},
		)

		const updates = sentOf(handle, 'Update')
		const reads = sentOf(handle, 'Get')

		// The clock alone would not move it: refused, read again, retried.
		expect(updates).toHaveLength(2)
		expect(updates[0].ExpressionAttributeValues).toMatchObject({
			':version': NOW,
		})
		expect(reads).toEqual([
			expect.objectContaining({
				ConsistentRead: true,
			}),
		])
		expect(updates[1]).toMatchObject({
			ConditionExpression: `(#version = :current) AND (${NOT_A_TEST})`,
			ExpressionAttributeValues: {
				':current': NOW,
				':version': NOW + 1,
			},
		})
		expect(store.item?.updated_at).toBe(NOW + 1)
		expect(store.item?.total).toBe(1)
	})

	it('upsert moves the version the same way, and keeps created_by and is_test', async () => {
		freezeClock()

		const { handle, store } = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW + 5,
		})

		const written = await counters(handle).upsert({
			counterId: 'c-1',
			total: 2,
		})

		const updates = sentOf(handle, 'Update')

		expect(updates[0].ConditionExpression).toBe(
			`(attribute_not_exists(#version) OR #version < :version) AND (${NOT_A_TEST})`,
		)
		// A clock behind the stored version (another writer's) is not enough.
		expect(updates[1]).toMatchObject({
			ConditionExpression: `(#version = :current) AND (${NOT_A_TEST})`,
			ExpressionAttributeValues: {
				':current': NOW + 5,
				':version': NOW + 6,
			},
		})
		expect(written.updated_at).toBe(NOW + 6)
		expect(store.item?.total).toBe(2)
	})

	it("upsert writes a caller's version on a new key only, and restamps it over an existing one", async () => {
		freezeClock()

		const fresh = createStore(undefined)

		await counters(fresh.handle).upsert({
			counterId: 'c-1',
			total: 0,
			updated_at: 42,
		})

		expect(sentOf(fresh.handle, 'Update')[0]).toMatchObject({
			ConditionExpression: `(attribute_not_exists(#key)) AND (${NOT_A_TEST})`,
			ExpressionAttributeValues: {
				':version': 42,
			},
		})
		expect(fresh.store.item?.updated_at).toBe(42)

		const existing = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW - 10,
		})

		await counters(existing.handle).upsert({
			counterId: 'c-1',
			total: 1,
			updated_at: 42,
		})

		const updates = sentOf(existing.handle, 'Update')

		expect(updates).toHaveLength(2)
		expect(updates[1].ExpressionAttributeValues).toMatchObject({
			':version': NOW,
		})
		expect(existing.store.item?.updated_at).toBe(NOW)
	})

	it('upsert inside a transaction conditions the queued update on the version it read', async () => {
		freezeClock()

		const { handle } = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW,
		})

		await dynamoTransaction.run(handle, async (transaction) => {
			const written = await counters(transaction as DynamoHandle).upsert({
				counterId: 'c-1',
				total: 3,
			})

			expect(written.updated_at).toBe(NOW + 1)
		})

		expect(sentOf(handle, 'Get')[0]).toMatchObject({
			ConsistentRead: true,
		})

		const [transact] = sentOf(handle, 'TransactWrite')
		const update = (
			transact.TransactItems as {
				Update: Record<string, unknown>
			}[]
		)[0].Update

		expect(update).toMatchObject({
			ConditionExpression: `(#version = :current) AND (${NOT_A_TEST})`,
			ExpressionAttributeValues: {
				':current': NOW,
				':version': NOW + 1,
			},
		})

		// A key that does not exist yet is conditioned on staying new.
		const fresh = createStore(undefined)

		await dynamoTransaction.run(fresh.handle, async (transaction) => {
			await counters(transaction as DynamoHandle).upsert({
				counterId: 'c-2',
				total: 0,
			})
		})

		expect(
			(
				sentOf(fresh.handle, 'TransactWrite')[0].TransactItems as {
					Update: Record<string, unknown>
				}[]
			)[0].Update.ConditionExpression,
		).toBe(`(attribute_not_exists(#key)) AND (${NOT_A_TEST})`)
	})

	it("updateById refuses a caller's updated_at, as on PostgreSQL", async () => {
		const { handle } = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW,
		})

		await expect(
			counters(handle).updateById(
				{
					counterId: 'c-1',
				},
				{
					total: 1,
					updated_at: NOW - 1000,
				},
			),
		).rejects.toThrow('got an updated_at to write')
		expect(sentOf(handle, 'Update')).toHaveLength(0)
	})

	it('gives up with DatabaseStaleRecordError when every retry is overtaken', async () => {
		freezeClock()

		const handle = createFakeConnection()
		let version = NOW

		handle.send.mockImplementation(async (command: Sent) => {
			if (command.name === 'Get') {
				// Another writer moves it between every read and write.
				version += 1

				return {
					Item: {
						counterId: 'c-1',
						updated_at: version - 1,
					},
				}
			}

			throw Object.assign(new Error('The conditional request failed'), {
				name: 'ConditionalCheckFailedException',
			})
		})

		await expect(
			counters(handle).updateById(
				{
					counterId: 'c-1',
				},
				{
					total: 1,
				},
			),
		).rejects.toBeInstanceOf(DatabaseStaleRecordError)
		// The first try, then one read and one write per retry.
		expect(sentOf(handle, 'Update')).toHaveLength(6)
		expect(sentOf(handle, 'Get')).toHaveLength(5)
	})

	it('conditions update(entity) on the version as stored, not as its Date re-serializes', async () => {
		freezeClock()

		class DatedProfile extends TrackedEntity {
			name!: string
			profileId!: string
			updated_at!: Date

			constructor(row: {
				name: string
				profileId: string
				updated_at: string
			}) {
				super()
				this.name = row.name
				this.profileId = row.profileId
				this.updated_at = new Date(row.updated_at)
			}
		}

		// Written by something else, in an ISO form `toISOString()` never gives.
		const foreign = '2026-01-01T00:00:00+00:00'
		const { handle, store } = createStore({
			name: 'Ana',
			profileId: 'p-1',
			updated_at: foreign,
		})
		const repository = new DynamoRepository(
			() => handle,
			tables.profile as DynamoTable,
			{
				entity: DatedProfile,
			},
		)
		const loaded = (await repository.findById({
			profileId: 'p-1',
		})) as unknown as DatedProfile

		loaded.name = 'Bia'
		await repository.update(loaded)

		expect(sentOf(handle, 'Update')[0]).toMatchObject({
			ConditionExpression: `attribute_exists(#key) AND #version = :version AND (${NOT_A_TEST})`,
			ExpressionAttributeValues: {
				':version': foreign,
			},
		})
		expect(store.item?.name).toBe('Bia')
		expect(loaded.updated_at.getTime()).toBe(NOW)

		// Refreshed from the written item: the next update conditions on what
		// it now holds.
		loaded.name = 'Cid'
		await repository.update(loaded)

		expect(sentOf(handle, 'Update')[1].ExpressionAttributeValues).toMatchObject(
			{
				':a1': '2026-06-01T12:00:00.001Z',
				':version': '2026-06-01T12:00:00.000Z',
			},
		)
	})

	it('moves the version on update(entity) of an entity that does not carry it, and never creates the item', async () => {
		freezeClock()

		class Bare extends TrackedEntity {
			counterId!: string
			total!: number

			constructor(row: {
				counterId: string
				total: number
			}) {
				super()
				this.counterId = row.counterId
				this.total = row.total
			}
		}

		const { handle, store } = createStore({
			counterId: 'c-1',
			total: 0,
			updated_at: NOW,
		})
		const repository = new DynamoRepository(
			() => handle,
			tables.counter as DynamoTable,
			{
				entity: Bare,
			},
		)
		const loaded = (await repository.findById({
			counterId: 'c-1',
		})) as unknown as Bare

		loaded.total = 1
		await repository.update(loaded)

		const updates = sentOf(handle, 'Update')

		expect(updates[0].ConditionExpression).toBe(
			`(attribute_exists(#key) AND (attribute_not_exists(#version) OR #version < :version)) AND (${NOT_A_TEST})`,
		)
		expect(updates[1].ConditionExpression).toBe(
			`(attribute_exists(#key) AND (#version = :current)) AND (${NOT_A_TEST})`,
		)
		expect(store.item?.updated_at).toBe(NOW + 1)

		store.item = undefined
		loaded.total = 2

		await expect(repository.update(loaded)).rejects.toBeInstanceOf(
			RecordNotFoundError,
		)
		expect(store.item).toBeUndefined()
	})
})

describe('DynamoRepository own ids', () => {
	const ids = createDynamoSchemaBuilder()
	const ledger_entry = ids.table({
		attributes: {
			amount: ids.number(),
			entry_id: ids.id('led'),
			organization_id: ids.idRef('org'),
			reviewer_id: ids.idRef('usr').optional(),
		},
		key: {
			partition: 'organization_id',
			sort: 'entry_id',
		},
	})
	const organization = ids.table({
		attributes: {
			organization_id: ids.id('org'),
		},
		key: {
			partition: 'organization_id',
		},
	})
	const organizationId = generateId('org')

	function ledgerRepository(handle: DynamoHandle) {
		const tables = materializeDynamoSchema({
			ledger_entry,
			organization,
			user: ids.table({
				attributes: {
					user_id: ids.id('usr'),
				},
				key: {
					partition: 'user_id',
				},
			}),
		})

		return new DynamoRepository(
			() => handle,
			tables.ledger_entry as DynamoTable,
		)
	}

	/** The `entry_id` of every item sent, whatever the command. */
	function sentIds(handle: { send: ReturnType<typeof vi.fn> }): unknown[] {
		return handle.send.mock.calls.flatMap(([command]) => {
			const input = (
				command as {
					input: Record<string, unknown>
				}
			).input
			const requests = Object.values(
				(input.RequestItems ?? {}) as Record<
					string,
					{
						PutRequest: {
							Item: Record<string, unknown>
						}
					}[]
				>,
			).flat()

			if (requests.length > 0) {
				return requests.map((request) => request.PutRequest.Item.entry_id)
			}

			const item = (input.Item ?? input.Key) as Record<string, unknown>

			return [
				item.entry_id,
			]
		})
	}

	it('makes a led_ id on insert, insertMany and upsert when the item leaves it out', async () => {
		const before = Date.now()
		const handle = createFakeConnection()
		const repository = ledgerRepository(handle)

		const inserted = await repository.insert({
			amount: 1,
			organization_id: organizationId,
		})
		await repository.insertMany([
			{
				amount: 2,
				organization_id: organizationId,
			},
			{
				amount: 3,
				organization_id: organizationId,
			},
		])
		await repository.upsert({
			amount: 4,
			organization_id: organizationId,
		})
		const after = Date.now()

		const made = sentIds(handle)

		expect(made).toHaveLength(4)

		for (const value of made) {
			expect(isId(value, 'led')).toBe(true)

			const madeAt = idTimestamp(value as string).getTime()

			expect(madeAt).toBeGreaterThanOrEqual(before)
			expect(madeAt).toBeLessThanOrEqual(after)
		}

		expect(new Set(made).size).toBe(4)
		expect((inserted as Record<string, unknown>).entry_id).toBe(made[0])
	})

	it('keeps a provided led_ id', async () => {
		const handle = createFakeConnection()
		const provided = generateId('led')

		await ledgerRepository(handle).insert({
			amount: 1,
			entry_id: provided,
			organization_id: organizationId,
		})

		expect(sentIds(handle)).toEqual([
			provided,
		])
	})

	it('refuses an id of another prefix or a malformed one, before anything is sent', async () => {
		for (const value of [
			generateId('org'),
			'led_short',
			'e1',
		]) {
			const handle = createFakeConnection()
			const repository = ledgerRepository(handle)
			const item = {
				amount: 1,
				entry_id: value,
				organization_id: organizationId,
			} as never
			const message = `[DynamoRepository] insert on "ledger_entry" got ${JSON.stringify(value)} as "entry_id", which is not an id of prefix "led" — leave it out and the repository makes one`

			await expect(repository.insert(item)).rejects.toThrow(message)
			await expect(
				repository.insertMany([
					item,
				]),
			).rejects.toThrow(message)
			await expect(repository.upsert(item)).rejects.toThrow(message)
			expect(handle.send).not.toHaveBeenCalled()
		}
	})

	it('refuses two own ids in one table', () => {
		expect(() =>
			materializeDynamoSchema({
				ledger_entry: ids.table({
					attributes: {
						entry_id: ids.id('led'),
						other_id: ids.id('oth'),
					},
					key: {
						partition: 'entry_id',
						sort: 'other_id',
					},
				}),
			}),
		).toThrow(
			'[DatabaseModule] table "ledger_entry" declares 2 own ids (entry_id, other_id) — a table has one, and the others are t.idRef',
		)
	})

	it('refuses an own id outside the key', () => {
		expect(() =>
			materializeDynamoSchema({
				ledger_entry: ids.table({
					attributes: {
						entry_id: ids.id('led'),
						organization_id: ids.string(),
					},
					key: {
						partition: 'organization_id',
					},
				}),
			}),
		).toThrow(
			'[DatabaseModule] table "ledger_entry" declares its own id "entry_id" outside its key — t.id is the partition or the sort key',
		)
	})

	it('refuses one prefix on two tables and a reserved prefix, and lets a reference name a table of the other engine', () => {
		expect(() =>
			materializeDynamoSchema({
				ledger_entry,
				ledger_mirror: ids.table({
					attributes: {
						mirror_id: ids.id('led'),
					},
					key: {
						partition: 'mirror_id',
					},
				}),
				organization,
			}),
		).toThrow(
			'tables "ledger_entry" and "ledger_mirror" both declare the id prefix "led"',
		)
		expect(() =>
			materializeDynamoSchema({
				my_outbox: ids.table({
					attributes: {
						my_outbox_id: ids.id('obx'),
					},
					key: {
						partition: 'my_outbox_id',
					},
				}),
			}),
		).toThrow('which is reserved for "outbox_event"')
		// A DynamoDB table holds the ids of PostgreSQL tables its schema cannot
		// see (the tenant's organization_id): a reference is not checked
		// against this schema's owners.
		expect(() =>
			materializeDynamoSchema({
				ledger_entry,
			}),
		).not.toThrow()
	})

	it('gives a reference .optional() and the own id none — a key is never optional', () => {
		const ids = createDynamoSchemaBuilder()

		expect(ids.idRef('org').optional().__optional).toBe(true)
		expect('optional' in ids.id('led')).toBe(false)
	})

	it('accepts the table beside the tables it points at, and a reserved reference', () => {
		const tables = materializeDynamoSchema({
			delivery: ids.table({
				attributes: {
					delivery_id: ids.id('dlv'),
					outbox_event_id: ids.idRef('obx'),
				},
				key: {
					partition: 'delivery_id',
				},
			}),
			ledger_entry,
			organization,
			user: ids.table({
				attributes: {
					user_id: ids.id('usr'),
				},
				key: {
					partition: 'user_id',
				},
			}),
		})

		expect(Object.keys(tables).sort()).toEqual([
			'delivery',
			'ledger_entry',
			'organization',
			'user',
		])
		expect(() => ids.id('A1')).toThrow(
			'[id] prefix "A1" is not 2 to 4 lowercase ASCII letters',
		)
	})
})
