import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { BadRequestError } from '@turystack/exceptions'
import { generateId, idTimestamp, isId } from '@turystack/fields/id'
import { CursorPaginationSchema, maxCursorLength } from '@turystack/query-dsl'
import { sql, sum } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { date, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'
import {
	defineDatabaseRelations,
	defineDatabaseSchema,
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { DatabaseService } from '@/database.service.js'
import { InjectRepository } from '@/inject-repository.js'
import { onAfterCommit, onBeforeCommit } from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import { deletionOrder } from '@/drizzle/deletion-order.drizzle.js'
import { ID_SQL_TYPE } from '@/drizzle/id.column.drizzle.js'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { RecordNotFoundError } from '@/repository/table-repository.errors.js'
import { TableRepository } from '@/repository/table-repository.js'
import type { WhereOperators } from '@/repository/table-repository.types.js'
import { runInTest } from '@/testing/run-in-test.js'

/** A cursor refusal whose operator-only `detail` names `text`. */
const refusedWith = (text: string) =>
	expect.objectContaining({
		detail: expect.stringContaining(text),
	})

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	order: schema.table({
		created_by: schema.text('created_by'),
		deleted_at: schema.timestamp('deleted_at'),
		order_id: schema.uuid('order_id').primaryKey().defaultRandom(),
		status: schema.text('status').notNull(),
		total: schema.integer('total').notNull(),
		updated_by: schema.text('updated_by'),
	}),
	order_item: schema.table(
		{
			order_id: schema.uuid('order_id').notNull(),
			order_item_id: schema.id('ori'),
			quantity: schema.integer('quantity').notNull(),
			sku: schema.text('sku').notNull(),
		},
		(table, all) => [
			schema.foreignKey({
				columns: [
					table.order_id,
				],
				foreignColumns: [
					all.order.order_id,
				],
			}),
		],
	),
	order_note: schema.table(
		{
			body: schema.text('body').notNull(),
			deleted_at: schema.timestamp('deleted_at'),
			order_id: schema.uuid('order_id').notNull(),
			order_note_id: schema.id('ont'),
		},
		(table, all) => [
			schema.foreignKey({
				columns: [
					table.order_id,
				],
				foreignColumns: [
					all.order.order_id,
				],
			}),
		],
	),
	product: schema.table({
		active: schema.boolean('active').notNull(),
		category: schema.text('category'),
		created_at: schema.timestamp('created_at').notNull(),
		name: schema.text('name').notNull(),
		organization_id: schema.uuid('organization_id').notNull(),
		product_id: schema.id('prd'),
		tags: schema.text('tags').array(),
		total_cents: schema.integer('total_cents').notNull(),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		orderItemRelations: relations(tables.order_item, ({ one }) => ({
			order: one(tables.order, {
				fields: [
					tables.order_item.order_id,
				],
				references: [
					tables.order.order_id,
				],
			}),
		})),
		orderNoteRelations: relations(tables.order_note, ({ one }) => ({
			order: one(tables.order, {
				fields: [
					tables.order_note.order_id,
				],
				references: [
					tables.order.order_id,
				],
			}),
		})),
		orderRelations: relations(tables.order, ({ many }) => ({
			items: many(tables.order_item),
			notes: many(tables.order_note),
		})),
	}),
)

/** A note on an order: soft deletes, so `with` has a child to filter. */
class OrderNoteEntity {
	readonly body: string

	constructor(row: Record<string, unknown>) {
		this.body = row.body as string
	}
}

/** The domain's shape of an order; the constructor is the whole mapping. */
class OrderEntity {
	readonly id: string
	readonly removed: boolean
	readonly status: string
	readonly total: number

	constructor(row: Record<string, unknown>) {
		this.id = row.order_id as string
		this.removed = row.deleted_at !== null
		this.status = row.status as string
		this.total = row.total as number
	}
}

const byStatus =
	(status: string) =>
	(fields: Record<string, never>, { eq }: WhereOperators) =>
		eq(fields.status, status)

/** What a use-case looks like now: it names the tables it touches. */
@Injectable()
class OrderService {
	constructor(
		@InjectRepository('order') readonly order: TableRepository,
		@InjectRepository('order_item') readonly order_item: TableRepository,
		@InjectRepository('order_note') readonly order_note: TableRepository,
		@InjectRepository('product') readonly product: TableRepository,
	) {}

	@Transactional()
	async placeTwo(): Promise<void> {
		await this.order.insert({
			status: 'NEW',
			total: 1,
		})
		await this.order.insert({
			status: 'NEW',
			total: 2,
		})
	}

	@Transactional()
	async placeThenFail(): Promise<void> {
		await this.order.insert({
			status: 'DOOMED',
			total: 3,
		})

		throw new Error('the operation changed its mind')
	}

	@Transactional()
	async placeWithHooks(seen: string[]): Promise<void> {
		onBeforeCommit(async () => {
			seen.push('before')
			await this.order.insert({
				status: 'HOOKED',
				total: 4,
			})
		})
		onAfterCommit(() => {
			seen.push('after')
		})

		await this.order.insert({
			status: 'NEW',
			total: 5,
		})
	}

	@Transactional()
	async upsertManyThenFail(rows: Record<string, unknown>[]): Promise<void> {
		await this.order_item.upsertMany({
			data: rows,
			target: [
				'order_item_id',
			],
		})

		throw new Error('the operation changed its mind')
	}

	/**
	 * A refused `upsertMany` inside a transaction rolls back to its savepoint
	 * only: the caller catches it and what it wrote before still commits.
	 */
	@Transactional()
	async placeThenRefusedUpsertMany(
		rows: Record<string, unknown>[],
	): Promise<string> {
		await this.order.insert({
			status: 'KEPT',
			total: 7,
		})

		try {
			await this.order.upsertMany({
				data: rows,
				target: [
					'order_id',
				],
			})
		} catch (error) {
			return (error as Error).message
		}

		return 'not refused'
	}

	/**
	 * Reads the order's total under a row lock, waits for `hold`, then writes
	 * the total it read plus `amount` — a read-then-write that loses an update
	 * unless the lock queues the second caller behind the first.
	 */
	@Transactional()
	async addUnderLock(
		order_id: string,
		amount: number,
		hold: Promise<void>,
		locked: () => void,
		readBy: 'findByIdOrThrow' | 'findFirst' = 'findFirst',
	): Promise<void> {
		const read = (
			readBy === 'findFirst'
				? await this.order.findFirst({
						lock: 'update',
						where: (fields: Record<string, never>, { eq }: WhereOperators) =>
							eq(fields.order_id, order_id),
					})
				: await this.order.findByIdOrThrow(order_id, new Error('absent'), {
						lock: 'update',
					})
		) as OrderEntity

		locked()
		await hold
		await this.order.updateById(order_id, {
			total: read.total + amount,
		})
	}

	/** `raw` runs on the transaction in flight, so it sees the uncommitted row. */
	@Transactional()
	async insertThenCountRaw(): Promise<number> {
		await this.order.insert({
			status: 'NEW',
			total: 1,
		})

		const [row] = await this.order.raw(
			sql`select count(*)::int as count from "order"`,
		)

		return row.count as number
	}
}

let service: OrderService
let order: TableRepository
let order_item: TableRepository
let order_note: TableRepository
let product: TableRepository

/** Creating the tables is infrastructure; the adapter only reads and writes them. */
async function migrate(): Promise<void> {
	const { Client } = await import('pg')
	const client = new Client({
		connectionString: URL,
	})

	await client.connect()
	// Dropped first: an earlier run of this suite created `order` without the
	// columns this one needs, and `IF NOT EXISTS` would keep that shape.
	await client.query(
		'DROP TABLE IF EXISTS order_item, order_note, "order", product',
	)
	await client.query(`
		CREATE TABLE "order" (
			order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			created_by text,
			deleted_at timestamp,
			status text NOT NULL,
			total integer NOT NULL,
			updated_by text,
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE order_item (
			order_item_id ${ID_SQL_TYPE} PRIMARY KEY,
			order_id uuid NOT NULL REFERENCES "order" (order_id),
			quantity integer NOT NULL,
			sku text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE order_note (
			order_note_id ${ID_SQL_TYPE} PRIMARY KEY,
			order_id uuid NOT NULL REFERENCES "order" (order_id),
			body text NOT NULL,
			deleted_at timestamp,
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE product (
			product_id ${ID_SQL_TYPE} PRIMARY KEY,
			organization_id uuid NOT NULL,
			name text NOT NULL,
			category text,
			total_cents integer NOT NULL,
			active boolean NOT NULL,
			tags text[],
			created_at timestamp NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.end()
}

async function waitForPostgres(): Promise<void> {
	const { Client } = await import('pg')

	for (let attempt = 0; attempt < 40; attempt += 1) {
		const client = new Client({
			connectionString: URL,
		})

		try {
			await client.connect()
			await client.end()
			return
		} catch {
			await client.end().catch(() => undefined)
			await new Promise((resolve) => setTimeout(resolve, 500))
		}
	}

	throw new Error(
		`[e2e] nothing answering at ${URL} — run \`pnpm services:up\` first`,
	)
}

async function placeOrder(total = 10): Promise<OrderEntity> {
	return (await order.insert({
		status: 'NEW',
		total,
	})) as OrderEntity
}

beforeAll(async () => {
	await waitForPostgres()
	await migrate()

	const moduleRef = await Test.createTestingModule({
		imports: [
			DatabaseModule.register(
				{
					adapter: 'postgresql',
					postgresql: {
						url: URL,
					},
					relationsResolver: databaseRelations,
					schemaResolver: databaseSchema,
				},
				{
					tables: {
						order: {
							entity: OrderEntity,
							softDelete: 'deleted_at',
						},
						order_note: {
							entity: OrderNoteEntity,
							softDelete: 'deleted_at',
						},
					},
				},
			),
		],
		providers: [
			OrderService,
		],
	}).compile()

	service = moduleRef.get(OrderService)
	order = service.order
	order_item = service.order_item
	order_note = service.order_note
	product = service.product
})

beforeEach(async () => {
	const { Client } = await import('pg')
	const client = new Client({
		connectionString: URL,
	})
	await client.connect()
	await client.query('TRUNCATE order_item, order_note, "order", product')
	await client.end()
})

afterAll(() => {
	registerAuditActor(undefined)
})

describe('closing against a real Postgres', () => {
	it('ends the pool with the application, so the process is not kept waiting on it', async () => {
		const moduleRef = await Test.createTestingModule({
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
		const database = moduleRef.get(DatabaseService).raw as unknown as {
			$client: {
				ended: boolean
				query(text: string): Promise<unknown>
				totalCount: number
			}
		}

		await database.$client.query('select 1')
		expect(database.$client.totalCount).toBe(1)

		await moduleRef.close()

		expect(database.$client.ended).toBe(true)
		expect(database.$client.totalCount).toBe(0)
	})
})

describe('postgresql adapter against a real Postgres', () => {
	it('injects a repository per table and round-trips a row into the entity', async () => {
		const placed = await placeOrder()

		expect(placed).toBeInstanceOf(OrderEntity)
		expect(placed.id).toBeTypeOf('string')

		const found = await order.findByIdOrThrow(placed.id, new Error('gone'))

		expect(found).toBeInstanceOf(OrderEntity)
		expect(found).toMatchObject({
			removed: false,
			status: 'NEW',
			total: 10,
		})
	})

	it('hands back the row on a table registered without an entity', async () => {
		const placed = await placeOrder()

		const item = await order_item.insert({
			order_id: placed.id,
			quantity: 1,
			sku: 'SKU-1',
		})

		expect(item).not.toBeInstanceOf(OrderEntity)
		expect(item).toMatchObject({
			order_id: placed.id,
			sku: 'SKU-1',
		})
	})

	it('reads through the Drizzle query API the adapter passes down', async () => {
		await order.insertMany([
			{
				status: 'NEW',
				total: 1,
			},
			{
				status: 'PAID',
				total: 2,
			},
		])

		const paid = await order.findMany({
			where: byStatus('PAID'),
		})

		expect(paid).toHaveLength(1)
		expect(paid[0]).toBeInstanceOf(OrderEntity)
		expect(await order.count()).toBe(2)
		expect(
			await order.exists({
				where: byStatus('PAID'),
			}),
		).toBe(true)
	})

	it('reads many ids at once', async () => {
		const a = await placeOrder(1)
		const b = await placeOrder(2)
		await placeOrder(3)

		const found = (await order.findManyByIds([
			a.id,
			b.id,
		])) as OrderEntity[]

		expect(found.map((entity) => entity.total).sort()).toEqual([
			1,
			2,
		])
	})

	it('throws the caller error when the id matches nothing', async () => {
		class OrderNotFound extends Error {}

		await expect(
			order.findByIdOrThrow(
				'00000000-0000-0000-0000-000000000000',
				() => new OrderNotFound(),
			),
		).rejects.toBeInstanceOf(OrderNotFound)
	})

	it('writes by predicate, which is the half DynamoDB does not have', async () => {
		await order.insertMany([
			{
				status: 'NEW',
				total: 1,
			},
			{
				status: 'NEW',
				total: 2,
			},
		])

		const updated = await order.updateMany({
			data: {
				status: 'PAID',
			},
			where: byStatus('NEW'),
		})

		expect(updated).toHaveLength(2)
		expect(
			await order.count({
				where: byStatus('PAID'),
			}),
		).toBe(2)
	})

	it('deletes a plain table physically, by predicate and by ids', async () => {
		const placed = await placeOrder()
		const [first, second, third] = (await order_item.insertMany(
			[
				'A',
				'B',
				'C',
			].map((sku) => ({
				order_id: placed.id,
				quantity: 1,
				sku,
			})),
		)) as Record<string, unknown>[]

		const removed = await order_item.deleteMany({
			where: (fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.sku, 'A'),
		})

		expect(removed).toHaveLength(1)
		expect(
			await order_item.deleteManyByIds([
				second.order_item_id,
				third.order_item_id,
				first.order_item_id,
			]),
		).toBe(2)
		expect(await order_item.count()).toBe(0)
	})

	it('stamps the acting principal on an insert', async () => {
		registerAuditActor(() => 'user-7')

		const stamped = await order.insert(
			{
				status: 'NEW',
				total: 1,
			},
			{
				returning: {
					created_by: true,
				},
			},
		)

		registerAuditActor(undefined)

		expect(stamped).toEqual({
			created_by: 'user-7',
		})
	})

	it('refetches by the key the database generated', async () => {
		// `order_id` defaults in the database, so the insert never knew it; the
		// refetch has to use the key `returning` handed back.
		const placed = await order.insert(
			{
				status: 'NEW',
				total: 1,
			},
			{
				with: {},
			},
		)

		expect(placed).toBeInstanceOf(OrderEntity)
	})

	it('keeps the partial row when returning picks columns', async () => {
		const partial = await order.insert(
			{
				status: 'NEW',
				total: 1,
			},
			{
				returning: {
					status: true,
				},
			},
		)

		expect(partial).not.toBeInstanceOf(OrderEntity)
		expect(partial).toEqual({
			status: 'NEW',
		})
	})
})

describe('soft delete against a real Postgres', () => {
	it('hides a removed row from every read, unless asked', async () => {
		const placed = await placeOrder()

		const removed = (await order.softDeleteById(placed.id)) as OrderEntity

		expect(removed.removed).toBe(true)
		expect(await order.findById(placed.id)).toBeUndefined()
		expect(await order.count()).toBe(0)
		expect(await order.findMany()).toHaveLength(0)
		expect(
			await order.findById(placed.id, {
				withDeleted: true,
			}),
		).toMatchObject({
			removed: true,
		})
		expect(
			await order.count({
				withDeleted: true,
			}),
		).toBe(1)
	})

	it('hides a removed row from exists, findManyByIds and findFirstOrThrow', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)

		expect(
			await order.exists({
				where: byStatus('NEW'),
			}),
		).toBe(false)
		expect(
			await order.findManyByIds([
				placed.id,
			]),
		).toEqual([])
		await expect(
			order.findFirstOrThrow({}, new Error('none live')),
		).rejects.toThrow('none live')
	})

	it('refuses an upsert that would land on a removed row', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)

		await expect(
			order.upsert({
				data: {
					order_id: placed.id,
					status: 'NEW',
					total: 1,
				},
				set: {
					status: 'PAID',
				},
				target: [
					'order_id',
				],
			}),
		).rejects.toThrow('insert returned no rows')
		expect(
			await order.findById(placed.id, {
				withDeleted: true,
			}),
		).toMatchObject({
			removed: true,
			status: 'NEW',
		})
	})

	it('refuses to write to a removed row, and to remove it twice', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)

		await expect(
			order.updateById(placed.id, {
				status: 'PAID',
			}),
		).rejects.toBeInstanceOf(RecordNotFoundError)
		await expect(order.softDeleteById(placed.id)).rejects.toBeInstanceOf(
			RecordNotFoundError,
		)
	})

	it('restores a removed row into reads again', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)

		const restored = (await order.restoreById(placed.id)) as OrderEntity

		expect(restored.removed).toBe(false)
		expect(await order.findById(placed.id)).toBeInstanceOf(OrderEntity)
	})

	it('soft deletes by predicate', async () => {
		await placeOrder(1)
		await placeOrder(2)
		await order.updateMany({
			data: {
				status: 'VOID',
			},
			where: (fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.total, 1),
		})

		const removed = await order.softDeleteMany({
			where: byStatus('VOID'),
		})

		expect(removed).toHaveLength(1)
		expect(await order.count()).toBe(1)
	})

	it('purges for good, removed or not, and counts the rows', async () => {
		const live = await placeOrder(1)
		const gone = await placeOrder(2)
		await placeOrder(3)
		await order.softDeleteById(gone.id)

		expect(await order.purgeById(gone.id)).toBe(1)
		expect(
			await order.findById(gone.id, {
				withDeleted: true,
			}),
		).toBeUndefined()
		expect(
			await order.purgeMany({
				where: byStatus('NEW'),
			}),
		).toBe(2)
		expect(await order.findById(live.id)).toBeUndefined()
		expect(
			await order.count({
				withDeleted: true,
			}),
		).toBe(0)
	})
})

