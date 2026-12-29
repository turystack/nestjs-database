import { BadRequestError, ConflictError } from '@turystack/exceptions'
import { generateId, idTimestamp, isId } from '@turystack/fields/id'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'

import type { DynamoConnection } from '@/dynamodb/client.dynamodb.js'
import { createDynamoConnection } from '@/dynamodb/client.dynamodb.js'
import { DynamoRepository } from '@/dynamodb/dynamodb.repository.js'
import type { DynamoHandle } from '@/dynamodb/dynamodb.transaction.js'
import { dynamoTransaction } from '@/dynamodb/dynamodb.transaction.js'
import {
	createDynamoSchemaBuilder,
	materializeDynamoSchema,
} from '@/dynamodb/schema-builder.dynamodb.js'
import type { DynamoTable } from '@/dynamodb/schema-builder.types.dynamodb.js'
import { runInTest } from '@/testing/run-in-test.js'

const ENDPOINT = process.env.TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:8100'
const PREFIX = 'e2e-'
const ORGANIZATION = 'org-1'
/** Its own partition, so the batch tests do not move the counts above. */
const BATCH_ORGANIZATION = 'org-batch'
/** Its own partition, so a page walk sees exactly the items it wrote. */
const PAGE_ORGANIZATION = 'org-page'
/** Its own partition: the turn-around test deletes items from it. */
const TURN_ORGANIZATION = 'org-turn'

const schema = createDynamoSchemaBuilder()

const audit_event = schema.table({
	attributes: {
		actorId: schema.string(),
		auditEventId: schema.string(),
		occurredAt: schema.string(),
		organizationId: schema.string(),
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

/** A table with the audit attributes, for what `upsert` stamps. */
const audited_item = schema.table({
	attributes: {
		audited_item_id: schema.string(),
		created_by: schema.string().optional(),
		name: schema.string(),
		updated_by: schema.string().optional(),
	},
	key: {
		partition: 'audited_item_id',
	},
})

/** A table keyed by its own id, which the repository makes on insert. */
const id_item = schema.table({
	attributes: {
		id_item_id: schema.id('itm'),
		name: schema.string(),
	},
	key: {
		partition: 'id_item_id',
	},
})

const tables = materializeDynamoSchema({
	audit_event,
	audited_item,
	id_item,
})

let connection: DynamoConnection
let repository: DynamoRepository

/**
 * Creating the table is infrastructure, not the adapter's job — in a real app
 * it is CDK or Terraform. Here the test plays that part so the adapter is
 * exercised against a table it did not make.
 */
async function createTable(): Promise<void> {
	const core = await import('@aws-sdk/client-dynamodb')
	const client = new core.DynamoDBClient({
		credentials: {
			accessKeyId: 'local',
			secretAccessKey: 'local',
		},
		endpoint: ENDPOINT,
		region: 'us-east-1',
	})

	const definition = {
		AttributeDefinitions: [
			{
				AttributeName: 'organizationId',
				AttributeType: 'S' as const,
			},
			{
				AttributeName: 'occurredAt',
				AttributeType: 'S' as const,
			},
			{
				AttributeName: 'actorId',
				AttributeType: 'S' as const,
			},
		],
		BillingMode: 'PAY_PER_REQUEST' as const,
		GlobalSecondaryIndexes: [
			{
				IndexName: 'byActor',
				KeySchema: [
					{
						AttributeName: 'organizationId',
						KeyType: 'HASH' as const,
					},
					{
						AttributeName: 'actorId',
						KeyType: 'RANGE' as const,
					},
				],
				Projection: {
					ProjectionType: 'ALL' as const,
				},
			},
		],
		KeySchema: [
			{
				AttributeName: 'organizationId',
				KeyType: 'HASH' as const,
			},
			{
				AttributeName: 'occurredAt',
				KeyType: 'RANGE' as const,
			},
		],
		TableName: `${PREFIX}audit_event`,
	}

	const audited = {
		AttributeDefinitions: [
			{
				AttributeName: 'audited_item_id',
				AttributeType: 'S' as const,
			},
		],
		BillingMode: 'PAY_PER_REQUEST' as const,
		KeySchema: [
			{
				AttributeName: 'audited_item_id',
				KeyType: 'HASH' as const,
			},
		],
		TableName: `${PREFIX}audited_item`,
	}

	const idItem = {
		AttributeDefinitions: [
			{
				AttributeName: 'id_item_id',
				AttributeType: 'S' as const,
			},
		],
		BillingMode: 'PAY_PER_REQUEST' as const,
		KeySchema: [
			{
				AttributeName: 'id_item_id',
				KeyType: 'HASH' as const,
			},
		],
		TableName: `${PREFIX}id_item`,
	}

	for (const table of [
		definition,
		audited,
		idItem,
	]) {
		try {
			await client.send(new core.CreateTableCommand(table))
		} catch (error) {
			if (
				(
					error as {
						name?: string
					}
				).name !== 'ResourceInUseException'
			) {
				throw error
			}
		}
	}
}

/** The container is up before the server inside it answers. */
async function waitForDynamo(): Promise<void> {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		try {
			await fetch(ENDPOINT)
			return
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 500))
		}
	}

	throw new Error(
		`[e2e] nothing answering at ${ENDPOINT} — run \`pnpm services:up\` first`,
	)
}

