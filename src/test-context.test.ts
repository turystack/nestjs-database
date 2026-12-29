import type { PrefixedId } from '@turystack/fields/id'
import { getTableColumns } from 'drizzle-orm'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
	IS_TEST_COLUMN,
	isInTestContext,
	registerTestContextReader,
} from '@/test-context.js'
import { outsideTransaction } from '@/transaction.context.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { DynamoRepository } from '@/dynamodb/dynamodb.repository.js'
import type {
	DynamoUpdateInput,
	DynamoWriteInput,
} from '@/dynamodb/dynamodb.repository.types.js'
import type { DynamoHandle } from '@/dynamodb/dynamodb.transaction.js'
import {
	createDynamoSchemaBuilder,
	materializeDynamoSchema,
} from '@/dynamodb/schema-builder.dynamodb.js'
import type {
	DynamoTable,
	InferRow,
} from '@/dynamodb/schema-builder.types.dynamodb.js'
import { TableRepository } from '@/repository/table-repository.js'
import { runInTest } from '@/testing/run-in-test.js'

afterEach(() => {
	registerTestContextReader(undefined)
})

// ---------------------------------------------------------------------------
// The context
// ---------------------------------------------------------------------------

describe('the test context', () => {
	it('is off by default and on inside runInTest, across awaits', async () => {
		expect(isInTestContext()).toBe(false)

		const seen = await runInTest(async () => {
			const before = isInTestContext()

			await new Promise((resolve) => setTimeout(resolve, 1))

			return [
				before,
				isInTestContext(),
			]
		})

		expect(seen).toEqual([
			true,
			true,
		])
		expect(isInTestContext()).toBe(false)
	})

	it('returns what the callback returns, sync or async', async () => {
		expect(runInTest(() => 7)).toBe(7)
		await expect(runInTest(async () => 'done')).resolves.toBe('done')
	})

	it('survives outsideTransaction: a write escaping the rollback is still a test write', async () => {
		const inside = await runInTest(() =>
			outsideTransaction(async () => isInTestContext()),
		)

		expect(inside).toBe(true)
	})

	it('also answers from a registered reader, and stops when it is removed', () => {
		registerTestContextReader(() => true)
		expect(isInTestContext()).toBe(true)

		registerTestContextReader(() => false)
		expect(isInTestContext()).toBe(false)

		registerTestContextReader(undefined)
		expect(isInTestContext()).toBe(false)
	})

	it('names the column is_test', () => {
		expect(IS_TEST_COLUMN).toBe('is_test')
	})
})

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

const pg = createSchemaBuilder()

/** A fixed `ord_` id, its body `n` zero padded — stable across calls. */
const orderId = (n: number) =>
	`ord_${String(n).padStart(24, '0')}` as PrefixedId<'ord'>

function pgTables() {
	return materializeSchema({
		order: pg.table({
			order_id: pg.id('ord'),
			status: pg.text().notNull(),
		}),
	})
}

/** Records what the repository sends instead of talking to Postgres. */
function createPostgresDatabase() {
	const written = [
		{
			order_id: orderId(1),
		},
	]
	const statement = () => ({
		// biome-ignore lint/suspicious/noThenProperty: a drizzle query is a thenable
		then: (resolve: (value: unknown) => unknown) => resolve(written),
		toSQL: () => ({
			params: [],
		}),
	})
	const onConflictDoUpdate = vi.fn(() => ({
		returning: statement,
	}))
	const values = vi.fn(() => ({
		onConflictDoUpdate,
		returning: statement,
	}))
	const set = vi.fn(() => ({
		where: () => ({
			returning: statement,
		}),
	}))

	return {
		database: {
			insert: vi.fn(() => ({
				values,
			})),
			transaction: (work: (transaction: unknown) => unknown) =>
				work({
					insert: () => ({
						values,
					}),
				}),
			update: vi.fn(() => ({
				set,
			})),
		},
		onConflictDoUpdate,
		set,
		values,
	}
}