describe('bulk and open paths against a real Postgres', () => {
	it('splits insertMany into statements of chunkSize rows', async () => {
		const inserted = await order.insertMany(
			Array.from(
				{
					length: 5,
				},
				(_, index) => ({
					status: 'NEW',
					total: index,
				}),
			),
			{
				chunkSize: 2,
			},
		)

		expect(inserted).toHaveLength(5)
		expect(await order.count()).toBe(5)
	})

	it('inserts past the 65 535 bind-parameter ceiling without being told how', async () => {
		const placed = await placeOrder()
		// Four bound values per row: 20 000 rows is 80 000 parameters, more
		// than one statement may carry.
		const rows = Array.from(
			{
				length: 20_000,
			},
			(_, index) => ({
				order_id: placed.id,
				order_item_id: generateId('ori'),
				quantity: 1,
				sku: `SKU-${index}`,
			}),
		)

		const inserted = await order_item.insertMany(rows, {
			returning: {
				order_item_id: true,
			},
		})

		expect(inserted).toHaveLength(20_000)
		expect(await order_item.count()).toBe(20_000)
	})

	it('aggregates through the builder already on this table', async () => {
		await order.insertMany([
			{
				status: 'NEW',
				total: 1,
			},
			{
				status: 'NEW',
				total: 2,
			},
			{
				status: 'PAID',
				total: 5,
			},
		])

		const columns = order.table as unknown as Record<string, never>
		const totals = (await (
			order.query((fields) => ({
				status: fields.status,
				total: sum(fields.total as never),
			})) as {
				groupBy: (column: unknown) => {
					orderBy: (column: unknown) => Promise<Record<string, unknown>[]>
				}
			}
		)
			.groupBy(columns.status)
			.orderBy(columns.status)) as Record<string, unknown>[]

		expect(totals).toEqual([
			{
				status: 'NEW',
				total: '3',
			},
			{
				status: 'PAID',
				total: '5',
			},
		])
	})

	it('runs raw SQL on the transaction in flight', async () => {
		await expect(service.insertThenCountRaw()).resolves.toBe(1)
	})

	it('empties the tables in deletionOrder without tripping a foreign key', async () => {
		const placed = await placeOrder()
		await order_item.insert({
			order_id: placed.id,
			order_item_id: generateId('ori'),
			quantity: 1,
			sku: 'SKU-1',
		})

		const sequence = deletionOrder(
			materializeSchema(databaseSchema(createSchemaBuilder())),
		)

		expect(sequence).toEqual([
			'order_item',
			'order_note',
			'product',
			'order',
		])

		for (const name of sequence) {
			await (name === 'order' ? order : order_item).raw(
				sql.raw(`delete from "${name}"`),
			)
		}

		expect(
			await order.count({
				withDeleted: true,
			}),
		).toBe(0)
	})
})

describe('transactions against a real Postgres', () => {
	it('commits everything the decorated method wrote', async () => {
		await service.placeTwo()

		expect(await order.count()).toBe(2)
	})

	it('rolls back everything when the method throws', async () => {
		await expect(service.placeThenFail()).rejects.toThrow('changed its mind')

		expect(await order.count()).toBe(0)
	})

	it('runs the before hook inside the transaction and the after hook once it landed', async () => {
		const seen: string[] = []

		await service.placeWithHooks(seen)

		expect(seen).toEqual([
			'before',
			'after',
		])
		// The hook's own write shares the fate of the write that queued it.
		expect(await order.count()).toBe(2)
	})
})