function event(occurredAt: string, actorId = 'actor-1') {
	return {
		actorId,
		auditEventId: `event-${occurredAt}`,
		occurredAt,
		organizationId: ORGANIZATION,
	}
}

beforeAll(async () => {
	await waitForDynamo()
	await createTable()

	connection = await createDynamoConnection({
		credentials: {
			accessKeyId: 'local',
			secretAccessKey: 'local',
		},
		endpoint: ENDPOINT,
		region: 'us-east-1',
		tablePrefix: PREFIX,
	})

	repository = new DynamoRepository(
		() => connection as DynamoHandle,
		tables.audit_event as DynamoTable,
	)
})

afterAll(async () => {
	for (const partition of [
		ORGANIZATION,
		BATCH_ORGANIZATION,
		PAGE_ORGANIZATION,
		TURN_ORGANIZATION,
	]) {
		const page = await repository.query({
			limit: 1000,
			partition,
		})

		await repository.deleteManyByKeys(
			page.items.map((item) => ({
				occurredAt: item.occurredAt as string,
				organizationId: partition,
			})),
		)
	}
})

describe('dynamodb adapter against a real DynamoDB', () => {
	it('writes an item and reads it back by its key', async () => {
		await repository.insert(event('2026-01-01T00:00:00Z'))

		const found = await repository.findById({
			occurredAt: '2026-01-01T00:00:00Z',
			organizationId: ORGANIZATION,
		})

		expect(found).toMatchObject({
			auditEventId: 'event-2026-01-01T00:00:00Z',
		})
	})

	it('pages through the sort key with a cursor, newest first', async () => {
		await repository.insertMany([
			event('2026-02-01T00:00:00Z'),
			event('2026-02-02T00:00:00Z'),
			event('2026-02-03T00:00:00Z'),
		])

		const first = await repository.query({
			direction: 'desc',
			limit: 2,
			partition: ORGANIZATION,
		})

		expect(first.items).toHaveLength(2)
		expect(first.has_more).toBe(true)
		expect(first.items[0].occurredAt).toBe('2026-02-03T00:00:00Z')

		const second = await repository.query({
			cursor: first.next_cursor,
			direction: 'desc',
			limit: 2,
			partition: ORGANIZATION,
		})

		const seen = [
			...first.items,
			...second.items,
		].map((item) => item.occurredAt)

		expect(new Set(seen).size).toBe(seen.length)
	})

	it('reads a declared index by its own sort key', async () => {
		await repository.insert(event('2026-03-01T00:00:00Z', 'actor-9'))

		const page = await repository.query({
			index: 'byActor',
			partition: ORGANIZATION,
			sort: {
				equal: 'actor-9',
			},
		})

		expect(page.items).toHaveLength(1)
		expect(page.items[0].actorId).toBe('actor-9')
	})

	it('counts inside one partition without returning the items', async () => {
		const counted = await repository.count({
			partition: ORGANIZATION,
		})

		expect(counted).toBeGreaterThan(0)
	})

	it('lands a transaction as one atomic batch', async () => {
		await dynamoTransaction.run(connection, async (handle) => {
			const scoped = new DynamoRepository(
				() => handle as DynamoHandle,
				tables.audit_event as DynamoTable,
			)

			await scoped.insert(event('2026-05-01T00:00:00Z'))
			await scoped.insert(event('2026-05-02T00:00:00Z'))
		})

		const page = await repository.query({
			partition: ORGANIZATION,
			sort: {
				beginsWith: '2026-05',
			},
		})

		expect(page.items).toHaveLength(2)
	})

	it('leaves nothing behind when the transaction throws before the flush', async () => {
		await expect(
			dynamoTransaction.run(connection, async (handle) => {
				const scoped = new DynamoRepository(
					() => handle as DynamoHandle,
					tables.audit_event as DynamoTable,
				)

				await scoped.insert(event('2026-06-01T00:00:00Z'))

				throw new Error('the operation changed its mind')
			}),
		).rejects.toThrow('changed its mind')

		const page = await repository.query({
			partition: ORGANIZATION,
			sort: {
				beginsWith: '2026-06',
			},
		})

		expect(page.items).toHaveLength(0)
	})

	it('does not let a read inside a transaction see the buffered write', async () => {
		await dynamoTransaction.run(connection, async (handle) => {
			const scoped = new DynamoRepository(
				() => handle as DynamoHandle,
				tables.audit_event as DynamoTable,
			)

			await scoped.insert(event('2026-07-01T00:00:00Z'))

			// Documented divergence from PostgreSQL: the write is still in the
			// buffer, so the store has nothing to return yet.
			const duringTransaction = await scoped.findById({
				occurredAt: '2026-07-01T00:00:00Z',
				organizationId: ORGANIZATION,
			})

			expect(duringTransaction).toBeUndefined()
		})

		const afterCommit = await repository.findById({
			occurredAt: '2026-07-01T00:00:00Z',
			organizationId: ORGANIZATION,
		})

		expect(afterCommit).toBeDefined()
	})

	it('removes an item and hands back what it removed', async () => {
		await repository.insert(event('2026-08-01T00:00:00Z'))

		const removed = await repository.deleteById({
			occurredAt: '2026-08-01T00:00:00Z',
			organizationId: ORGANIZATION,
		})

		expect(removed).toMatchObject({
			auditEventId: 'event-2026-08-01T00:00:00Z',
		})
		expect(
			await repository.findById({
				occurredAt: '2026-08-01T00:00:00Z',
				organizationId: ORGANIZATION,
			}),
		).toBeUndefined()
	})

	it('writes, reads and deletes past the batch limits of 25 and 100', async () => {
		const batch = Array.from(
			{
				length: 130,
			},
			(_, index) => ({
				actorId: 'actor-1',
				auditEventId: `batch-${index}`,
				occurredAt: `2026-09-${String(index).padStart(3, '0')}`,
				organizationId: BATCH_ORGANIZATION,
			}),
		)
		const keys = batch.map((item) => ({
			occurredAt: item.occurredAt,
			organizationId: item.organizationId,
		}))

		await repository.insertMany(batch)

		const found = await repository.findManyByKeys(keys)

		expect(found).toHaveLength(130)
		expect(new Set(found.map((item) => item.auditEventId)).size).toBe(130)

		await repository.deleteManyByKeys(keys)

		expect(await repository.findManyByKeys(keys)).toEqual([])
		expect(
			await repository.count({
				partition: BATCH_ORGANIZATION,
			}),
		).toBe(0)
	})

	it('leaves keys that match nothing out of a batch read', async () => {
		await repository.insert(event('2026-10-01T00:00:00Z'))

		const found = await repository.findManyByKeys([
			{
				occurredAt: '2026-10-01T00:00:00Z',
				organizationId: ORGANIZATION,
			},
			{
				occurredAt: '1999-01-01T00:00:00Z',
				organizationId: ORGANIZATION,
			},
		])

		expect(found).toHaveLength(1)
	})

	it('deletes by keys inside a transaction as part of the atomic batch', async () => {
		await repository.insert(event('2026-11-01T00:00:00Z'))

		await dynamoTransaction.run(connection, async (handle) => {
			const scoped = new DynamoRepository(
				() => handle as DynamoHandle,
				tables.audit_event as DynamoTable,
			)

			await scoped.deleteManyByKeys([
				{
					occurredAt: '2026-11-01T00:00:00Z',
					organizationId: ORGANIZATION,
				},
			])
			await scoped.insert(event('2026-11-02T00:00:00Z'))
		})

		const page = await repository.query({
			partition: ORGANIZATION,
			sort: {
				beginsWith: '2026-11',
			},
		})

		expect(page.items.map((item) => item.occurredAt)).toEqual([
			'2026-11-02T00:00:00Z',
		])
	})

	it('refuses to insert a key that exists, and leaves the item as it was', async () => {
		await repository.insert(event('2026-12-01T00:00:00Z', 'actor-first'))

		const duplicate = await repository
			.insert(event('2026-12-01T00:00:00Z', 'actor-second'))
			.catch((caught: unknown) => caught)

		expect(duplicate).toBeInstanceOf(ConflictError)
		expect(duplicate).toMatchObject({
			code: 'database.duplicate_key',
			key: {
				occurredAt: '2026-12-01T00:00:00Z',
				organizationId: ORGANIZATION,
			},
			statusCode: 409,
			table: 'audit_event',
		})
		expect((duplicate as ConflictError).metadata).toBeUndefined()
		const cancelled = await dynamoTransaction
			.run(connection, async (handle) => {
				await new DynamoRepository(
					() => handle as DynamoHandle,
					tables.audit_event as DynamoTable,
				).insert(event('2026-12-01T00:00:00Z', 'actor-third'))
			})
			.catch((caught: unknown) => caught)

		expect(cancelled).toBeInstanceOf(ConflictError)
		expect(cancelled).toMatchObject({
			code: 'database.transaction_conflict',
			reasons: [
				'ConditionalCheckFailed',
			],
			statusCode: 409,
		})
		expect((cancelled as ConflictError).metadata).toBeUndefined()
		expect(
			await repository.findById({
				occurredAt: '2026-12-01T00:00:00Z',
				organizationId: ORGANIZATION,
			}),
		).toMatchObject({
			actorId: 'actor-first',
		})

		// Overwriting is what upsert is for.
		await repository.upsert(event('2026-12-01T00:00:00Z', 'actor-upsert'))
		expect(
			await repository.findById({
				occurredAt: '2026-12-01T00:00:00Z',
				organizationId: ORGANIZATION,
			}),
		).toMatchObject({
			actorId: 'actor-upsert',
		})
	})
})