function postgresRepository() {
	const mock = createPostgresDatabase()
	const repository = new TableRepository(
		() => mock.database,
		'order',
		pgTables().order,
	)

	return {
		...mock,
		repository,
	}
}

describe('is_test on PostgreSQL', () => {
	it('is a column of every table: boolean, not null, default false', () => {
		const column = getTableColumns(pgTables().order)[IS_TEST_COLUMN] as {
			columnType: string
			default: unknown
			hasDefault: boolean
			name: string
			notNull: boolean
		}

		expect(column).toMatchObject({
			columnType: 'PgBoolean',
			default: false,
			hasDefault: true,
			name: 'is_test',
			notNull: true,
		})
	})

	it('types the row with is_test: boolean and keeps it out of the writes', () => {
		type Order = ReturnType<typeof pgTables>['order']

		expectTypeOf<Order['$inferSelect']['is_test']>().toEqualTypeOf<boolean>()
	})

	it('refuses a table that declares is_test by hand, at compile time and at boot', () => {
		const columns = {
			is_test: pg.boolean().notNull().default(false),
			organization_id: pg.id('org'),
		}

		expect(() =>
			materializeSchema({
				// @ts-expect-error — every table gets is_test from the builder
				organization: pg.table(columns),
			}),
		).toThrow(/table "organization" declares "is_test".*delete the declaration/)
	})

	it('stamps false on insert outside a test context and true inside', async () => {
		const outside = postgresRepository()

		await outside.repository.insert({
			order_id: orderId(1),
			status: 'new',
		})

		expect(outside.values).toHaveBeenCalledWith(
			expect.objectContaining({
				is_test: false,
			}),
		)

		const inside = postgresRepository()

		await runInTest(() =>
			inside.repository.insert({
				order_id: orderId(1),
				status: 'new',
			}),
		)

		expect(inside.values).toHaveBeenCalledWith(
			expect.objectContaining({
				is_test: true,
			}),
		)
	})

	it('stamps every row of insertMany, upsert and upsertMany', async () => {
		const { repository, values } = postgresRepository()

		await runInTest(async () => {
			await repository.insertMany([
				{
					order_id: orderId(1),
					status: 'new',
				},
				{
					order_id: orderId(2),
					status: 'new',
				},
			])
			await repository.upsert({
				data: {
					order_id: orderId(3),
					status: 'new',
				},
				target: [
					'order_id',
				],
			})
			await repository.upsertMany({
				data: [
					{
						order_id: orderId(4),
						status: 'new',
					},
				],
				target: [
					'order_id',
				],
			})
		})

		const rows = values.mock.calls.flatMap((call) => [
			(call as unknown[])[0],
		]) as (Record<string, unknown> | Record<string, unknown>[])[]

		expect(rows.flat().map((row) => row.is_test)).toEqual([
			true,
			true,
			true,
			true,
		])
	})

	it('never changes it on an upsert conflict: the default set leaves it out', async () => {
		const { onConflictDoUpdate, repository } = postgresRepository()

		await runInTest(() =>
			repository.upsert({
				data: {
					order_id: orderId(1),
					status: 'paid',
				},
				target: [
					'order_id',
				],
			}),
		)

		const conflict = (onConflictDoUpdate.mock.calls[0] as unknown[])[0] as {
			set: Record<string, unknown>
		}

		expect(conflict.set).not.toHaveProperty(IS_TEST_COLUMN)
		expect(conflict.set).toHaveProperty('status', 'paid')
	})

	it('never changes it on update, even inside a test context', async () => {
		const { repository, set } = postgresRepository()

		await runInTest(() =>
			repository.updateById(orderId(1), {
				status: 'paid',
			}),
		)

		expect(set).toHaveBeenCalledWith({
			status: 'paid',
		})
	})

	it('refuses a caller value on every write path, before any query', async () => {
		const { repository, set, values } = postgresRepository()
		const refusal = /"order" was given is_test, which no caller writes/

		await expect(
			repository.insert({
				is_test: true,
				order_id: orderId(1),
				status: 'new',
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.insertMany([
				{
					is_test: false,
					order_id: orderId(1),
					status: 'new',
				},
			]),
		).rejects.toThrow(refusal)
		await expect(
			repository.upsert({
				data: {
					is_test: true,
					order_id: orderId(1),
					status: 'new',
				},
				target: [
					'order_id',
				],
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.upsert({
				data: {
					order_id: orderId(1),
					status: 'new',
				},
				set: {
					is_test: true,
				},
				target: [
					'order_id',
				],
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.updateById(orderId(1), {
				is_test: true,
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.updateMany({
				data: {
					is_test: false,
				},
				where: () => true,
			}),
		).rejects.toThrow(refusal)
		expect(values).not.toHaveBeenCalled()
		expect(set).not.toHaveBeenCalled()
	})

	it('treats an undefined is_test as absent', async () => {
		const { repository, values } = postgresRepository()

		await repository.insert({
			is_test: undefined,
			order_id: orderId(1),
			status: 'new',
		})

		expect(values).toHaveBeenCalledWith(
			expect.objectContaining({
				is_test: false,
			}),
		)
	})
})

// ---------------------------------------------------------------------------
// DynamoDB
// ---------------------------------------------------------------------------

const dynamo = createDynamoSchemaBuilder()

const session = dynamo.table({
	attributes: {
		session_id: dynamo.string(),
		user_id: dynamo.string(),
	},
	key: {
		partition: 'session_id',
	},
})

function dynamoTables() {
	return materializeDynamoSchema({
		session,
	})
}

/** Records what was sent instead of talking to AWS. */
function createDynamoHandle(reply: Record<string, unknown> = {}) {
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
		tablePrefix: '',
	} as unknown as DynamoHandle & {
		send: ReturnType<typeof vi.fn>
	}
}

function dynamoRepository(handle: DynamoHandle) {
	return new DynamoRepository(
		() => handle,
		dynamoTables().session as DynamoTable,
	)
}

function sentInput(handle: ReturnType<typeof createDynamoHandle>, call = 0) {
	return (handle.send.mock.calls[call] as unknown[])[0] as {
		input: Record<string, unknown>
		name: string
	}
}

describe('is_test on DynamoDB', () => {
	it('is a required boolean attribute of every table', () => {
		expect(dynamoTables().session.attributes.is_test).toEqual({
			__optional: false,
			__type: 'boolean',
		})
	})

	it('types the row with is_test: boolean and keeps it out of the writes', () => {
		type Definition = ReturnType<typeof dynamoTables>['session']
		type Row = InferRow<Definition['attributes']>

		expectTypeOf<Row['is_test']>().toEqualTypeOf<boolean>()
		expectTypeOf<DynamoWriteInput<Definition>>().not.toHaveProperty('is_test')
		expectTypeOf<DynamoUpdateInput<Definition>>().not.toHaveProperty('is_test')
	})

	it('refuses a table that declares is_test by hand, at compile time and at boot', () => {
		const attributes = {
			device_id: dynamo.string(),
			is_test: dynamo.boolean(),
		}

		expect(() =>
			materializeDynamoSchema({
				device: dynamo.table({
					// @ts-expect-error — every table gets is_test from the builder
					attributes,
					key: {
						partition: 'device_id',
					},
				}),
			}),
		).toThrow(/table "device" declares "is_test".*delete the declaration/)
	})

	it('stamps false on insert outside a test context and true inside', async () => {
		const handle = createDynamoHandle()
		const repository = dynamoRepository(handle)

		await repository.insert({
			session_id: 's1',
			user_id: 'u1',
		})
		await runInTest(() =>
			repository.insert({
				session_id: 's2',
				user_id: 'u1',
			}),
		)

		expect(sentInput(handle, 0).input.Item).toMatchObject({
			is_test: false,
		})
		expect(sentInput(handle, 1).input.Item).toMatchObject({
			is_test: true,
		})
	})

	it('stamps every item of insertMany', async () => {
		const handle = createDynamoHandle()

		await runInTest(() =>
			dynamoRepository(handle).insertMany([
				{
					session_id: 's1',
					user_id: 'u1',
				},
				{
					session_id: 's2',
					user_id: 'u1',
				},
			]),
		)

		const requests = (
			sentInput(handle).input.RequestItems as Record<
				string,
				{
					PutRequest: {
						Item: Record<string, unknown>
					}
				}[]
			>
		).session as {
			PutRequest: {
				Item: Record<string, unknown>
			}
		}[]

		expect(requests.map((request) => request.PutRequest.Item.is_test)).toEqual([
			true,
			true,
		])
	})

	it('writes it on the first upsert only: if_not_exists, so an item never changes mark', async () => {
		const handle = createDynamoHandle()

		await runInTest(() =>
			dynamoRepository(handle).upsert({
				session_id: 's1',
				user_id: 'u1',
			}),
		)

		const { input } = sentInput(handle)
		const names = input.ExpressionAttributeNames as Record<string, string>
		const values = input.ExpressionAttributeValues as Record<string, unknown>
		const [placeholder] = Object.entries(names).find(
			([, name]) => name === IS_TEST_COLUMN,
		) as [
			string,
			string,
		]
		const value = placeholder.replace('#a', ':v')

		expect(input.UpdateExpression).toContain(
			`${placeholder} = if_not_exists(${placeholder}, ${value})`,
		)
		expect(values[value]).toBe(true)
	})

	it('refuses a caller value on insert, insertMany, upsert and updateById', async () => {
		const handle = createDynamoHandle()
		const repository = dynamoRepository(handle)
		const refusal = /"session" was given is_test, which no caller writes/

		await expect(
			repository.insert({
				is_test: true,
				session_id: 's1',
				user_id: 'u1',
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.insertMany([
				{
					is_test: true,
					session_id: 's1',
					user_id: 'u1',
				},
			]),
		).rejects.toThrow(refusal)
		await expect(
			repository.upsert({
				is_test: false,
				session_id: 's1',
				user_id: 'u1',
			}),
		).rejects.toThrow(refusal)
		await expect(
			repository.updateById(
				{
					session_id: 's1',
				},
				{
					is_test: false,
				},
			),
		).rejects.toThrow(refusal)
		expect(handle.send).not.toHaveBeenCalled()
	})

	it('marks what updateById creates inside a test, and never changes a mark', async () => {
		const handle = createDynamoHandle()

		await runInTest(() =>
			dynamoRepository(handle).updateById(
				{
					session_id: 's1',
				},
				{
					user_id: 'u2',
				},
			),
		)

		expect(sentInput(handle).input.UpdateExpression).toBe(
			'SET #user_id = :user_id, #is_test = if_not_exists(#is_test, :is_test)',
		)
	})

	it('reads an item without the attribute as false, and keeps a stored true', async () => {
		const absent = createDynamoHandle({
			Item: {
				session_id: 's1',
				user_id: 'u1',
			},
		})
		const marked = createDynamoHandle({
			Item: {
				is_test: true,
				session_id: 's1',
				user_id: 'u1',
			},
		})

		await expect(
			dynamoRepository(absent).findById({
				session_id: 's1',
			}),
		).resolves.toEqual({
			is_test: false,
			session_id: 's1',
			user_id: 'u1',
		})
		await expect(
			runInTest(() =>
				dynamoRepository(marked).findById({
					session_id: 's1',
				}),
			),
		).resolves.toMatchObject({
			is_test: true,
		})
	})
})