describe('row lock against a real Postgres', () => {
	it.each([
		'findFirst',
		'findByIdOrThrow',
	] as const)(
		'queues a second %s under lock until the first transaction commits, so no update is lost',
		async (readBy) => {
			const placed = await placeOrder(10)
			const seen: string[] = []
			let release: () => void = () => undefined
			const hold = new Promise<void>((resolve) => {
				release = resolve
			})

			const first = service.addUnderLock(
				placed.id,
				5,
				hold,
				() => seen.push('first locked'),
				readBy,
			)

			await expect
				.poll(() => seen)
				.toEqual([
					'first locked',
				])

			const second = service.addUnderLock(
				placed.id,
				7,
				Promise.resolve(),
				() => seen.push('second locked'),
				readBy,
			)

			// Long enough for the second lock to land, were it not waiting.
			await new Promise((resolve) => setTimeout(resolve, 300))
			expect(seen).toEqual([
				'first locked',
			])

			release()
			await Promise.all([
				first,
				second,
			])

			expect(seen).toEqual([
				'first locked',
				'second locked',
			])
			expect(((await order.findById(placed.id)) as OrderEntity).total).toBe(22)
		},
	)

	it('refuses a lock outside a transaction', async () => {
		const placed = await placeOrder(10)

		await expect(
			order.findFirst({
				lock: 'update',
				where: (fields: Record<string, never>, { eq }: WhereOperators) =>
					eq(fields.order_id, placed.id),
			}),
		).rejects.toThrow("asked for lock: 'update' outside a transaction")
		await expect(
			order.findByIdOrThrow(placed.id, new Error('absent'), {
				lock: 'update',
			}),
		).rejects.toThrow("asked for lock: 'update' outside a transaction")
	})
})

// ---------------------------------------------------------------------------
// findPage
// ---------------------------------------------------------------------------

const ORG = '00000000-0000-4000-8000-000000000001'
const OTHER_ORG = '00000000-0000-4000-8000-000000000002'
const DAY = 86_400_000

type Product = {
	active: boolean
	category: string | null
	created_at: Date
	name: string
	organization_id: string
	product_id: string
	tags: string[] | null
	total_cents: number
}

const SPECIAL_NAMES = [
	'50% off',
	'50 OFF',
	'a_b',
	'axb',
	'back\\slash',
]

/**
 * Twenty-two products with ties and NULLs in every sort column, names that
 * only escaping tells apart, and two rows either side of midnight in São
 * Paulo on 2026-10-23.
 */
function productRows(): Product[] {
	const rows = Array.from(
		{
			length: 22,
		},
		(_, index): Product => ({
			active: index % 2 === 0,
			category: [
				'books',
				'games',
				null,
			][index % 3] as string | null,
			created_at:
				index === 0
					? new Date('2026-10-23T02:00:00.000Z')
					: index === 1
						? new Date('2026-10-23T04:00:00.000Z')
						: new Date(Date.UTC(2026, 9, 1, 12) + index * DAY),
			name: SPECIAL_NAMES[index] ?? `Item ${index}`,
			organization_id: ORG,
			product_id: generateId('prd'),
			tags: [
				[
					'sale',
					'new',
				],
				[
					'sale',
				],
				[],
				null,
				[
					'new',
				],
			][index % 5] as string[] | null,
			total_cents: [
				100,
				200,
				200,
				300,
			][index % 4] as number,
		}),
	)

	return [
		...rows,
		...[
			0,
			1,
		].map(
			(index): Product => ({
				active: true,
				category: 'books',
				created_at: new Date('2026-10-23T12:00:00.000Z'),
				name: `Elsewhere ${index}`,
				organization_id: OTHER_ORG,
				product_id: generateId('prd'),
				tags: null,
				total_cents: 100,
			}),
		),
	]
}

let seeded: Product[] = []

async function seedProducts(): Promise<Product[]> {
	seeded = productRows()
	await product.insertMany(seeded)

	return seeded.filter((row) => row.organization_id === ORG)
}

const PAGE_ALL = {
	limit: 100,
	mode: 'page',
	page: 1,
} as const

/** The ids a filtered page returned, sorted for set comparison. */
async function idsFor(options: Record<string, unknown>): Promise<string[]> {
	const page = await product.findPage({
		pagination: PAGE_ALL,
		where: {
			organization_id: ORG,
		},
		...options,
	})

	return (page.data as Product[]).map((row) => row.product_id).sort()
}

function idsOf(rows: Product[]): string[] {
	return rows.map((row) => row.product_id).sort()
}

/** The order findPage promises: category asc NULLS LAST, total desc, key asc. */
function bySort(a: Product, b: Product): number {
	if (a.category !== b.category) {
		if (a.category === null) {
			return 1
		}
		if (b.category === null) {
			return -1
		}
		return a.category < b.category ? -1 : 1
	}
	if (a.total_cents !== b.total_cents) {
		return b.total_cents - a.total_cents
	}
	return a.product_id < b.product_id ? -1 : 1
}

const SORT = [
	{
		direction: 'asc',
		field: 'category',
	},
	{
		direction: 'desc',
		field: 'total_cents',
	},
] as const