describe('dynamodb findPage against a real DynamoDB', () => {
	/** Ten items, one a day at noon, stored as `toISOString()`. */
	const days = Array.from(
		{
			length: 10,
		},
		(_, index) => new Date(Date.UTC(2026, 8, index + 1, 12)).toISOString(),
	)

	beforeAll(async () => {
		await repository.insertMany(
			days.map((occurredAt) => ({
				actorId: 'actor-1',
				auditEventId: `page-${occurredAt}`,
				occurredAt,
				organizationId: PAGE_ORGANIZATION,
			})),
		)
	})

	type Page = Awaited<ReturnType<typeof repository.findPage>>

	const read = (
		cursor?: {
			direction: 'next' | 'previous'
			value: string
		},
		direction: 'asc' | 'desc' = 'asc',
	) =>
		repository.findPage({
			direction,
			pagination: {
				cursor,
				limit: 4,
				mode: 'cursor',
			},
			partition: PAGE_ORGANIZATION,
		})

	const at = (page: Page) => page.data.map((item) => item.occurredAt)

	it('walks every page forward and back, no gaps and no repeats', async () => {
		const forward: unknown[][] = []
		let page = await read()
		forward.push(at(page))

		while (page.meta.next_cursor) {
			page = await read({
				direction: 'next',
				value: page.meta.next_cursor as string,
			})
			forward.push(at(page))
		}

		expect(forward.flat()).toEqual(days)
		expect(forward).toHaveLength(3)
		expect(page.meta.has_more).toBe(false)

		const backward: unknown[][] = [
			at(page),
		]

		while (page.meta.previous_cursor) {
			page = await read({
				direction: 'previous',
				value: page.meta.previous_cursor as string,
			})
			backward.unshift(at(page))
		}

		expect(backward).toEqual(forward)
	})

	it('walks newest first when asked', async () => {
		const first = await read(undefined, 'desc')

		expect(at(first)).toEqual(days.slice(-4).reverse())
	})

	it('refuses a cursor issued for the other order', async () => {
		const first = await read()

		await expect(
			read(
				{
					direction: 'next',
					value: first.meta.next_cursor as string,
				},
				'desc',
			),
		).rejects.toMatchObject({
			code: 'database.cursor_sort_mismatch',
			detail: expect.stringContaining('issued for another table, index'),
		})
	})

	it('answers a forged key under a valid digest with a 400, not a 500', async () => {
		const filter = {
			occurredAt: {
				greaterThanOrEqual: {
					date: '2026-09-03',
					kind: 'date',
				},
				lessThanOrEqual: {
					date: '2026-09-05',
					kind: 'date',
				},
				operator: 'range',
			},
		}
		const first = await repository.findPage({
			filter,
			pagination: {
				limit: 1,
				mode: 'cursor',
			},
			partition: PAGE_ORGANIZATION,
		})
		const issued = JSON.parse(
			Buffer.from(first.meta.next_cursor as string, 'base64url').toString(),
		)

		for (const occurredAt of [
			// Outside the key condition: the engine refuses the start key.
			'2027-01-01T00:00:00.000Z',
			// A number where the table keys by string.
			5,
		]) {
			const error = await repository
				.findPage({
					filter,
					pagination: {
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
						limit: 1,
						mode: 'cursor',
					},
					partition: PAGE_ORGANIZATION,
				})
				.catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(BadRequestError)
			expect(error).toMatchObject({
				code: 'database.invalid_cursor',
				statusCode: 400,
			})
		}
	})

	it('refuses a query() cursor it did not issue, or issued elsewhere, with a 400', async () => {
		const sort = {
			between: [
				'2026-09-03',
				'2026-09-06',
			] as [
				string,
				string,
			],
		}
		const first = await repository.query({
			limit: 1,
			partition: PAGE_ORGANIZATION,
			sort,
		})
		const issued = JSON.parse(
			Buffer.from(first.next_cursor as string, 'base64url').toString(),
		)
		const forge = (payload: Record<string, unknown>) =>
			Buffer.from(JSON.stringify(payload)).toString('base64url')

		// The cursor it issued walks on.
		const second = await repository.query({
			cursor: first.next_cursor,
			limit: 1,
			partition: PAGE_ORGANIZATION,
			sort,
		})

		expect(second.items[0].occurredAt).toBe(days[3])

		for (const [cursor, partition, code] of [
			// A raw start key in another partition, as the method once issued.
			[
				forge({
					occurredAt: days[2],
					organizationId: TURN_ORGANIZATION,
				}),
				PAGE_ORGANIZATION,
				'database.invalid_cursor',
			],
			// Its own cursor, replayed on another partition.
			[
				first.next_cursor,
				TURN_ORGANIZATION,
				'database.cursor_sort_mismatch',
			],
			// A valid digest, a key outside the sort condition.
			[
				forge({
					...issued,
					key: {
						occurredAt: '2027-01-01T00:00:00.000Z',
					},
				}),
				PAGE_ORGANIZATION,
				'database.invalid_cursor',
			],
			// A valid digest, a number where the key is a string.
			[
				forge({
					...issued,
					key: {
						occurredAt: 5,
					},
				}),
				PAGE_ORGANIZATION,
				'database.invalid_cursor',
			],
			[
				'!!!',
				PAGE_ORGANIZATION,
				'database.invalid_cursor',
			],
		] as const) {
			const error = await repository
				.query({
					cursor,
					limit: 1,
					partition,
					sort,
				})
				.catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(BadRequestError)
			expect(error).toMatchObject({
				code,
				statusCode: 400,
			})
		}
	})

	it('narrows the sort key with a date range, by key condition', async () => {
		const page = await repository.findPage({
			filter: {
				occurredAt: {
					greaterThanOrEqual: {
						date: '2026-09-03',
						kind: 'date',
					},
					lessThanOrEqual: {
						date: '2026-09-05',
						kind: 'date',
					},
					operator: 'range',
				},
			},
			pagination: {
				limit: 10,
				mode: 'cursor',
			},
			partition: PAGE_ORGANIZATION,
		})

		expect(at(page)).toEqual(days.slice(2, 5))
		expect(page.meta.has_more).toBe(false)
	})

	it('refuses page mode', async () => {
		await expect(
			repository.findPage({
				pagination: {
					limit: 10,
					mode: 'page',
				},
				partition: PAGE_ORGANIZATION,
			}),
		).rejects.toThrow('pages by cursor only')
	})
})

describe('dynamodb upsert against a real DynamoDB', () => {
	const audited = () =>
		new DynamoRepository(
			() => connection as DynamoHandle,
			tables.audited_item as DynamoTable,
		)

	afterAll(async () => {
		await audited().deleteManyByKeys([
			{
				audited_item_id: 'upserted',
			},
		])
	})

	it('keeps created_by from the first write and names the last writer in updated_by', async () => {
		try {
			registerAuditActor(() => 'creator')
			await audited().upsert({
				audited_item_id: 'upserted',
				name: 'first',
			})

			registerAuditActor(() => 'editor')
			const written = await audited().upsert({
				audited_item_id: 'upserted',
				name: 'second',
			})

			expect(written).toEqual({
				audited_item_id: 'upserted',
				created_by: 'creator',
				is_test: false,
				name: 'second',
				updated_by: 'editor',
			})
			expect(
				await audited().findById({
					audited_item_id: 'upserted',
				}),
			).toEqual(written)

			// Inside a transaction the same update joins the batch.
			registerAuditActor(() => 'third')
			await dynamoTransaction.run(connection, async (handle) => {
				await new DynamoRepository(
					() => handle as DynamoHandle,
					tables.audited_item as DynamoTable,
				).upsert({
					audited_item_id: 'upserted',
					name: 'third',
				})
			})

			expect(
				await audited().findById({
					audited_item_id: 'upserted',
				}),
			).toEqual({
				audited_item_id: 'upserted',
				created_by: 'creator',
				is_test: false,
				name: 'third',
				updated_by: 'third',
			})
		} finally {
			registerAuditActor(undefined)
		}
	})

	it('still replaces the item: an attribute the data leaves out is removed', async () => {
		await audited().upsert({
			audited_item_id: 'upserted',
			created_by: 'explicit',
			name: 'kept',
			updated_by: 'someone',
		})

		const replaced = await audited().upsert({
			audited_item_id: 'upserted',
			name: 'replaced',
		})

		// No actor: `created_by` is not touched, and the stale `updated_by`
		// goes, as a put would have taken it.
		expect(replaced).toEqual({
			audited_item_id: 'upserted',
			created_by: 'explicit',
			is_test: false,
			name: 'replaced',
		})
	})

	it('keeps each side of the test mark to itself, on reads and writes', async () => {
		const realKey = {
			audited_item_id: 'mark-real',
		}
		const testKey = {
			audited_item_id: 'mark-test',
		}

		await audited().upsert({
			...realKey,
			name: 'real',
		})
		await runInTest(() =>
			audited().upsert({
				...testKey,
				name: 'test',
			}),
		)

		await expect(audited().findById(testKey)).resolves.toBeUndefined()
		await expect(audited().exists(testKey)).resolves.toBe(false)
		expect(
			await audited().findManyByKeys([
				realKey,
				testKey,
			]),
		).toHaveLength(1)

		const attempts = (key: typeof realKey) => [
			() =>
				audited().updateById(key, {
					name: 'crossed',
				}),
			() =>
				audited().upsert({
					...key,
					name: 'crossed',
				}),
			() => audited().deleteById(key),
		]

		for (const attempt of attempts(testKey)) {
			await expect(attempt()).rejects.toThrow()
		}
		for (const attempt of attempts(realKey)) {
			await expect(runInTest(attempt)).rejects.toThrow()
		}

		await audited().deleteManyByKeys([
			testKey,
		])
		await runInTest(async () => {
			await expect(audited().findById(testKey)).resolves.toMatchObject({
				is_test: true,
				name: 'test',
			})
			await expect(audited().findById(realKey)).resolves.toMatchObject({
				is_test: false,
				name: 'real',
			})
			await audited().deleteManyByKeys([
				realKey,
				testKey,
			])
		})
		await expect(audited().exists(realKey)).resolves.toBe(true)
		await expect(runInTest(() => audited().exists(testKey))).resolves.toBe(
			false,
		)
	})

	it('fills a page past the test items in the middle of it', async () => {
		const partition = 'org-mark'
		const insert = (day: number) =>
			repository.insertMany([
				{
					actorId: 'actor-1',
					auditEventId: `mark-${day}`,
					occurredAt: `2026-02-0${day}`,
					organizationId: partition,
				},
			])

		for (const day of [
			1,
			3,
			6,
		]) {
			await insert(day)
		}
		for (const day of [
			2,
			4,
			5,
		]) {
			await runInTest(() => insert(day))
		}

		const page = await repository.findPage({
			pagination: {
				limit: 2,
				mode: 'cursor',
			},
			partition,
		})

		expect(page.data).toHaveLength(2)
		expect(page.data.every((item) => !item.is_test)).toBe(true)
		await expect(
			repository.count({
				partition,
			}),
		).resolves.toBe(3)
		await expect(
			runInTest(() =>
				repository.count({
					partition,
				}),
			),
		).resolves.toBe(6)
	})
})