describe('findPage filters against a real Postgres', () => {
	it('translates a number range and equality', async () => {
		const rows = await seedProducts()

		expect(
			await idsFor({
				filter: {
					total_cents: {
						greaterThanOrEqual: 200,
						lessThan: 300,
						operator: 'range',
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.total_cents === 200)))
		expect(
			await idsFor({
				filter: {
					total_cents: {
						operator: 'equal',
						value: 300,
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.total_cents === 300)))
	})

	it('resolves a calendar day in the zone asked for', async () => {
		const rows = await seedProducts()
		const day = {
			operator: 'equal',
			value: {
				date: '2026-10-23',
				kind: 'date',
			},
		}

		// 02:00Z is still the 22nd in São Paulo; 04:00Z is the 23rd.
		expect(
			await idsFor({
				filter: {
					created_at: day,
				},
				timeZone: 'America/Sao_Paulo',
			}),
		).toEqual(
			idsOf([
				rows[1] as Product,
			]),
		)
		expect(
			await idsFor({
				filter: {
					created_at: day,
				},
			}),
		).toEqual(
			idsOf([
				rows[0] as Product,
				rows[1] as Product,
			]),
		)
	})

	it('resolves a relative date from the now it is given', async () => {
		const rows = await seedProducts()
		const now = new Date('2026-10-23T05:00:00.000Z')

		expect(
			await idsFor({
				filter: {
					created_at: {
						greaterThanOrEqual: {
							kind: 'relative',
							shift: {
								amount: -1,
								unit: 'd',
							},
						},
						operator: 'range',
					},
				},
				now,
			}),
		).toEqual(
			idsOf(
				rows.filter((row) => row.created_at.getTime() >= now.getTime() - DAY),
			),
		)
	})

	it('translates a list, keeping rows without a value in an exclusion', async () => {
		const rows = await seedProducts()

		expect(
			await idsFor({
				filter: {
					category: {
						operator: 'in',
						values: [
							'books',
						],
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.category === 'books')))
		expect(
			await idsFor({
				filter: {
					category: {
						operator: 'not_in',
						values: [
							'books',
						],
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.category !== 'books')))
	})

	it('translates empty and present', async () => {
		const rows = await seedProducts()

		expect(
			await idsFor({
				filter: {
					category: {
						operator: 'empty',
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.category === null)))
		expect(
			await idsFor({
				filter: {
					category: {
						operator: 'present',
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => row.category !== null)))
	})

	it('translates ids', async () => {
		const rows = await seedProducts()
		const picked = [
			rows[3] as Product,
			rows[7] as Product,
		]

		expect(
			await idsFor({
				filter: {
					product_id: {
						operator: 'in',
						values: picked.map((row) => row.product_id),
					},
				},
			}),
		).toEqual(idsOf(picked))
		expect(
			await idsFor({
				filter: {
					product_id: {
						operator: 'not_in',
						values: picked.map((row) => row.product_id),
					},
				},
			}),
		).toHaveLength(rows.length - 2)
	})

	it('translates tags to the array operators', async () => {
		const rows = await seedProducts()
		const has = (row: Product, tag: string) => row.tags?.includes(tag) ?? false

		expect(
			await idsFor({
				filter: {
					tags: {
						operator: 'any',
						values: [
							'new',
						],
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => has(row, 'new'))))
		expect(
			await idsFor({
				filter: {
					tags: {
						operator: 'all',
						values: [
							'sale',
							'new',
						],
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => has(row, 'sale') && has(row, 'new'))))
		expect(
			await idsFor({
				filter: {
					tags: {
						operator: 'none',
						values: [
							'sale',
						],
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => !has(row, 'sale'))))
	})

	it('counts an empty array as empty tags', async () => {
		const rows = await seedProducts()
		const empty = (row: Product) => row.tags === null || row.tags.length === 0

		expect(
			await idsFor({
				filter: {
					tags: {
						operator: 'empty',
					},
				},
			}),
		).toEqual(idsOf(rows.filter(empty)))
		expect(
			await idsFor({
				filter: {
					tags: {
						operator: 'present',
					},
				},
			}),
		).toEqual(idsOf(rows.filter((row) => !empty(row))))
	})

	it('translates a boolean, and ANDs every filter with the scope', async () => {
		const rows = await seedProducts()

		expect(
			await idsFor({
				filter: {
					active: true,
					category: {
						operator: 'in',
						values: [
							'books',
						],
					},
				},
			}),
		).toEqual(
			idsOf(rows.filter((row) => row.active && row.category === 'books')),
		)
	})

	it('never reaches outside the scope', async () => {
		await seedProducts()

		const elsewhere = await product.findPage({
			pagination: PAGE_ALL,
			where: {
				organization_id: OTHER_ORG,
			},
		})

		expect(elsewhere.data).toHaveLength(2)
		expect(elsewhere.meta).toMatchObject({
			total_items: 2,
		})
	})
})

describe('findPage search against a real Postgres', () => {
	const search = (
		term: string,
		mode = 'contains',
		fields = [
			'name',
		],
	) =>
		idsFor({
			search: {
				fields,
				mode,
				term,
			},
		})

	it('takes % _ and \\ literally', async () => {
		const rows = await seedProducts()
		const named = (name: string) =>
			idsOf(rows.filter((row) => row.name === name))

		expect(await search('50%')).toEqual(named('50% off'))
		expect(await search('_')).toEqual(named('a_b'))
		expect(await search('\\')).toEqual(named('back\\slash'))
	})

	it('matches by mode, case-insensitive, across the fields', async () => {
		const rows = await seedProducts()

		expect(await search('item 1', 'starts_with')).toEqual(
			idsOf(rows.filter((row) => row.name.startsWith('Item 1'))),
		)
		expect(await search('50 off', 'exact')).toEqual(
			idsOf(rows.filter((row) => row.name === '50 OFF')),
		)
		expect(
			await search('GAME', 'contains', [
				'name',
				'category',
			]),
		).toEqual(idsOf(rows.filter((row) => row.category === 'games')))
	})
})

describe('findPage sort and pagination against a real Postgres', () => {
	it('sorts by every term and breaks ties by the key', async () => {
		const rows = await seedProducts()

		const page = await product.findPage({
			pagination: PAGE_ALL,
			sort: SORT,
			where: {
				organization_id: ORG,
			},
		})

		expect((page.data as Product[]).map((row) => row.product_id)).toEqual(
			[
				...rows,
			]
				.sort(bySort)
				.map((row) => row.product_id),
		)
	})

	it('reports the page envelope, past the last page too', async () => {
		const rows = await seedProducts()
		const expected = [
			...rows,
		]
			.sort(bySort)
			.map((row) => row.product_id)
		const pageOf = (page: number) =>
			product.findPage({
				pagination: {
					limit: 5,
					mode: 'page',
					page,
				},
				sort: SORT,
				where: {
					organization_id: ORG,
				},
			})

		const second = await pageOf(2)

		expect(second.meta).toEqual({
			limit: 5,
			mode: 'page',
			page: 2,
			total_items: 22,
			total_pages: 5,
		})
		expect((second.data as Product[]).map((row) => row.product_id)).toEqual(
			expected.slice(5, 10),
		)

		const past = await pageOf(6)

		expect(past.data).toEqual([])
		expect(past.meta).toMatchObject({
			total_items: 22,
		})
	})

	it('walks every page forward and back by cursor, no gaps and no repeats', async () => {
		const rows = await seedProducts()
		const expected = [
			...rows,
		]
			.sort(bySort)
			.map((row) => row.product_id)
		const read = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
			product.findPage({
				pagination: {
					cursor,
					limit: 4,
					mode: 'cursor',
				},
				sort: SORT,
				where: {
					organization_id: ORG,
				},
			})
		const ids = (page: { data: unknown[] }) =>
			(page.data as Product[]).map((row) => row.product_id)

		const forward: string[][] = []
		let page = await read()
		forward.push(ids(page))

		expect(page.meta.previous_cursor).toBeUndefined()

		while (page.meta.next_cursor) {
			page = await read({
				direction: 'next',
				value: page.meta.next_cursor as string,
			})
			forward.push(ids(page))
		}

		expect(page.meta.has_more).toBe(false)
		expect(forward.flat()).toEqual(expected)
		expect(forward).toHaveLength(6)

		const backward: string[][] = [
			ids(page),
		]

		while (page.meta.previous_cursor) {
			page = await read({
				direction: 'previous',
				value: page.meta.previous_cursor as string,
			})
			backward.unshift(ids(page))
		}

		expect(backward).toEqual(forward)
	})

	it('refuses a cursor that was tampered with or belongs to another sort', async () => {
		await seedProducts()

		const first = await product.findPage({
			pagination: {
				limit: 4,
				mode: 'cursor',
			},
			sort: SORT,
		})
		const cursor = first.meta.next_cursor as string
		const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString())
		const forged = Buffer.from(
			JSON.stringify({
				...payload,
				values: [
					{
						$d: 'yesterday',
					},
					...payload.values.slice(1),
				],
			}),
		).toString('base64url')

		await expect(
			product.findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: `${cursor.slice(0, 5)}!!${cursor.slice(7)}`,
					},
					limit: 4,
					mode: 'cursor',
				},
				sort: SORT,
			}),
		).rejects.toThrow(refusedWith('not a cursor this table issued'))
		await expect(
			product.findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: forged,
					},
					limit: 4,
					mode: 'cursor',
				},
				sort: SORT,
			}),
		).rejects.toThrow(refusedWith('not a cursor this table issued'))
		await expect(
			product.findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: cursor,
					},
					limit: 4,
					mode: 'cursor',
				},
			}),
		).rejects.toMatchObject({
			code: 'database.cursor_sort_mismatch',
			detail: expect.stringContaining('cursor was issued for sort'),
			message:
				'The cursor was issued for another sort of this list. Restart from the first page.',
		})
	})

	it('pages a soft-delete table live-only into entities', async () => {
		const kept = await placeOrder(1)
		const gone = await placeOrder(2)
		await order.softDeleteById(gone.id)

		const page = await order.findPage({
			pagination: PAGE_ALL,
		})

		expect(page.data).toHaveLength(1)
		expect(page.data[0]).toBeInstanceOf(OrderEntity)
		expect((page.data[0] as OrderEntity).id).toBe(kept.id)
		expect(
			(
				await order.findPage({
					pagination: PAGE_ALL,
					withDeleted: true,
				})
			).meta,
		).toMatchObject({
			total_items: 2,
		})
	})
})

describe('relations through with against a real Postgres', () => {
	async function noteOn(parent: OrderEntity, body: string): Promise<string> {
		const id = generateId('ont')

		await order_note.insert({
			body,
			order_id: parent.id,
			order_note_id: id,
		})

		return id
	}

	/** The order row with its notes — `columns` keeps it a row, not an entity. */
	async function orderWithNotes(withDeleted?: boolean) {
		const [row] = (await order.findMany({
			columns: {
				order_id: true,
			},
			with: {
				notes: true,
			},
			withDeleted,
		})) as {
			notes: unknown[]
		}[]

		return row
	}

	it('drops removed rows from a many relation and hydrates the rest', async () => {
		const placed = await placeOrder()
		await noteOn(placed, 'kept')
		await order_note.softDeleteById(await noteOn(placed, 'removed'))

		const live = await orderWithNotes()

		expect(live?.notes).toHaveLength(1)
		expect(live?.notes[0]).toBeInstanceOf(OrderNoteEntity)
		expect(live?.notes[0]).toEqual({
			body: 'kept',
		})
		expect((await orderWithNotes(true))?.notes).toHaveLength(2)
		expect(
			await order.findById(placed.id, {
				with: {
					notes: true,
				},
			}),
		).toBeInstanceOf(OrderEntity)
	})

	it('carries the relations an entity read asked for on the entity', async () => {
		const placed = await placeOrder()
		await noteOn(placed, 'kept')
		await order_note.softDeleteById(await noteOn(placed, 'removed'))

		const found = (await order.findById(placed.id, {
			with: {
				notes: true,
			},
		})) as OrderEntity & {
			notes: OrderNoteEntity[]
		}

		expect(found).toBeInstanceOf(OrderEntity)
		expect(found.id).toBe(placed.id)
		expect(found.notes).toHaveLength(1)
		expect(found.notes[0]).toBeInstanceOf(OrderNoteEntity)
		expect(found.notes[0]?.body).toBe('kept')
	})

	it('carries nested relations through an entity at every depth', async () => {
		const placed = await placeOrder()
		await noteOn(placed, 'first')
		await order_item.insert({
			order_id: placed.id,
			order_item_id: generateId('ori'),
			quantity: 2,
			sku: 'NESTED',
		})

		const [item] = (await order_item.findMany({
			with: {
				order: {
					with: {
						notes: true,
					},
				},
			},
		})) as {
			order: OrderEntity & {
				notes: OrderNoteEntity[]
			}
			sku: string
		}[]

		expect(item?.sku).toBe('NESTED')
		expect(item?.order).toBeInstanceOf(OrderEntity)
		expect(item?.order.id).toBe(placed.id)
		expect(item?.order.notes).toHaveLength(1)
		expect(item?.order.notes[0]).toBeInstanceOf(OrderNoteEntity)
		expect(item?.order.notes[0]?.body).toBe('first')
	})

	it('carries a relation that picks columns as a plain row on the entity', async () => {
		const placed = await placeOrder()
		await noteOn(placed, 'picked')

		const found = (await order.findById(placed.id, {
			with: {
				notes: {
					columns: {
						body: true,
					},
				},
			},
		})) as OrderEntity & {
			notes: Record<string, unknown>[]
		}

		expect(found).toBeInstanceOf(OrderEntity)
		expect(found.notes).toEqual([
			{
				body: 'picked',
			},
		])
		expect(found.notes[0]).not.toBeInstanceOf(OrderNoteEntity)
	})

	it('carries the relations on every entity of a page', async () => {
		const placed = await placeOrder()
		await noteOn(placed, 'paged')

		const page = await order.findPage({
			pagination: {
				limit: 10,
				mode: 'page',
				page: 1,
			},
			with: {
				notes: true,
			},
		})
		const [first] = page.data as (OrderEntity & {
			notes: OrderNoteEntity[]
		})[]

		expect(first).toBeInstanceOf(OrderEntity)
		expect(first?.notes[0]).toBeInstanceOf(OrderNoteEntity)
		expect(first?.notes[0]?.body).toBe('paged')
	})

	it('reads a one relation to a removed row whole, while the root and the list still leave it out', async () => {
		const live = await placeOrder(1)
		const gone = await placeOrder(2)
		await order_item.insertMany([
			{
				order_id: live.id,
				order_item_id: generateId('ori'),
				quantity: 1,
				sku: 'LIVE',
			},
			{
				order_id: gone.id,
				order_item_id: generateId('ori'),
				quantity: 1,
				sku: 'GONE',
			},
		])
		await order.softDeleteById(gone.id)

		const read = (relation: unknown) =>
			order_item.findMany({
				orderBy: (
					fields: Record<string, never>,
					{
						asc,
					}: {
						asc: (c: never) => unknown
					},
				) => [
					asc(fields.sku),
				],
				with: {
					order: relation,
				},
			}) as Promise<Record<string, unknown>[]>

		const [goneItem, liveItem] = await read(true)

		expect(goneItem?.order).toBeInstanceOf(OrderEntity)
		expect(goneItem?.order).toMatchObject({
			id: gone.id,
			removed: true,
		})
		expect(liveItem?.order).toBeInstanceOf(OrderEntity)

		const [goneStatus, liveStatus] = await read({
			columns: {
				status: true,
			},
		})

		// Only the columns asked for: the soft-delete column is not added.
		expect(goneStatus?.order).toEqual({
			status: 'NEW',
		})
		expect(liveStatus?.order).toEqual({
			status: 'NEW',
		})

		// The removed row itself is still not found, directly or in a list.
		expect(await order.findById(gone.id)).toBeUndefined()
		expect(
			((await order.findMany()) as OrderEntity[]).map((row) => row.id),
		).not.toContain(gone.id)
	})
})

describe('upsert against a real Postgres', () => {
	it('sets the inserted values on a conflict when set is left out', async () => {
		const placed = await placeOrder()
		const id = generateId('ori')
		const write = (quantity: number) =>
			order_item.upsert({
				data: {
					order_id: placed.id,
					order_item_id: id,
					quantity,
					sku: 'A',
				},
				target: [
					'order_item_id',
				],
			})

		await write(1)
		const updated = (await write(5)) as Record<string, unknown>

		expect(updated.quantity).toBe(5)
		expect(await order_item.count()).toBe(1)
	})
})

describe('upsertMany against a real Postgres', () => {
	const item = (order_id: string, order_item_id: string, quantity: number) => ({
		order_id,
		order_item_id,
		quantity,
		sku: `SKU-${quantity}`,
	})

	it('inserts the new rows and updates the existing ones, each with its own values, in one call', async () => {
		const placed = await placeOrder()
		const [a, b, c] = [
			generateId('ori'),
			generateId('ori'),
			generateId('ori'),
		]

		await order_item.upsertMany({
			data: [
				item(placed.id, a, 1),
				item(placed.id, b, 2),
			],
			target: [
				'order_item_id',
			],
		})
		const written = (await order_item.upsertMany({
			data: [
				item(placed.id, b, 20),
				item(placed.id, c, 30),
				item(placed.id, a, 10),
			],
			returning: {
				order_item_id: true,
				quantity: true,
			},
			target: [
				'order_item_id',
			],
		})) as Record<string, unknown>[]

		expect(
			written.sort((x, y) => Number(x.quantity) - Number(y.quantity)),
		).toEqual([
			{
				order_item_id: a,
				quantity: 10,
			},
			{
				order_item_id: b,
				quantity: 20,
			},
			{
				order_item_id: c,
				quantity: 30,
			},
		])
		expect(await order_item.count()).toBe(3)
		expect(
			((await order_item.findMany()) as Record<string, unknown>[]).map(
				(row) => `${row.sku}:${row.quantity}`,
			),
		).toEqual(
			expect.arrayContaining([
				'SKU-10:10',
				'SKU-20:20',
				'SKU-30:30',
			]),
		)
	})

	it('sends nothing for an empty list', async () => {
		await expect(
			order_item.upsertMany({
				data: [],
				target: [
					'order_item_id',
				],
			}),
		).resolves.toEqual([])
	})

	it('fails loudly on two rows the database sees as one key, even when they read apart', async () => {
		const id = crypto.randomUUID()

		// Upper and lower case are two strings to the repository and one uuid
		// to Postgres — `order` keeps a uuid key the database fills: the
		// statement itself refuses to touch the row twice.
		await expect(
			order.upsertMany({
				data: [
					{
						order_id: id,
						status: 'NEW',
						total: 1,
					},
					{
						order_id: id.toUpperCase(),
						status: 'NEW',
						total: 2,
					},
				],
				target: [
					'order_id',
				],
			}),
		).rejects.toThrow(
			expect.objectContaining({
				cause: expect.objectContaining({
					message: expect.stringContaining(
						'ON CONFLICT DO UPDATE command cannot affect row a second time',
					),
				}),
			}),
		)
		expect(await order.count()).toBe(0)
	})

	it('refuses a repeated key before the statement', async () => {
		const placed = await placeOrder()
		const id = generateId('ori')

		await expect(
			order_item.upsertMany({
				data: [
					item(placed.id, id, 1),
					item(placed.id, id, 2),
				],
				target: [
					'order_item_id',
				],
			}),
		).rejects.toThrow('got rows 0 and 1 with the same (order_item_id)')
		expect(await order_item.count()).toBe(0)
	})

	it('refuses past the bind-parameter ceiling with its own error — set and where counted — and fills it', async () => {
		const placed = await placeOrder()
		// Five parameters a row — four columns and the stamped is_test — and one
		// for the conflict's own side of the test mark: 13 106 rows is 65 531,
		// the most that fits under 65 535.
		const rows = (n: number) =>
			Array.from(
				{
					length: n,
				},
				(_, index) => item(placed.id, generateId('ori'), index),
			)

		await expect(
			order_item.upsertMany({
				data: rows(13_107),
				target: [
					'order_item_id',
				],
			}),
		).rejects.toThrow('would bind 65536 parameters for 13107 rows')

		// The rows fit; the three values of the set and the two of where do not.
		await expect(
			order_item.upsertMany({
				data: rows(13_106),
				set: {
					order_id: placed.id,
					quantity: 1,
					sku: 'SET',
				},
				target: [
					'order_item_id',
				],
				where: (fields: Record<string, never>, { and, gt }: WhereOperators) =>
					and(gt(fields.quantity, 0), gt(fields.quantity, -1)),
			}),
		).rejects.toThrow('would bind 65536 parameters for 13106 rows')
		expect(await order_item.count()).toBe(0)

		const written = await order_item.upsertMany({
			data: rows(13_106),
			returning: {
				order_item_id: true,
			},
			target: [
				'order_item_id',
			],
		})

		expect(written).toHaveLength(13_106)
		expect(await order_item.count()).toBe(13_106)
	})

	it('moves a row across tenants without where — the documented hazard — and refuses it with the scope', async () => {
		const [tenantA, tenantB] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
		]
		const id = generateId('prd')
		const row = (organization_id: string, name: string) => ({
			active: true,
			created_at: new Date('2026-10-25T00:00:00.000Z'),
			name,
			organization_id,
			product_id: id,
			total_cents: 1,
		})
		const scopedTo =
			(organization_id: string) =>
			(fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.organization_id, organization_id)
		const tenantOf = async () =>
			(
				(await product.raw(
					sql`select organization_id, name from product where product_id = ${id}`,
				)) as Record<string, unknown>[]
			)[0]

		await product.insert(row(tenantA, 'A'))

		await expect(
			product.upsert({
				data: row(tenantB, 'B'),
				target: [
					'product_id',
				],
				where: scopedTo(tenantB),
			}),
		).rejects.toThrow('insert returned no rows')
		await expect(
			product.upsertMany({
				data: [
					row(tenantB, 'B'),
				],
				target: [
					'product_id',
				],
				where: scopedTo(tenantB),
			}),
		).rejects.toThrow('wrote 0 of 1 rows')
		expect(await tenantOf()).toEqual({
			name: 'A',
			organization_id: tenantA,
		})

		await product.upsertMany({
			data: [
				row(tenantB, 'B'),
			],
			target: [
				'product_id',
			],
		})
		expect(await tenantOf()).toEqual({
			name: 'B',
			organization_id: tenantB,
		})
	})

	it('does not resurrect a removed row, and rolls back the rows that had landed', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)
		const fresh = crypto.randomUUID()

		await expect(
			order.upsertMany({
				data: [
					{
						order_id: fresh,
						status: 'NEW',
						total: 1,
					},
					{
						order_id: placed.id,
						status: 'PAID',
						total: 2,
					},
				],
				target: [
					'order_id',
				],
			}),
		).rejects.toThrow('upsertMany wrote 1 of 2 rows in "order"')
		expect(
			await order.findById(fresh, {
				withDeleted: true,
			}),
		).toBeUndefined()
		expect(
			await order.findById(placed.id, {
				withDeleted: true,
			}),
		).toMatchObject({
			removed: true,
			status: 'NEW',
		})
	})

	it('stamps created_by on insert and keeps it on update, stamping updated_by', async () => {
		const id = crypto.randomUUID()

		registerAuditActor(() => 'user-1')
		await order.upsertMany({
			data: [
				{
					order_id: id,
					status: 'NEW',
					total: 1,
				},
			],
			target: [
				'order_id',
			],
		})
		registerAuditActor(() => 'user-2')
		await order.upsertMany({
			data: [
				{
					order_id: id,
					status: 'PAID',
					total: 1,
				},
			],
			target: [
				'order_id',
			],
		})
		registerAuditActor(undefined)

		const [row] = await order.raw(
			sql`select status, created_by, updated_by from "order" where order_id = ${id}`,
		)

		expect(row).toEqual({
			created_by: 'user-1',
			status: 'PAID',
			updated_by: 'user-2',
		})
	})

	it('rolls back with the transaction it ran in', async () => {
		const placed = await placeOrder()

		await expect(
			service.upsertManyThenFail([
				item(placed.id, generateId('ori'), 1),
			]),
		).rejects.toThrow('changed its mind')
		expect(await order_item.count()).toBe(0)
	})

	it('inside a transaction, a refusal undoes only its own statement', async () => {
		const placed = await placeOrder()
		await order.softDeleteById(placed.id)

		const refusal = await service.placeThenRefusedUpsertMany([
			{
				order_id: crypto.randomUUID(),
				status: 'NEW',
				total: 1,
			},
			{
				order_id: placed.id,
				status: 'PAID',
				total: 2,
			},
		])

		expect(refusal).toContain('wrote 1 of 2 rows')
		expect(
			(
				(await order.findMany({
					withDeleted: true,
				})) as OrderEntity[]
			)
				.map((row) => row.status)
				.sort(),
		).toEqual([
			'KEPT',
			'NEW',
		])
	})
})

describe('cursor pages over a microsecond timestamp against a real Postgres', () => {
	it('walks rows written in one statement, which share now() to the microsecond', async () => {
		// One statement, one now(): every row holds the same microsecond value,
		// which a JavaScript Date cannot represent. Two later rows give the
		// walk something to cross into.
		await product.raw(sql`
			insert into product
				(product_id, organization_id, name, total_cents, active, created_at)
			select 'prd_' || lpad(n::text, 24, '0'), ${ORG}::uuid, 'batch ' || n, n, true, now()
			from generate_series(1, 9) as n
		`)
		await product.raw(sql`
			insert into product
				(product_id, organization_id, name, total_cents, active, created_at)
			select 'prd_' || lpad((100 + n)::text, 24, '0'), ${ORG}::uuid, 'later ' || n, n, true, now() + interval '1 second'
			from generate_series(1, 2) as n
		`)

		const sort = [
			{
				direction: 'desc',
				field: 'created_at',
			},
		] as const
		const read = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
			product.findPage({
				pagination: {
					cursor,
					limit: 4,
					mode: 'cursor',
				},
				sort,
			})
		const names = (page: { data: unknown[] }) =>
			(page.data as Product[]).map((row) => row.name)

		const forward: string[][] = []
		let page = await read()
		forward.push(names(page))

		while (page.meta.next_cursor) {
			page = await read({
				direction: 'next',
				value: page.meta.next_cursor as string,
			})
			forward.push(names(page))
		}

		const seen = forward.flat()

		expect(seen).toHaveLength(11)
		expect(new Set(seen).size).toBe(11)
		expect(seen.slice(0, 2).sort()).toEqual([
			'later 1',
			'later 2',
		])

		const backward: string[][] = [
			names(page),
		]

		while (page.meta.previous_cursor) {
			page = await read({
				direction: 'previous',
				value: page.meta.previous_cursor as string,
			})
			backward.unshift(names(page))
		}

		expect(backward).toEqual(forward)
	})
})

describe('upsert with nothing to set against a real Postgres', () => {
	it('still hands the row back on a conflict', async () => {
		const placed = await placeOrder()
		const id = generateId('ori')
		const write = () =>
			order_item.upsert({
				data: {
					order_id: placed.id,
					order_item_id: id,
					quantity: 1,
					sku: 'A',
				},
				set: {},
				target: [
					'order_item_id',
				],
			})

		await write()

		expect(await write()).toMatchObject({
			order_item_id: id,
			quantity: 1,
		})
	})
})

describe('findPage refusals against a real Postgres', () => {
	it('refuses a bad page call without leaving a rejection unhandled', async () => {
		const unhandled: unknown[] = []
		const listener = (reason: unknown) => {
			unhandled.push(reason)
		}

		await seedProducts()
		process.on('unhandledRejection', listener)

		try {
			for (const [call, message] of [
				[
					{
						where: {
							organization_id: undefined,
						},
					},
					'where.organization_id is undefined',
				],
				[
					{
						filter: {
							nope: {
								operator: 'present',
							},
						},
						where: {
							organization_id: ORG,
						},
					},
					'filter names "nope"',
				],
				[
					{
						search: {
							fields: [
								'nope',
							],
							mode: 'contains',
							term: 'x',
						},
						where: {
							organization_id: ORG,
						},
					},
					'search names "nope"',
				],
			] as const) {
				await expect(
					product.findPage({
						...(call as Record<string, unknown>),
						pagination: {
							limit: 5,
							mode: 'page',
							page: 1,
						},
					}),
				).rejects.toThrow(message)
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
		} finally {
			process.off('unhandledRejection', listener)
		}

		expect(unhandled).toEqual([])
	})

	it('names an unknown sort field instead of failing on a missing column', async () => {
		await expect(
			product.findPage({
				pagination: {
					limit: 5,
					mode: 'cursor',
				},
				sort: [
					{
						direction: 'asc',
						field: 'nope; drop table product',
					},
				],
			}),
		).rejects.toThrow(
			'[TableRepository] sort names "nope; drop table product", which is not a column of this table',
		)
	})

	it('answers a forged cursor value the column cannot hold as a bad cursor, never a server error', async () => {
		await seedProducts()

		const forge = (sort: string, values: unknown[]) =>
			Buffer.from(
				JSON.stringify({
					signature: sort,
					table: 'product',
					values,
					version: 1,
				}),
			).toString('base64url')
		const attempts = [
			// Refused while decoding: the key is text, and this is no text at all.
			[
				'product_id:asc',
				[
					42,
				],
				undefined,
			],
			// Refused while decoding: text, but not an id of the key's prefix.
			[
				'product_id:asc',
				[
					"x' OR '1'='1",
				],
				undefined,
			],
			[
				'product_id:asc',
				[
					generateId('usr'),
				],
				undefined,
			],
			// Well-formed text the database refuses: a 13th month.
			[
				'created_at:desc,product_id:asc',
				[
					'2026-13-45T00:00:00.000000',
					generateId('prd'),
				],
				[
					{
						direction: 'desc',
						field: 'created_at',
					},
				] as const,
			],
		] as const

		for (const [signature, values, sort] of attempts) {
			const failure = await product
				.findPage({
					pagination: {
						cursor: {
							direction: 'next',
							value: forge(signature, [
								...values,
							]),
						},
						limit: 5,
						mode: 'cursor',
					},
					sort,
					where: {
						organization_id: ORG,
					},
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				)

			expect(failure).toBeInstanceOf(BadRequestError)
			expect((failure as BadRequestError).code).toBe('database.invalid_cursor')
			expect((failure as BadRequestError).metadata).toBeUndefined()
			expect((failure as BadRequestError).message).toBe(
				'The cursor is not valid for this list.',
			)
			expect(failure).toMatchObject({
				detail: expect.stringContaining('not a cursor this table issued'),
			})
		}
	})

	it('turns an empty page around onto exactly the page it came from', async () => {
		const rows = await seedProducts()
		const expected = [
			...rows,
		]
			.sort(bySort)
			.map((row) => row.product_id)
		const read = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
			product.findPage({
				pagination: {
					cursor,
					limit: 4,
					mode: 'cursor',
				},
				sort: SORT,
				where: {
					organization_id: ORG,
				},
			})
		const ids = (page: { data: unknown[] }) =>
			(page.data as Product[]).map((row) => row.product_id)

		// Forward: walk to the second-to-last page, then remove the last
		// page's rows, so the cursor the walk holds now leads to nothing.
		const pages = [
			await read(),
		]

		while (pages.at(-1)?.meta.next_cursor) {
			pages.push(
				await read({
					direction: 'next',
					value: pages.at(-1)?.meta.next_cursor as string,
				}),
			)
		}

		expect(pages.flatMap(ids)).toEqual(expected)

		const lastFull = pages.at(-2) as (typeof pages)[number]

		await product.deleteManyByIds(ids(pages.at(-1) as (typeof pages)[number]))

		const empty = await read({
			direction: 'next',
			value: lastFull.meta.next_cursor as string,
		})

		expect(empty.data).toEqual([])
		expect(empty.meta.has_more).toBe(false)

		const back = await read({
			direction: 'previous',
			value: empty.meta.previous_cursor as string,
		})

		expect(ids(back)).toEqual(ids(lastFull))
		expect(back.meta.has_more).toBe(false)
		expect(back.meta.previous_cursor).toBeTypeOf('string')

		// Backward, the mirror: from the second page back past a first page
		// that is gone, then forward again.
		const second = pages[1] as (typeof pages)[number]

		await product.deleteManyByIds(ids(pages[0] as (typeof pages)[number]))

		const before = await read({
			direction: 'previous',
			value: second.meta.previous_cursor as string,
		})

		expect(before.data).toEqual([])

		const again = await read({
			direction: 'next',
			value: before.meta.next_cursor as string,
		})

		expect(ids(again)).toEqual(ids(second))
		expect(again.meta.previous_cursor).toBeUndefined()
	})
})

describe('cursor pages over dates and timestamps against a real Postgres', () => {
	const dated = pgTable('dated_item', {
		dated_item_id: uuid('dated_item_id').primaryKey(),
		day: date('day', {
			mode: 'date',
		}),
		day_text: date('day_text'),
		noted_at: timestamp('noted_at'),
		stamped_at: timestamp('stamped_at', {
			withTimezone: true,
		}),
	})

	/** A pool whose every session renders dates the way a cast would not parse back. */
	async function session(options?: string) {
		const { Pool } = await import('pg')
		const pool = new Pool({
			connectionString: URL,
			...(options
				? {
						options,
					}
				: {}),
		})
		const database = drizzle(pool, {
			schema: {
				dated_item: dated,
			},
		})

		return {
			pool,
			repository: new TableRepository(() => database, 'dated_item', dated),
		}
	}

	let iso: Awaited<ReturnType<typeof session>>
	let dmy: Awaited<ReturnType<typeof session>>

	beforeAll(async () => {
		iso = await session()
		dmy = await session('-c DateStyle=SQL,DMY -c TimeZone=America/Sao_Paulo')

		await iso.pool.query('DROP TABLE IF EXISTS dated_item')
		await iso.pool.query(`
			CREATE TABLE dated_item (
				dated_item_id uuid PRIMARY KEY,
				day date,
				day_text date,
				noted_at timestamp,
				stamped_at timestamptz
			)
		`)
		// Ties on every column, NULLs on each, and microseconds a Date cannot
		// hold. Days past the 12th, so a DMY reading of an MDY text cannot
		// pass by accident.
		await iso.pool.query(`
			INSERT INTO dated_item (dated_item_id, day, day_text, noted_at, stamped_at)
			SELECT
				('0190a0b0-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
				CASE WHEN n % 5 = 0 THEN NULL ELSE date '2026-01-13' + (n % 4) END,
				CASE WHEN n % 6 = 0 THEN NULL ELSE date '2026-02-14' + (n % 3) END,
				CASE WHEN n % 7 = 0 THEN NULL ELSE timestamp '2026-03-15 10:00:00.123456' + (n % 3) * interval '1 microsecond' END,
				timestamptz '2026-04-16 23:30:00.654321+00' + (n % 4) * interval '1 microsecond'
			FROM generate_series(1, 23) AS n
		`)
	})

	afterAll(async () => {
		await iso.pool.query('DROP TABLE IF EXISTS dated_item')
		await iso.pool.end()
		await dmy.pool.end()
	})

	async function truth(clause: string): Promise<string[]> {
		const result = await iso.pool.query(
			`SELECT dated_item_id FROM dated_item ORDER BY ${clause}`,
		)

		return result.rows.map((row) => row.dated_item_id as string)
	}

	async function walk(
		repository: TableRepository,
		sort: {
			direction: 'asc' | 'desc'
			field: string
		}[],
	) {
		const read = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
			repository.findPage({
				pagination: {
					cursor,
					limit: 4,
					mode: 'cursor',
				},
				sort,
			})
		const ids = (page: { data: unknown[] }) =>
			(
				page.data as {
					dated_item_id: string
				}[]
			).map((row) => row.dated_item_id)
		const forward: string[][] = []
		let page = await read()
		forward.push(ids(page))

		while (page.meta.next_cursor) {
			page = await read({
				direction: 'next',
				value: page.meta.next_cursor as string,
			})
			forward.push(ids(page))
		}

		const backward: string[][] = [
			ids(page),
		]

		while (page.meta.previous_cursor) {
			page = await read({
				direction: 'previous',
				value: page.meta.previous_cursor as string,
			})
			backward.unshift(ids(page))
		}

		return {
			backward,
			forward,
		}
	}

	const cases = [
		[
			'day',
			'asc',
			'day ASC NULLS LAST, dated_item_id ASC',
		],
		[
			'day',
			'desc',
			'day DESC NULLS LAST, dated_item_id ASC',
		],
		[
			'day_text',
			'asc',
			'day_text ASC NULLS LAST, dated_item_id ASC',
		],
		[
			'day_text',
			'desc',
			'day_text DESC NULLS LAST, dated_item_id ASC',
		],
		[
			'noted_at',
			'asc',
			'noted_at ASC NULLS LAST, dated_item_id ASC',
		],
		[
			'stamped_at',
			'desc',
			'stamped_at DESC NULLS LAST, dated_item_id ASC',
		],
	] as const

	for (const [field, direction, clause] of cases) {
		it(`walks ${field} ${direction} forward and back, a date in either mode`, async () => {
			const expected = await truth(clause)
			const { backward, forward } = await walk(iso.repository, [
				{
					direction,
					field,
				},
			])

			expect(forward.flat()).toEqual(expected)
			expect(backward).toEqual(forward)
		})

		it(`walks ${field} ${direction} under DateStyle SQL, DMY and another zone`, async () => {
			const style = await dmy.pool.query('SHOW DateStyle')

			expect(style.rows[0].DateStyle).toBe('SQL, DMY')

			const expected = await truth(clause)
			const { backward, forward } = await walk(dmy.repository, [
				{
					direction,
					field,
				},
			])

			expect(forward.flat()).toEqual(expected)
			expect(backward).toEqual(forward)
		})
	}

	it('resumes in one session a cursor issued in another', async () => {
		const sort = [
			{
				direction: 'desc',
				field: 'stamped_at',
			},
		] as const
		const first = await iso.repository.findPage({
			pagination: {
				limit: 4,
				mode: 'cursor',
			},
			sort,
		})
		const next = {
			direction: 'next',
			value: first.meta.next_cursor as string,
		} as const
		const page = (repository: TableRepository) =>
			repository.findPage({
				pagination: {
					cursor: next,
					limit: 4,
					mode: 'cursor',
				},
				sort,
			})

		// By id: a string-mode column reads back in the session's DateStyle,
		// so the two sessions spell the same values differently.
		const ids = async (repository: TableRepository) =>
			(
				(await page(repository)).data as {
					dated_item_id: string
				}[]
			).map((row) => row.dated_item_id)

		expect(await ids(dmy.repository)).toEqual(await ids(iso.repository))
		expect(await ids(iso.repository)).toHaveLength(4)
	})
})

describe("cursor pages past query-dsl's cap against a real Postgres", () => {
	const LONG = 'é'.repeat(4990)
	const BY_NAME = [
		{
			direction: 'asc',
			field: 'name',
		},
	] as const

	/**
	 * Names of about 5000 characters, two of them tied so the key breaks the
	 * tie, a few short ones so value cursors show up in the same walk, and
	 * long names in the other tenant interleaved with these.
	 */
	async function seedLongNames(): Promise<void> {
		const row = (organization: string, name: string): Product => ({
			active: true,
			category: null,
			created_at: new Date('2026-10-23T12:00:00.000Z'),
			name,
			organization_id: organization,
			product_id: generateId('prd'),
			tags: null,
			total_cents: 100,
		})

		await product.insertMany([
			...Array.from(
				{
					length: 12,
				},
				(_, index) =>
					row(
						ORG,
						`${String.fromCharCode(97 + ((index * 7) % 12))}${LONG}${index}`,
					),
			),
			row(ORG, `m${LONG}`),
			row(ORG, `m${LONG}`),
			row(ORG, 'short 1'),
			row(ORG, 'short 2'),
			row(ORG, 'Short 3'),
			...[
				'b',
				'f',
				'k',
				'p',
			].map((first) => row(OTHER_ORG, `${first}${LONG}`)),
		])
	}

	const read = (
		cursor?: {
			direction: 'next' | 'previous'
			value: string
		},
		organization = ORG,
	) =>
		product.findPage({
			pagination: {
				cursor,
				limit: 3,
				mode: 'cursor',
			},
			sort: BY_NAME,
			where: {
				organization_id: organization,
			},
		})
	const ids = (page: { data: unknown[] }) =>
		(page.data as Product[]).map((row) => row.product_id)
	const payloadOf = (cursor: string) =>
		JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))

	it('walks every page forward and back on ~5000-character names, each cursor one the query schema accepts', async () => {
		await seedLongNames()

		const truth = (
			await product.raw(sql`
				select product_id from product
				where organization_id = ${ORG}::uuid
				order by name asc, product_id asc
			`)
		).map((row) => row.product_id as string)
		const issued: string[] = []
		const take = (cursor: unknown) => {
			if (typeof cursor === 'string') {
				issued.push(cursor)
			}
			return cursor as string
		}

		const forward: string[][] = []
		let page = await read()
		forward.push(ids(page))
		take(page.meta.next_cursor)

		while (page.meta.next_cursor) {
			page = await read({
				direction: 'next',
				value: page.meta.next_cursor as string,
			})
			forward.push(ids(page))
			take(page.meta.next_cursor)
			take(page.meta.previous_cursor)
		}

		expect(truth).toHaveLength(17)
		expect(forward.flat()).toEqual(truth)

		const backward: string[][] = [
			ids(page),
		]

		while (page.meta.previous_cursor) {
			page = await read({
				direction: 'previous',
				value: page.meta.previous_cursor as string,
			})
			backward.unshift(ids(page))
			take(page.meta.next_cursor)
			take(page.meta.previous_cursor)
		}

		expect(backward).toEqual(forward)

		for (const cursor of issued) {
			expect(cursor.length).toBeLessThanOrEqual(maxCursorLength)
			expect(
				CursorPaginationSchema().parse({
					next_cursor: cursor,
				}).cursor?.value,
			).toBe(cursor)
		}

		// Both kinds were exercised: the long names by reference, the short
		// ones by value.
		const kinds = new Set(
			issued.map((cursor) =>
				'reference' in payloadOf(cursor) ? 'reference' : 'values',
			),
		)

		expect(kinds).toEqual(
			new Set([
				'reference',
				'values',
			]),
		)
	})

	it('reads a microsecond timestamp back through a reference, so ties on the long name still walk', async () => {
		// One statement, one now(): every row shares the long name and the
		// same microsecond, which only the database's own text keeps.
		await product.raw(sql`
			insert into product
				(product_id, organization_id, name, total_cents, active, created_at)
			select 'prd_' || lpad(n::text, 24, '0'), ${ORG}::uuid, ${`a${LONG}`}, n, true, now()
			from generate_series(1, 7) as n
		`)

		const sort = [
			{
				direction: 'asc',
				field: 'name',
			},
			{
				direction: 'desc',
				field: 'created_at',
			},
		] as const
		const page = (cursor?: { direction: 'next' | 'previous'; value: string }) =>
			product.findPage({
				pagination: {
					cursor,
					limit: 3,
					mode: 'cursor',
				},
				sort,
				where: {
					organization_id: ORG,
				},
			})
		const truth = (
			await product.raw(sql`
				select product_id from product
				order by name asc, created_at desc, product_id asc
			`)
		).map((row) => row.product_id as string)

		const forward: string[][] = []
		let current = await page()
		forward.push(ids(current))

		while (current.meta.next_cursor) {
			expect('reference' in payloadOf(current.meta.next_cursor as string)).toBe(
				true,
			)
			current = await page({
				direction: 'next',
				value: current.meta.next_cursor as string,
			})
			forward.push(ids(current))
		}

		expect(forward.flat()).toEqual(truth)

		const backward: string[][] = [
			ids(current),
		]

		while (current.meta.previous_cursor) {
			current = await page({
				direction: 'previous',
				value: current.meta.previous_cursor as string,
			})
			backward.unshift(ids(current))
		}

		expect(backward).toEqual(forward)
	})

	it('answers a reference cursor whose boundary row was deleted with cursor_expired', async () => {
		await seedLongNames()

		const first = await read()
		const cursor = first.meta.next_cursor as string
		const boundary = ids(first)[2]

		expect(payloadOf(cursor).reference).toBe(boundary)
		expect(
			await product.deleteManyByIds([
				boundary,
			]),
		).toBe(1)

		const refused = await read({
			direction: 'next',
			value: cursor,
		}).catch((error: unknown) => error)

		expect(refused).toBeInstanceOf(BadRequestError)
		expect((refused as BadRequestError).code).toBe('database.cursor_expired')
		expect((refused as BadRequestError).metadata).toBeUndefined()
	})

	it('follows the soft-delete rule: a removed boundary expires, unless withDeleted reads it', async () => {
		const placed = await order.insertMany(
			[
				'a',
				'b',
				'c',
				'd',
			].map((first) => ({
				status: `${first}${LONG}`,
				total: 1,
			})),
		)
		const byStatus = [
			{
				direction: 'asc',
				field: 'status',
			},
		] as const
		const page = (value?: string, withDeleted = false) =>
			order.findPage({
				pagination: {
					cursor: value
						? {
								direction: 'next',
								value,
							}
						: undefined,
					limit: 2,
					mode: 'cursor',
				},
				sort: byStatus,
				withDeleted,
			})

		const first = await page()
		const cursor = first.meta.next_cursor as string
		const boundary = (first.data as OrderEntity[])[1]

		expect(placed).toHaveLength(4)
		expect(payloadOf(cursor).reference).toBe(boundary.id)

		await order.softDeleteById(boundary.id)

		await expect(page(cursor)).rejects.toMatchObject({
			code: 'database.cursor_expired',
		})
		expect(
			((await page(cursor, true)).data as OrderEntity[]).map(
				(entity) => entity.status[0],
			),
		).toEqual([
			'c',
			'd',
		])
	})

	it("refuses a reference cursor naming another tenant's row exactly as one naming no row", async () => {
		await seedLongNames()

		const theirs = await read(undefined, OTHER_ORG)
		const foreign = theirs.meta.next_cursor as string
		const foreignRow = payloadOf(foreign).reference as string

		expect(ids(theirs)).toContain(foreignRow)

		const refusal = async (value: string) =>
			(await read({
				direction: 'next',
				value,
			}).catch((error: unknown) => error)) as BadRequestError
		const leaked = await refusal(foreign)
		const missing = await refusal(
			Buffer.from(
				JSON.stringify({
					...payloadOf(foreign),
					reference: generateId('prd'),
				}),
			).toString('base64url'),
		)

		expect(leaked).toBeInstanceOf(BadRequestError)
		expect(leaked.code).toBe('database.cursor_expired')
		expect(leaked.metadata).toBeUndefined()
		// The same answer as a key that names nothing: no value of their row,
		// not even that it exists.
		expect(leaked.message).toBe(missing.message)
		expect(leaked.code).toBe(missing.code)
		expect(leaked.message).not.toContain(foreignRow)
		expect(leaked.message).not.toContain(LONG.slice(0, 10))
	})
})

describe('is_test against a real Postgres', () => {
	/** What the database holds, read around the repository. */
	async function marks(): Promise<Record<string, boolean>> {
		const rows = await order.raw(
			sql`select order_id, is_test from "order" order by order_id`,
		)

		return Object.fromEntries(
			rows.map((row) => [
				row.order_id as string,
				row.is_test as boolean,
			]),
		)
	}

	it('defaults a row written around the repository to false', async () => {
		await order.raw(sql`insert into "order" (status, total) values ('NEW', 1)`)

		expect(Object.values(await marks())).toEqual([
			false,
		])
	})

	it('writes false outside a test context and true inside, and reads it back as a boolean', async () => {
		const real = await placeOrder()
		const test = await runInTest(() => placeOrder())

		expect(await marks()).toEqual({
			[real.id]: false,
			[test.id]: true,
		})
		await expect(
			runInTest(() =>
				order.findById(test.id, {
					columns: {
						is_test: true,
					},
				}),
			),
		).resolves.toEqual({
			is_test: true,
		})
	})

	it('marks what a transaction inserts inside a test context', async () => {
		await runInTest(() => service.insertThenCountRaw())

		expect(Object.values(await marks())).toEqual([
			true,
		])
	})

	it('marks every row of insertMany and upsertMany inside a test context', async () => {
		await runInTest(async () => {
			await order.insertMany([
				{
					status: 'NEW',
					total: 1,
				},
				{
					status: 'NEW',
					total: 2,
				},
			])
			await order.upsertMany({
				data: [
					{
						order_id: crypto.randomUUID(),
						status: 'NEW',
						total: 3,
					},
				],
				target: [
					'order_id',
				],
			})
		})

		expect(Object.values(await marks())).toEqual([
			true,
			true,
			true,
		])
	})

	/** The open builder, as this file's loosely typed repository leaves it. */
	type OpenQuery = PromiseLike<Record<string, unknown>[]> & {
		crossJoin: (table: unknown, on?: unknown) => OpenQuery
		fullJoin: (table: unknown, on?: unknown) => OpenQuery
		innerJoin: (table: unknown, on?: unknown) => OpenQuery
		leftJoin: (table: unknown, on?: unknown) => OpenQuery
		rightJoin: (table: unknown, on?: unknown) => OpenQuery
		where: (condition: unknown) => OpenQuery
	}

	const rowsOf = async () => await (order.query() as OpenQuery)

	it('hides a test row from every read outside a test, by id included', async () => {
		const real = await placeOrder()
		const test = await runInTest(() => placeOrder())
		const byTest = {
			where: (fields: Record<string, unknown>, { eq }: WhereOperators) =>
				eq(fields.order_id as never, test.id),
		} as never
		const idsOf = (rows: unknown) =>
			(
				rows as {
					id?: string
					order_id: string
				}[]
			)
				.map((row) => row.id ?? row.order_id)
				.sort()

		await expect(order.findById(test.id)).resolves.toBeUndefined()
		await expect(order.findFirst(byTest)).resolves.toBeUndefined()
		await expect(order.exists(byTest)).resolves.toBe(false)
		await expect(order.count()).resolves.toBe(1)
		await expect(order.count(byTest)).resolves.toBe(0)
		expect(idsOf(await order.findMany())).toEqual([
			real.id,
		])
		expect(
			idsOf(
				await order.findMany({
					withDeleted: true,
				} as never),
			),
		).toEqual([
			real.id,
		])
		expect(idsOf(await rowsOf())).toEqual([
			real.id,
		])
		expect(
			idsOf(
				await (order.query() as OpenQuery)
					.where(sql`true`)
					.where(sql`1 = 1 or 1 = 2`),
			),
		).toEqual([
			real.id,
		])

		// Inside a test, both sides are read: a test uses the real catalog.
		await runInTest(async () => {
			expect(idsOf(await order.findMany())).toEqual(
				[
					real.id,
					test.id,
				].sort(),
			)
			await expect(order.count()).resolves.toBe(2)
			expect(idsOf(await rowsOf())).toHaveLength(2)
		})
	})

	it('keeps the test rows of a joined table and of a many relation out', async () => {
		const real = await placeOrder()
		const item = {
			order_id: real.id,
			quantity: 1,
			sku: 'real',
		}

		await order_item.insert(item)
		await runInTest(() =>
			order_item.insert({
				...item,
				sku: 'test',
			}),
		)

		const tables = materializeSchema(databaseSchema(createSchemaBuilder()))
		const joined = await (
			order.query((columns: Record<string, unknown>) => ({
				id: columns.order_id,
				sku: tables.order_item.sku,
			})) as OpenQuery
		).leftJoin(
			tables.order_item,
			sql`${tables.order_item.order_id} = ${tables.order.order_id}`,
		)

		expect(joined.map((row) => row.sku)).toEqual([
			'real',
		])

		const found = (await order.findById(real.id, {
			with: {
				items: true,
			},
		} as never)) as unknown as {
			items: {
				sku: string
			}[]
		}

		expect(found.items.map((row) => row.sku)).toEqual([
			'real',
		])
	})

	it('keeps every kind of join on its side, and the rows an outer join leaves alone', async () => {
		const real = await placeOrder()
		const test = await runInTest(() => placeOrder())
		const tables = materializeSchema(databaseSchema(createSchemaBuilder()))
		const item = (order_id: string, sku: string) => ({
			order_id,
			quantity: 1,
			sku,
		})

		await order_item.insert(item(real.id, 'real'))
		await order_item.insert(item(test.id, 'orphan'))
		await runInTest(() => order_item.insert(item(real.id, 'test')))

		const matches = sql`${tables.order_item.order_id} = ${tables.order.order_id}`
		const skus = async (
			join: 'crossJoin' | 'fullJoin' | 'innerJoin' | 'rightJoin',
			condition?: unknown,
		) => {
			const joined = (
				order.query((columns: Record<string, unknown>) => ({
					id: columns.order_id,
					sku: tables.order_item.sku,
				})) as OpenQuery
			)[join](tables.order_item, join === 'crossJoin' ? undefined : matches)

			return (await (condition ? joined.where(condition) : joined))
				.map((row) => `${row.id === real.id ? 'real' : row.id}:${row.sku}`)
				.sort()
		}

		expect(await skus('innerJoin')).toEqual([
			'real:real',
		])
		// The real line of a test order: its order does not exist, it does.
		for (const join of [
			'rightJoin',
			'fullJoin',
		] as const) {
			expect(await skus(join)).toEqual([
				'null:orphan',
				'real:real',
			])
		}
		expect(await skus('crossJoin', sql`true or false`)).toEqual([
			'real:orphan',
			'real:real',
		])
	})

	it('writes on its own side only: neither reaches the other, and no mark changes', async () => {
		const real = await placeOrder()
		const test = await runInTest(() => placeOrder())
		const attempts = (id: string) => [
			() =>
				order.updateById(id, {
					status: 'PAID',
				}),
			() => order.softDeleteById(id),
			() => order.deleteById(id),
			() =>
				order.upsert({
					data: {
						order_id: id,
						status: 'SHIPPED',
						total: 5,
					},
					target: [
						'order_id',
					],
				}),
		]

		for (const attempt of attempts(test.id)) {
			await expect(attempt()).rejects.toThrow()
		}
		for (const attempt of attempts(real.id)) {
			await expect(runInTest(attempt)).rejects.toThrow()
		}

		const everyRow = {
			data: {
				status: 'VOID',
			},
			where: () => sql`true`,
		} as never

		expect(await order.updateMany(everyRow)).toHaveLength(1)
		expect(await runInTest(() => order.updateMany(everyRow))).toHaveLength(1)
		await order.purgeMany({
			where: () => sql`true`,
		} as never)

		expect(await marks()).toEqual({
			[test.id]: true,
		})
	})

	it('answers whose a row is across the mark, and nothing for no row', async () => {
		const real = await placeOrder()
		const test = await runInTest(() => placeOrder())
		const ask = (id: string) =>
			order.isTestRow({
				where: (fields: Record<string, unknown>, { eq }: WhereOperators) =>
					eq(fields.order_id as never, id),
			})

		await expect(ask(real.id)).resolves.toBe(false)
		await expect(ask(test.id)).resolves.toBe(true)
		await expect(ask(crypto.randomUUID())).resolves.toBeUndefined()

		// Through a relation too: the row it hangs from is on the same side.
		await runInTest(() =>
			order_item.insert({
				order_id: test.id,
				quantity: 1,
				sku: 'theirs',
			}),
		)
		await expect(
			order_item.isTestRow({
				where: (_fields: unknown, { related }: never) =>
					(
						related as {
							order: {
								some: (condition: unknown) => unknown
							}
						}
					).order.some(
						(
							fields: {
								order_id: never
							},
							{ eq }: WhereOperators,
						) => eq(fields.order_id, test.id),
					),
			}),
		).resolves.toBe(true)
	})

	it('refuses a caller value and writes nothing', async () => {
		const placed = await placeOrder()

		await expect(
			order.insert({
				is_test: true,
				status: 'NEW',
				total: 1,
			} as never),
		).rejects.toThrow(/was given is_test, which no caller writes/)
		await expect(
			order.updateById(placed.id, {
				is_test: true,
			} as never),
		).rejects.toThrow(/was given is_test, which no caller writes/)

		expect(await marks()).toEqual({
			[placed.id]: false,
		})
	})
})

describe('prefixed ids against a real Postgres', () => {
	/** Every ms from here to +61 ends the time part on a different base62 digit. */
	const BASE_TIME = Date.UTC(2026, 11, 8) - (Date.UTC(2026, 11, 8) % 62)
	/** One fixed random part, so two ids can differ in nothing but one letter's case. */
	const sameRandom = (length: number) => new Uint8Array(length).fill(5)

	it('makes the key on insert and keeps it in a text COLLATE "C" column', async () => {
		const placed = await placeOrder()
		const before = Date.now()
		const inserted = (await order_item.insert({
			order_id: placed.id,
			quantity: 1,
			sku: 'GENERATED',
		})) as Record<string, unknown>
		const key = inserted.order_item_id as string

		expect(isId(key, 'ori')).toBe(true)
		expect(idTimestamp(key).getTime()).toBeGreaterThanOrEqual(before)
		expect(await order_item.findById(key)).toMatchObject({
			order_item_id: key,
			sku: 'GENERATED',
		})

		const [column] = await order_item.raw(sql`
			select data_type, collation_name
			from information_schema.columns
			where table_name = 'order_item' and column_name = 'order_item_id'
		`)

		expect(column).toEqual({
			collation_name: 'C',
			data_type: 'text',
		})
	})

	it('refuses a key of another table before Postgres sees it', async () => {
		const placed = await placeOrder()

		await expect(
			order_item.insert({
				order_id: placed.id,
				order_item_id: generateId('prd'),
				quantity: 1,
				sku: 'WRONG',
			}),
		).rejects.toThrow('which is not an id of prefix "ori"')
		expect(await order_item.count()).toBe(0)
	})

	it('hands rows back in creation order when ordered by the key, case included', async () => {
		const placed = await placeOrder()
		// Time digits 0-9, A-Z, a-z: `B` (11) before `a` (36) and `A` (10)
		// before `a`, which a case-folding collation would reverse. The pairs
		// built on one random part differ only in the case of that digit.
		const offsets = [
			0,
			9,
			10,
			11,
			35,
			36,
			37,
			61,
			62,
			62 * 62 + 10,
			62 * 62 + 36,
		]
		const created = offsets.map((offset) =>
			generateId('ori', {
				now: BASE_TIME + offset,
				randomBytes: sameRandom,
			}),
		)
		const upper = created[2] as string
		const lower = created[5] as string

		expect(upper.toLowerCase()).toBe(lower.toLowerCase())
		expect(upper).not.toBe(lower)

		// Inserted out of order: what comes back is the key's order, not the
		// order the rows were written in.
		const shuffle = [
			7,
			2,
			10,
			0,
			5,
			9,
			3,
			1,
			8,
			4,
			6,
		]

		expect(
			[
				...shuffle,
			].sort((x, y) => x - y),
		).toEqual(offsets.map((_, index) => index))

		await order_item.insertMany(
			shuffle.map((position, index) => ({
				order_id: placed.id,
				order_item_id: created[position] as string,
				quantity: index + 1,
				sku: `SKU-${index}`,
			})),
		)

		const byKey = (await order_item.raw(
			sql`select order_item_id from order_item order by order_item_id`,
		)) as {
			order_item_id: string
		}[]

		expect(byKey.map((row) => row.order_item_id)).toEqual(created)
		expect(
			byKey.map((row) => idTimestamp(row.order_item_id).getTime()),
		).toEqual(offsets.map((offset) => BASE_TIME + offset))

		const page = await order_item.findPage({
			pagination: {
				limit: 50,
				mode: 'cursor',
			},
			sort: [
				{
					direction: 'asc',
					field: 'order_item_id',
				},
			],
		})

		expect(
			(page.data as Record<string, unknown>[]).map((row) => row.order_item_id),
		).toEqual(created)
	})

	it('would scramble the same keys under a case-folding collation', async () => {
		const [icu] = (await order_item.raw(
			sql`select collname from pg_collation where collname = 'en-US-x-icu'`,
		)) as {
			collname: string
		}[]

		// The image ships ICU; without it the contrast cannot be drawn here.
		expect(icu?.collname).toBe('en-US-x-icu')

		const upper = generateId('ori', {
			now: BASE_TIME + 11,
			randomBytes: sameRandom,
		})
		const lower = generateId('ori', {
			now: BASE_TIME + 36,
			randomBytes: sameRandom,
		})
		const [folded] = (await order_item.raw(sql`
			select
				${upper}::text < ${lower}::text collate "C" as in_c,
				${upper}::text < ${lower}::text collate "en-US-x-icu" as in_en_us
		`)) as {
			in_c: boolean
			in_en_us: boolean
		}[]

		expect(folded).toEqual({
			in_c: true,
			in_en_us: false,
		})
	})
})