describe('dynamodb findPage turn-around against a real DynamoDB', () => {
	const days = Array.from(
		{
			length: 10,
		},
		(_, index) => new Date(Date.UTC(2026, 9, index + 1, 12)).toISOString(),
	)

	beforeAll(async () => {
		await repository.insertMany(
			days.map((occurredAt) => ({
				actorId: 'actor-1',
				auditEventId: `turn-${occurredAt}`,
				occurredAt,
				organizationId: TURN_ORGANIZATION,
			})),
		)
	})

	const read = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
		repository.findPage({
			pagination: {
				cursor,
				limit: 4,
				mode: 'cursor',
			},
			partition: TURN_ORGANIZATION,
		})
	const at = (page: { data: Record<string, unknown>[] }) =>
		page.data.map((item) => item.occurredAt as string)
	const remove = (occurred: string[]) =>
		repository.deleteManyByKeys(
			occurred.map((occurredAt) => ({
				occurredAt,
				organizationId: TURN_ORGANIZATION,
			})),
		)

	it('turns an empty page around onto exactly the page it came from', async () => {
		const first = await read()
		const second = await read({
			direction: 'next',
			value: first.meta.next_cursor as string,
		})

		expect(at(second)).toEqual(days.slice(4, 8))

		// The last page goes, so the cursor the walk holds leads to nothing.
		await remove(days.slice(8))

		const empty = await read({
			direction: 'next',
			value: second.meta.next_cursor as string,
		})

		expect(empty.data).toEqual([])

		const back = await read({
			direction: 'previous',
			value: empty.meta.previous_cursor as string,
		})

		expect(at(back)).toEqual(at(second))
		expect(back.meta.has_more).toBe(false)

		// The mirror: back past a first page that is gone, then forward.
		await remove(days.slice(0, 4))

		const before = await read({
			direction: 'previous',
			value: second.meta.previous_cursor as string,
		})

		expect(before.data).toEqual([])

		const again = await read({
			direction: 'next',
			value: before.meta.next_cursor as string,
		})

		expect(at(again)).toEqual(at(second))
		expect(again.meta.previous_cursor).toBeUndefined()
	})
})

describe('own ids against DynamoDB Local', () => {
	const items = () =>
		new DynamoRepository(
			() => connection as DynamoHandle,
			tables.id_item as DynamoTable,
		)

	it('makes the key on insert and insertMany, and reads the item back by it', async () => {
		const before = Date.now()
		const inserted = await items().insert({
			name: 'one',
		})
		const key = inserted.id_item_id as string

		expect(isId(key, 'itm')).toBe(true)
		expect(idTimestamp(key).getTime()).toBeGreaterThanOrEqual(before)
		expect(
			await items().findById({
				id_item_id: key,
			}),
		).toMatchObject({
			id_item_id: key,
			name: 'one',
		})

		const many = await items().insertMany([
			{
				name: 'two',
			},
			{
				name: 'three',
			},
		])
		const keys = many.map((item) => item.id_item_id as string)

		expect(keys.every((value) => isId(value, 'itm'))).toBe(true)
		expect(new Set(keys).size).toBe(2)

		const found = await items().findManyByKeys(
			keys.map((id_item_id) => ({
				id_item_id,
			})),
		)

		expect(found.map((item) => item.name).sort()).toEqual([
			'three',
			'two',
		])

		await items().deleteManyByKeys(
			[
				key,
				...keys,
			].map((id_item_id) => ({
				id_item_id,
			})),
		)
	})

	it('refuses a key of another prefix, and writes nothing', async () => {
		const foreign = generateId('org')

		await expect(
			items().insert({
				id_item_id: foreign,
				name: 'wrong',
			} as never),
		).rejects.toThrow('which is not an id of prefix "itm"')
		expect(
			await items().findById({
				id_item_id: foreign,
			}),
		).toBeUndefined()
	})
})
