import { generateId, type PrefixedId } from '@turystack/fields/id'
import type { PaginatedResponse } from '@turystack/query-dsl'
import { describe, expectTypeOf, it } from 'vitest'

import {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
	defineDynamoDatabaseSchema,
	defineDynamoDatabaseTables,
} from '@/database.helpers.js'
import type {
	InferDatabaseConfig,
	InferDatabaseTables,
	InferDynamoDatabaseConfig,
	RepositoryFor,
	RepositoryName,
	RepositoryNameOf,
	RepositoryWithFor,
} from '@/database.types.js'
import type { InjectRepository } from '@/inject-repository.js'

import type { DynamoWriteInput } from '@/dynamodb/dynamodb.repository.types.js'
import type { InferRow } from '@/dynamodb/schema-builder.types.dynamodb.js'

const ORDER_ID = generateId('ord')
const ORDER_ITEM_ID = generateId('ori')
const AUDIT_LOG_ID = generateId('aud')
const PRODUCT_ID = generateId('prd')

// Every assertion on a call sits inside an arrow that never runs: the
// repositories below exist only as types, and the compiler is what is under
// test here.

const databaseSchema = defineDatabaseSchema((schema) => ({
	audit_log: schema.table({
		audit_log_id: schema.id('aud'),
		message: schema.text(),
		order_id: schema.idRef('ord').notNull(),
	}),
	order: schema.table({
		deleted_at: schema.timestamp(),
		order_id: schema.id('ord'),
		status: schema.text().notNull(),
	}),
	order_item: schema.table({
		order_id: schema.idRef('ord').notNull(),
		order_item_id: schema.id('ori'),
		sku: schema.text().notNull(),
	}),
	product: schema.table({
		active: schema.boolean().notNull(),
		created_at: schema.timestamp().notNull(),
		launched_on: schema.date(),
		name: schema.text().notNull(),
		product_id: schema.id('prd'),
		specs: schema.jsonb(),
		status: schema.text({
			enum: [
				'draft',
				'live',
			],
		}),
		tags: schema.text().array(),
		total_cents: schema.integer().notNull(),
		unit_price: schema.numeric(),
		views: schema.bigint({
			mode: 'bigint',
		}),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		auditLogRelations: relations(tables.audit_log, ({ one }) => ({
			order: one(tables.order, {
				fields: [
					tables.audit_log.order_id,
				],
				references: [
					tables.order.order_id,
				],
			}),
		})),
		itemRelations: relations(tables.order_item, ({ one }) => ({
			product: one(tables.product, {
				fields: [
					tables.order_item.sku,
				],
				references: [
					tables.product.name,
				],
			}),
		})),
		orderRelations: relations(tables.order, ({ many }) => ({
			items: many(tables.order_item),
		})),
	}),
)

class OrderEntity {
	readonly id: string
	readonly status: string

	constructor(row: {
		order_id: string
		status: string
	}) {
		this.id = row.order_id
		this.status = row.status
	}
}

class OrderItemEntity {
	readonly sku: string

	constructor(row: {
		sku: string
	}) {
		this.sku = row.sku
	}
}

const orderTables = defineDatabaseTables(databaseSchema, {
	order: {
		entity: OrderEntity,
		softDelete: 'deleted_at',
	},
	order_item: {
		entity: OrderItemEntity,
	},
})

type Registry = InferDatabaseConfig<
	ReturnType<typeof databaseSchema>,
	ReturnType<typeof databaseRelations>
>
type Tables = InferDatabaseTables<typeof orderTables>

type Order = RepositoryFor<Registry, Tables, 'order'>
type OrderItem = RepositoryFor<Registry, Tables, 'order_item'>
type AuditLog = RepositoryFor<Registry, Tables, 'audit_log'>

declare const order: Order
declare const orderItem: OrderItem
declare const auditLog: AuditLog
declare const product: RepositoryFor<Registry, Tables, 'product'>

class AuditLogWithMemberEntity {
	readonly message: string | null

	constructor(row: {
		message: string | null
	}) {
		this.message = row.message
	}

	order(): string {
		return 'shadowed by the relation'
	}
}

const tablesWithMember = defineDatabaseTables(databaseSchema, {
	audit_log: {
		entity: AuditLogWithMemberEntity,
	},
	order: {
		entity: OrderEntity,
		softDelete: 'deleted_at',
	},
})

declare const auditLogWithMember: RepositoryFor<
	Registry,
	InferDatabaseTables<typeof tablesWithMember>,
	'audit_log'
>

const page = {
	limit: 10,
	mode: 'page',
	page: 1,
} as const

const dynamoSchema = defineDynamoDatabaseSchema((t) => ({
	event: t.table({
		attributes: {
			actor_id: t.string(),
			event_id: t.string(),
			occurred_at: t.string(),
		},
		key: {
			partition: 'event_id',
			sort: 'occurred_at',
		},
	}),
}))

class EventEntity {
	constructor(
		readonly row: {
			event_id: string
		},
	) {}
}

const dynamoTables = defineDynamoDatabaseTables(dynamoSchema, {
	event: {
		entity: EventEntity,
	},
})

type Event = RepositoryFor<
	InferDynamoDatabaseConfig<ReturnType<typeof dynamoSchema>>,
	InferDatabaseTables<typeof dynamoTables>,
	'event'
>

declare const event: Event

const key = {
	event_id: 'e1',
	occurred_at: '2026-01-01',
}

describe('a soft-delete table', () => {
	it('has no physical delete in its type', () => {
		expectTypeOf<Order>().not.toHaveProperty('deleteById')
		expectTypeOf<Order>().not.toHaveProperty('deleteMany')
		expectTypeOf<Order>().not.toHaveProperty('deleteManyByIds')

		// @ts-expect-error — removal on a soft-delete table is softDelete* or purge*
		expectTypeOf(() => order.deleteById(ORDER_ID))
	})

	it('removes for good only through purge, which counts', () => {
		expectTypeOf(() =>
			order.purgeById(ORDER_ID),
		).returns.resolves.toEqualTypeOf<number>()
		expectTypeOf(() =>
			order.purgeMany({
				where: (fields, { eq }) => eq(fields.status, 'void'),
			}),
		).returns.resolves.toEqualTypeOf<number>()
	})

	it('soft deletes and restores into the entity', () => {
		expectTypeOf(() =>
			order.softDeleteById(ORDER_ID),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() =>
			order.restoreById(ORDER_ID),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
	})

	it('lets a read opt out of the filter', () => {
		expectTypeOf(() =>
			order.findMany({
				withDeleted: true,
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity[]>()
	})
})

describe('a plain table', () => {
	it('has no soft delete and no purge in its type', () => {
		expectTypeOf<OrderItem>().not.toHaveProperty('purgeById')
		expectTypeOf<OrderItem>().not.toHaveProperty('purgeMany')
		expectTypeOf<OrderItem>().not.toHaveProperty('softDeleteById')
		expectTypeOf<OrderItem>().not.toHaveProperty('softDeleteMany')
		expectTypeOf<OrderItem>().not.toHaveProperty('restoreById')

		// @ts-expect-error — there is nothing to purge past on a plain table
		expectTypeOf(() => orderItem.purgeById(ORDER_ITEM_ID))
	})

	it('deletes physically', () => {
		expectTypeOf(() =>
			orderItem.deleteById(ORDER_ITEM_ID),
		).returns.resolves.toEqualTypeOf<OrderItemEntity>()
		expectTypeOf(() =>
			orderItem.deleteManyByIds([
				ORDER_ITEM_ID,
			]),
		).returns.resolves.toEqualTypeOf<number>()
	})

	it('has no withDeleted to opt out of', () => {
		expectTypeOf(() =>
			orderItem.findMany({
				// @ts-expect-error — no soft delete, so nothing to include
				withDeleted: true,
			}),
		)
	})
})

describe('entity hydration', () => {
	it('returns the entity from every whole-row read', () => {
		expectTypeOf(() => order.findById(ORDER_ID)).returns.resolves.toEqualTypeOf<
			OrderEntity | undefined
		>()
		expectTypeOf(() =>
			order.findByIdOrThrow(ORDER_ID, new Error('gone')),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() => order.findFirst()).returns.resolves.toEqualTypeOf<
			OrderEntity | undefined
		>()
		expectTypeOf(() =>
			order.findFirstOrThrow({}, () => new Error('gone')),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() => order.findMany()).returns.resolves.toEqualTypeOf<
			OrderEntity[]
		>()
		expectTypeOf(() =>
			order.findManyByIds([
				ORDER_ID,
			]),
		).returns.resolves.toEqualTypeOf<OrderEntity[]>()
	})

	it('takes a row lock on every read by key', () => {
		expectTypeOf(() =>
			order.findByIdOrThrow(ORDER_ID, new Error('gone'), {
				lock: 'update',
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() =>
			order.findById(ORDER_ID, {
				lock: 'update',
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity | undefined>()
		expectTypeOf(() =>
			order.findByIdOrThrow(ORDER_ID, new Error('gone'), {
				// @ts-expect-error — the one strength the repository takes
				lock: 'share',
			}),
		)
	})

	it('hydrates the entity carrying the relations it asked for', () => {
		expectTypeOf(() =>
			order.findById(ORDER_ID, {
				with: {
					items: true,
				},
			}),
		).returns.resolves.toEqualTypeOf<
			| (OrderEntity & {
					items: OrderItemEntity[]
			  })
			| undefined
		>()
	})

	it('keeps the bare entity when no relation is asked for', () => {
		expectTypeOf(() => order.findById(ORDER_ID)).returns.resolves.toEqualTypeOf<
			OrderEntity | undefined
		>()
	})

	it('refuses a relation named like a member of the entity', () => {
		expectTypeOf(() =>
			auditLogWithMember.findFirst({
				with: {
					order: true,
				},
			}),
		)
			.returns.resolves.exclude<undefined>()
			.toHaveProperty('__relationCollidesWithEntityMember')
			.toEqualTypeOf<'order'>()
	})

	it('returns the entity from writes', () => {
		expectTypeOf(() =>
			order.insert({
				status: 'new',
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() =>
			order.insertMany(
				[
					{
						status: 'new',
					},
				],
				{
					chunkSize: 500,
				},
			),
		).returns.resolves.toEqualTypeOf<OrderEntity[]>()
		expectTypeOf(() =>
			order.updateById(ORDER_ID, {
				status: 'paid',
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity>()
		expectTypeOf(() =>
			order.updateMany({
				data: {
					status: 'paid',
				},
				where: (fields, { eq }) => eq(fields.status, 'new'),
			}),
		).returns.resolves.toEqualTypeOf<OrderEntity[]>()
	})

	it('keeps the partial row when returning or columns pick a subset', () => {
		expectTypeOf(() =>
			order.insert(
				{
					status: 'new',
				},
				{
					returning: {
						order_id: true,
					},
				},
			),
		).returns.resolves.toEqualTypeOf<{
			order_id: PrefixedId<'ord'>
		}>()
		expectTypeOf(() =>
			order.findById(ORDER_ID, {
				columns: {
					status: true,
				},
			}),
		).returns.resolves.toEqualTypeOf<
			| {
					status: string
			  }
			| undefined
		>()
	})

	it('hydrates what the open builders returned', () => {
		expectTypeOf(() =>
			order.toEntity({} as never),
		).returns.toEqualTypeOf<OrderEntity>()
	})
})

describe('a table without an entity', () => {
	type AuditLogRow = {
		audit_log_id: PrefixedId<'aud'>
		is_test: boolean
		message: string | null
		order_id: PrefixedId<'ord'>
	}

	it('returns the row', () => {
		expectTypeOf(() =>
			auditLog.findById(AUDIT_LOG_ID),
		).returns.resolves.toEqualTypeOf<AuditLogRow | undefined>()
		expectTypeOf(() =>
			auditLog.insert({
				order_id: ORDER_ID,
			}),
		).returns.resolves.toEqualTypeOf<AuditLogRow>()
		expectTypeOf(() =>
			auditLog.toEntity({} as AuditLogRow),
		).returns.toEqualTypeOf<AuditLogRow>()
	})

	it('types the relations a read pulls in', () => {
		expectTypeOf(() =>
			auditLog.findFirst({
				with: {
					order: true,
				},
			}),
		)
			.returns.resolves.exclude<undefined>()
			.toHaveProperty('order')
	})

	it('builds an open query that resolves to rows', () => {
		expectTypeOf(() => auditLog.query()).returns.resolves.toEqualTypeOf<
			AuditLogRow[]
		>()
		expectTypeOf(() =>
			auditLog.query((columns) => ({
				message: columns.message,
			})),
		).returns.resolves.toEqualTypeOf<
			{
				message: string | null
			}[]
		>()
	})
})

describe('defineDatabaseTables', () => {
	it('refuses a table the schema does not declare', () => {
		defineDatabaseTables(databaseSchema, {
			// @ts-expect-error — no such table
			invoice: {},
		})
	})

	it('refuses a soft-delete column the table does not have', () => {
		defineDatabaseTables(databaseSchema, {
			order: {
				// @ts-expect-error — no such column on order
				softDelete: 'removed_at',
			},
		})
	})

	it('refuses an entity the row cannot build', () => {
		class NeedsTotal {
			constructor(
				readonly row: {
					total: number
				},
			) {}
		}

		defineDatabaseTables(databaseSchema, {
			order: {
				// @ts-expect-error — order has no total column to pass in
				entity: NeedsTotal,
			},
		})
	})
})

describe('@InjectRepository', () => {
	it('names the tables of the registry it is resolved against', () => {
		expectTypeOf<RepositoryNameOf<Registry>>().toEqualTypeOf<
			'audit_log' | 'order_item' | 'order' | 'product'
		>()
	})

	it('takes a table name from the global registry, not a free string', () => {
		expectTypeOf<
			Parameters<typeof InjectRepository>[0]
		>().toEqualTypeOf<RepositoryName>()
	})
})

describe('a DynamoDB table', () => {
	it('hydrates the entity from reads and writes', () => {
		expectTypeOf(() => event.findById(key)).returns.resolves.toEqualTypeOf<
			EventEntity | undefined
		>()
		expectTypeOf(() =>
			event.findManyByKeys([
				key,
			]),
		).returns.resolves.toEqualTypeOf<EventEntity[]>()
		expectTypeOf(() =>
			event.insert({
				...key,
				actor_id: 'a1',
			}),
		).returns.resolves.toEqualTypeOf<EventEntity>()
	})

	it('deletes by keys without claiming a count it cannot know', () => {
		expectTypeOf(() =>
			event.deleteManyByKeys([
				key,
			]),
		).returns.resolves.toEqualTypeOf<void>()
	})

	it('has no upsertMany: UpdateItem, which keeps created_by, has no batch form', () => {
		expectTypeOf<Event>().not.toHaveProperty('upsertMany')
	})

	it('refuses soft delete at registration', () => {
		defineDynamoDatabaseTables(dynamoSchema, {
			event: {
				// @ts-expect-error — DynamoDB tables do not soft delete
				softDelete: 'occurred_at',
			},
		})
	})
})

describe('findPage on PostgreSQL', () => {
	it('takes, per column, the query-dsl value that fits the column type', () => {
		expectTypeOf(() =>
			product.findPage({
				filter: {
					active: true,
					created_at: {
						greaterThanOrEqual: {
							kind: 'relative',
							shift: {
								amount: -30,
								unit: 'd',
							},
						},
						operator: 'range',
					},
					launched_on: {
						operator: 'empty',
					},
					name: {
						operator: 'not_in',
						values: [
							'x',
						],
					},
					product_id: {
						operator: 'in',
						values: [
							PRODUCT_ID,
						],
					},
					status: {
						operator: 'in',
						values: [
							'live',
						],
					},
					tags: {
						operator: 'all',
						values: [
							'sale',
						],
					},
					total_cents: {
						greaterThanOrEqual: 1000,
						lessThan: 5000,
						operator: 'range',
					},
				},
				pagination: page,
			}),
		)
	})

	it('refuses a filter value that does not fit its column', () => {
		expectTypeOf(() =>
			product.findPage({
				filter: {
					name: {
						// @ts-expect-error — tags need an array column
						operator: 'any',
						values: [
							'x',
						],
					},
				},
				pagination: page,
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				filter: {
					name: {
						greaterThanOrEqual: 1,
						// @ts-expect-error — a number range on a text column
						operator: 'range',
					},
				},
				pagination: page,
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				filter: {
					status: {
						operator: 'in',
						values: [
							// @ts-expect-error — a value outside the column enum
							'archived',
						],
					},
				},
				pagination: page,
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				filter: {
					launched_on: {
						// @ts-expect-error — a date range on a day-only date column
						operator: 'equal',
						value: {
							date: '2026-01-01',
							kind: 'date',
						},
					},
				},
				pagination: page,
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				filter: {
					// @ts-expect-error — no such column
					price: {
						operator: 'empty',
					},
				},
				pagination: page,
			}),
		)
	})

	it('sorts and searches only by columns, and searches only text', () => {
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				search: {
					fields: [
						'name',
						'status',
					],
					mode: 'contains',
					term: 'x',
				},
				sort: [
					{
						direction: 'desc',
						field: 'created_at',
					},
				],
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				search: {
					fields: [
						// @ts-expect-error — not a text column
						'total_cents',
					],
					mode: 'contains',
					term: 'x',
				},
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				sort: [
					{
						direction: 'asc',
						// @ts-expect-error — no such column
						field: 'price',
					},
				],
			}),
		)
	})

	it('sorts by a column of a to-one relation, under the name relatedSort gives it', () => {
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				relatedSort: {
					order_status: ({ order }) => order.status,
					removed: (related) => related.order.deleted_at,
				},
				sort: [
					{
						direction: 'desc',
						field: 'order_status',
					},
					{
						direction: 'asc',
						field: 'message',
					},
				],
			}),
		).returns.resolves.toEqualTypeOf<
			PaginatedResponse<Registry['schema']['audit_log']['$inferSelect']>
		>()
	})

	it('refuses a name relatedSort does not declare, and what is no column of a to-one relation', () => {
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				relatedSort: {
					order_status: ({ order }) => order.status,
				},
				sort: [
					{
						direction: 'desc',
						// @ts-expect-error — neither a column nor a declared name
						field: 'order_state',
					},
				],
			}),
		)
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				relatedSort: {
					// @ts-expect-error — order has no such column
					total: ({ order }) => order.total,
				},
			}),
		)
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				relatedSort: {
					// @ts-expect-error — a string names nothing
					order_status: () => 'order.status',
				},
			}),
		)
		expectTypeOf(() =>
			order.findPage({
				pagination: page,
				relatedSort: {
					// @ts-expect-error — items is to-many: a row has no single sku
					sku: ({ items }) => items.sku,
				},
			}),
		)
		expectTypeOf(() =>
			orderItem.findPage({
				pagination: page,
				relatedSort: {
					// @ts-expect-error — specs is JSON, which has no order
					specs: ({ product }) => product.specs,
				},
			}),
		)
	})

	it('returns the query-dsl envelope of entities', () => {
		expectTypeOf(() =>
			order.findPage({
				pagination: {
					limit: 10,
					mode: 'cursor',
				},
				where: {
					status: 'paid',
				},
				withDeleted: true,
			}),
		).returns.resolves.toEqualTypeOf<PaginatedResponse<OrderEntity>>()
	})

	it('has no withDeleted on a plain table', () => {
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				// @ts-expect-error — nothing soft deletes here
				withDeleted: true,
			}),
		)
	})
})

describe('countBy on PostgreSQL', () => {
	it('keys the result by the enum column values', () => {
		expectTypeOf(() =>
			product.countBy({
				by: 'status',
				filter: {
					active: true,
				},
				search: {
					fields: [
						'name',
					],
					mode: 'contains',
					term: 'x',
				},
				timeZone: 'America/Sao_Paulo',
				where: {
					name: 'x',
				},
			}),
		).returns.resolves.toEqualTypeOf<{
			by: Record<'draft' | 'live', number>
			total: number
		}>()
	})

	it('keys a boolean column by true and false', () => {
		expectTypeOf(() =>
			product.countBy({
				by: 'active',
			}),
		).returns.resolves.toEqualTypeOf<{
			by: Record<'true' | 'false', number>
			total: number
		}>()
	})

	it('refuses a column with no closed set, and the page options', () => {
		expectTypeOf(() =>
			product.countBy({
				// @ts-expect-error — free text has no set of values to key
				by: 'name',
			}),
		)
		expectTypeOf(() =>
			product.countBy({
				// @ts-expect-error — a number is not a slice
				by: 'total_cents',
			}),
		)
		expectTypeOf(() =>
			product.countBy({
				by: 'status',
				// @ts-expect-error — a count has no page
				pagination: page,
			}),
		)
	})
})

describe('aggregate on PostgreSQL', () => {
	it('types each row by what the call reads', () => {
		expectTypeOf(() =>
			product.aggregate({
				avg: [
					'views',
				],
				by: [
					'name',
					'status',
				],
				count: true,
				max: [
					'created_at',
					'launched_on',
				],
				min: [
					'total_cents',
				],
				sum: [
					'total_cents',
					'unit_price',
					'views',
				],
			}),
		).returns.resolves.toEqualTypeOf<
			{
				avg: {
					views: number | null
				}
				by: {
					name: string
					status: 'draft' | 'live' | null
				}
				count: number
				max: {
					created_at: Date
					launched_on: string | null
				}
				min: {
					total_cents: number
				}
				sum: {
					total_cents: number
					unit_price: string
					views: bigint
				}
			}[]
		>()
	})

	it('answers exactly one row without by, its extremes null over no row', () => {
		expectTypeOf(() =>
			product.aggregate({
				avg: [
					'total_cents',
				],
				max: [
					'created_at',
				],
			}),
		).returns.resolves.toEqualTypeOf<
			[
				{
					avg: {
						total_cents: number | null
					}
					max: {
						created_at: Date | null
					}
				},
			]
		>()
	})

	it('names periods and conditional counts, and sorts by what it reads', () => {
		expectTypeOf(() =>
			product.aggregate({
				by: {
					day: {
						column: 'created_at',
						unit: 'day',
					},
					state: 'status',
				},
				count: {
					active: (fields, { eq }) => eq(fields.active, true),
					all: true,
					live: {
						status: 'live',
					},
				},
				limit: 10,
				sort: [
					{
						direction: 'desc',
						field: 'count.active',
					},
					{
						direction: 'asc',
						field: 'by.day',
					},
				],
				timeZone: 'America/Sao_Paulo',
				where: {
					name: 'x',
				},
			}),
		).returns.resolves.toEqualTypeOf<
			{
				by: {
					day: string
					state: 'draft' | 'live' | null
				}
				count: {
					active: number
					all: number
					live: number
				}
			}[]
		>()
	})

	it('refuses what no database could answer', () => {
		expectTypeOf(() =>
			product.aggregate({
				sum: [
					// @ts-expect-error — text does not add up
					'name',
				],
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				avg: [
					// @ts-expect-error — a date has no average
					'created_at',
				],
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				max: [
					// @ts-expect-error — a boolean has no maximum
					'active',
				],
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				sum: [
					// @ts-expect-error — not a column
					'missing',
				],
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				by: [
					// @ts-expect-error — not a column
					'missing',
				],
				count: true,
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				by: [
					// @ts-expect-error — JSON is not one value
					'specs',
				],
				count: true,
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				// @ts-expect-error — a text has no day
				by: {
					day: {
						column: 'name',
						unit: 'day',
					},
				},
				count: true,
				timeZone: 'UTC',
			}),
		)
		expectTypeOf(() =>
			// @ts-expect-error — a day needs its time zone
			product.aggregate({
				by: {
					day: {
						column: 'created_at',
						unit: 'day',
					},
				},
				count: true,
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				by: [
					'status',
				],
				count: true,
				sort: [
					{
						direction: 'desc',
						// @ts-expect-error — the call reads no such sum
						field: 'sum.total_cents',
					},
				],
			}),
		)
		expectTypeOf(() =>
			product.aggregate({
				count: true,
				// @ts-expect-error — the table has no soft delete
				withDeleted: true,
			}),
		)
	})
})

describe('relations on a read', () => {
	it('types a related soft-delete row on a NOT NULL key as its entity, never null: a removed one is still read', () => {
		expectTypeOf(() =>
			auditLog.findFirst({
				with: {
					order: true,
				},
			}),
		)
			.returns.resolves.exclude<undefined>()
			.toHaveProperty('order')
			.toEqualTypeOf<OrderEntity>()
	})

	it('types related rows of a table with an entity as that entity, carrying their own relations', () => {
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				with: {
					order: {
						with: {
							items: true,
						},
					},
				},
			}),
		)
			.returns.resolves.toHaveProperty('data')
			.items.toHaveProperty('order')
			.toEqualTypeOf<
				OrderEntity & {
					items: OrderItemEntity[]
				}
			>()
	})

	it('types a related entity bare when it asks for no relation', () => {
		expectTypeOf(() =>
			auditLog.findPage({
				pagination: page,
				with: {
					order: true,
				},
			}),
		)
			.returns.resolves.toHaveProperty('data')
			.items.toHaveProperty('order')
			.toEqualTypeOf<OrderEntity>()
	})

	it('keeps a related partial row when its columns pick a subset', () => {
		expectTypeOf(() =>
			auditLog.findFirst({
				with: {
					order: {
						columns: {
							status: true,
						},
					},
				},
			}),
		)
			.returns.resolves.exclude<undefined>()
			.toHaveProperty('order')
			.toEqualTypeOf<{
				status: string
			}>()
	})
})

describe('a columns selection only known as optional', () => {
	it('reads as the partial row or the entity', () => {
		const config: {
			columns?: {
				status: true
			}
		} = {}

		expectTypeOf(() => order.findFirst(config)).returns.resolves.toEqualTypeOf<
			| OrderEntity
			| {
					status: string
			  }
			| undefined
		>()
	})
})

describe('writes on a soft-delete table', () => {
	it('cannot set the soft-delete column by update', () => {
		expectTypeOf(() =>
			order.updateById(ORDER_ID, {
				// @ts-expect-error — softDeleteById and restoreById own this column
				deleted_at: new Date(),
			}),
		)
		expectTypeOf(() =>
			order.updateMany({
				data: {
					// @ts-expect-error — same rule by predicate
					deleted_at: null,
				},
				where: (fields, { eq }) => eq(fields.status, 'void'),
			}),
		)
	})
})

describe('upsert', () => {
	it('takes data, target and an optional set', () => {
		expectTypeOf(() =>
			orderItem.upsert({
				data: {
					order_id: ORDER_ID,
					sku: 'A',
				},
				target: [
					'order_item_id',
				],
			}),
		).returns.resolves.toEqualTypeOf<OrderItemEntity>()
		expectTypeOf(() =>
			orderItem.upsert({
				// @ts-expect-error — the option is data, not create
				create: {
					order_id: ORDER_ID,
					sku: 'A',
				},
				target: [
					'order_item_id',
				],
			}),
		)
	})
})

describe('findPage on DynamoDB', () => {
	const key = {
		event_id: 'e1',
	}

	it('pages by cursor and filters the sort key', () => {
		expectTypeOf(() =>
			event.findPage({
				filter: {
					occurred_at: {
						greaterThanOrEqual: {
							kind: 'relative',
						},
						operator: 'range',
					},
				},
				pagination: {
					limit: 10,
					mode: 'cursor',
				},
				partition: key.event_id,
			}),
		).returns.resolves.toEqualTypeOf<PaginatedResponse<EventEntity>>()
	})

	it('refuses page mode at compile time', () => {
		expectTypeOf(() =>
			event.findPage({
				// @ts-expect-error — no page mode: total_items would walk the partition
				pagination: page,
				partition: key.event_id,
			}),
		)
	})

	it('refuses a filter on anything but the sort key', () => {
		expectTypeOf(() =>
			event.findPage({
				filter: {
					// @ts-expect-error — not the sort key of the path read
					actor_id: {
						operator: 'equal',
						value: {
							kind: 'relative',
						},
					},
				},
				pagination: {
					limit: 10,
					mode: 'cursor',
				},
				partition: key.event_id,
			}),
		)
	})
})

describe('review fixes', () => {
	it('takes a Range on numeric and bigint columns', () => {
		expectTypeOf(() =>
			product.findPage({
				filter: {
					unit_price: {
						greaterThanOrEqual: 10,
						operator: 'range',
					},
					views: {
						operator: 'equal',
						value: 3,
					},
				},
				pagination: page,
			}),
		)
	})

	it('sorts only by columns that have an order', () => {
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				sort: [
					{
						direction: 'asc',
						// @ts-expect-error — an array has no order a cursor can resume from
						field: 'tags',
					},
				],
			}),
		)
		expectTypeOf(() =>
			product.findPage({
				pagination: page,
				sort: [
					{
						direction: 'asc',
						// @ts-expect-error — nor has JSON
						field: 'specs',
					},
				],
			}),
		)
	})

	it('types a related row whose columns are only known as optional as either', () => {
		const columns = undefined as
			| {
					status: true
			  }
			| undefined

		expectTypeOf(() =>
			auditLog.findFirst({
				with: {
					order: {
						columns,
					},
				},
			}),
		)
			.returns.resolves.exclude<undefined>()
			.toHaveProperty('order')
			.toEqualTypeOf<
				| OrderEntity
				| {
						status: string
				  }
			>()
	})

	it('keeps the soft-delete column out of upsert data, and needs a target', () => {
		expectTypeOf(() =>
			order.upsert({
				data: {
					// @ts-expect-error — through the default set it would soft delete
					deleted_at: new Date(),
					status: 'x',
				},
				target: [
					'order_id',
				],
			}),
		)
		expectTypeOf(() =>
			orderItem.upsert({
				data: {
					order_id: ORDER_ID,
					sku: 'A',
				},
				// @ts-expect-error — ON CONFLICT () is not SQL
				target: [],
			}),
		)
	})

	it('types upsertMany like upsert, over a list, with neither `with` nor the soft-delete column', () => {
		expectTypeOf(() =>
			orderItem.upsertMany({
				data: [
					{
						order_id: ORDER_ID,
						sku: 'A',
					},
				],
				target: [
					'order_item_id',
				],
			}),
		).returns.resolves.toEqualTypeOf<OrderItemEntity[]>()
		expectTypeOf(() =>
			order.upsertMany({
				data: [
					{
						// @ts-expect-error — through the default set it would soft delete
						deleted_at: new Date(),
						status: 'x',
					},
				],
				target: [
					'order_id',
				],
			}),
		)
		expectTypeOf(() =>
			orderItem.upsertMany({
				data: [],
				// @ts-expect-error — ON CONFLICT () is not SQL
				target: [],
			}),
		)
		expectTypeOf(() =>
			orderItem.upsertMany({
				data: [],
				target: [
					'order_item_id',
				],
				// @ts-expect-error — a many-row write refetches nothing
				with: {},
			}),
		)
	})
})

describe('RepositoryWithFor', () => {
	type OrderWith = RepositoryWithFor<Registry, 'order'>
	type AuditLogWith = RepositoryWithFor<Registry, 'audit_log'>

	it('takes the relations the table declares, with their columns', () => {
		const items = {
			items: {
				columns: {
					sku: true,
				},
			},
		} as const satisfies OrderWith
		const order = {
			order: true,
		} as const satisfies AuditLogWith

		expectTypeOf(items).toExtend<OrderWith>()
		expectTypeOf(order).toExtend<AuditLogWith>()
	})

	it('refuses a relation the table does not declare', () => {
		expectTypeOf({
			lines: true,
		}).not.toExtend<OrderWith>()
	})

	it('refuses a column the related table does not have', () => {
		const unknownColumn = {
			items: {
				columns: {
					// @ts-expect-error — order_item has no `price` column
					price: true,
				},
			},
		} as const satisfies OrderWith

		expectTypeOf(unknownColumn).toBeObject()
	})

	it('takes a relation filtered by a callback, and the read that spreads it takes it too', () => {
		const shipped = {
			items: {
				where: (fields, { isNotNull }) => isNotNull(fields.sku),
			},
		} as const satisfies RepositoryWithFor<Registry, 'order', Tables>

		const read = () =>
			order.findMany({
				with: shipped,
			})

		expectTypeOf<
			Awaited<ReturnType<typeof read>>[number]['items'][number]['sku']
		>().toEqualTypeOf<string>()
	})

	it('is never for a table outside the registry', () => {
		expectTypeOf<RepositoryWithFor<Registry, 'missing'>>().toBeNever()
	})
})

describe('prefixed ids', () => {
	const idSchema = defineDatabaseSchema((schema) => ({
		billing_invoice: schema.table({
			invoice_id: schema.id('inv'),
			note: schema.text(),
			organization_id: schema.idRef('org').notNull(),
			reviewer_id: schema.idRef('usr'),
		}),
		iam_organization: schema.table({
			organization_id: schema.id('org'),
		}),
		iam_user: schema.table({
			user_id: schema.id('usr'),
		}),
	}))
	const idTables = defineDatabaseTables(idSchema, {})

	type IdRegistry = InferDatabaseConfig<ReturnType<typeof idSchema>, undefined>
	type Invoice = RepositoryFor<
		IdRegistry,
		InferDatabaseTables<typeof idTables>,
		'billing_invoice'
	>
	type InvoiceRow = {
		invoice_id: PrefixedId<'inv'>
		is_test: boolean
		note: string | null
		organization_id: PrefixedId<'org'>
		reviewer_id: PrefixedId<'usr'> | null
	}

	const invoice = {} as Invoice
	const organizationId = generateId('org')
	const userId = generateId('usr')
	const invoiceId = generateId('inv')

	it('types the own id and each reference with its prefix', () => {
		expectTypeOf(() =>
			invoice.findById(invoiceId),
		).returns.resolves.toEqualTypeOf<InvoiceRow | undefined>()
	})

	it('leaves the own id out of an insert, and takes one of its prefix', () => {
		expectTypeOf(() =>
			invoice.insert({
				organization_id: organizationId,
			}),
		).returns.resolves.toEqualTypeOf<InvoiceRow>()
		expectTypeOf(() =>
			invoice.insert({
				invoice_id: invoiceId,
				organization_id: organizationId,
			}),
		).returns.resolves.toEqualTypeOf<InvoiceRow>()
	})

	it('refuses, at compile time, an id of another table in a reference or a key', () => {
		expectTypeOf(() =>
			invoice.insert({
				// @ts-expect-error — a usr_ id is not an org_ id
				organization_id: userId,
			}),
		)
		expectTypeOf(() =>
			invoice.insert({
				organization_id: organizationId,
				// @ts-expect-error — the reviewer holds a usr_ id, not an org_ one
				reviewer_id: organizationId,
			}),
		)
		expectTypeOf(() =>
			invoice.insert({
				// @ts-expect-error — the key of billing_invoice is an inv_ id
				invoice_id: userId,
				organization_id: organizationId,
			}),
		)
		// @ts-expect-error — findById takes an inv_ id
		expectTypeOf(() => invoice.findById(organizationId))
		// @ts-expect-error — a bare string is not an id of any table
		expectTypeOf(() => invoice.findById('42'))
	})

	it('types a Dynamo own id as optional on a write, and required on the row', () => {
		const dynamoIds = defineDynamoDatabaseSchema((t) => ({
			ledger_entry: t.table({
				attributes: {
					entry_id: t.id('led'),
					organization_id: t.idRef('org'),
					reviewer_id: t.idRef('usr').optional(),
				},
				key: {
					partition: 'organization_id',
					sort: 'entry_id',
				},
			}),
		}))

		type Ledger = ReturnType<typeof dynamoIds>['ledger_entry']['__definition']
		type Write = DynamoWriteInput<Ledger>
		type LedgerRow = InferRow<Ledger['attributes']>

		expectTypeOf<Write['entry_id']>().toEqualTypeOf<
			PrefixedId<'led'> | undefined
		>()
		expectTypeOf<Write['organization_id']>().toEqualTypeOf<PrefixedId<'org'>>()
		expectTypeOf<Write>().not.toHaveProperty('is_test')
		expectTypeOf<{
			organization_id: PrefixedId<'org'>
		}>().toExtend<Write>()
		expectTypeOf<{
			entry_id: PrefixedId<'usr'>
			organization_id: PrefixedId<'org'>
		}>().not.toExtend<Write>()
		expectTypeOf<LedgerRow['entry_id']>().toEqualTypeOf<PrefixedId<'led'>>()
		expectTypeOf({
			organization_id: userId,
		}).not.toExtend<Write>()
	})
})

describe('a required relation', () => {
	const invoiceSchema = defineDatabaseSchema((schema) => ({
		buyer: schema.table({
			buyer_id: schema.id('buy'),
			name: schema.text().notNull(),
		}),
		invoice: schema.table({
			buyer_id: schema.idRef('buy'),
			invoice_id: schema.id('inv'),
		}),
		invoice_line: schema.table({
			amount: schema.integer().notNull(),
			invoice_id: schema.idRef('inv').notNull(),
			invoice_line_id: schema.id('inl'),
		}),
	}))
	const invoiceRelations = defineDatabaseRelations(
		invoiceSchema,
		(tables, { relations }) => ({
			invoiceRelations: relations(tables.invoice, ({ many, one }) => ({
				buyer: one(tables.buyer, {
					fields: [
						tables.invoice.buyer_id,
					],
					references: [
						tables.buyer.buyer_id,
					],
				}),
				lines: many(tables.invoice_line),
			})),
			lineRelations: relations(tables.invoice_line, ({ one }) => ({
				invoice: one(tables.invoice, {
					fields: [
						tables.invoice_line.invoice_id,
					],
					references: [
						tables.invoice.invoice_id,
					],
				}),
			})),
		}),
	)
	type InvoiceRegistry = InferDatabaseConfig<
		ReturnType<typeof invoiceSchema>,
		ReturnType<typeof invoiceRelations>
	>
	const invoice = undefined as unknown as RepositoryFor<
		InvoiceRegistry,
		{},
		'invoice'
	>
	const line = undefined as unknown as RepositoryFor<
		InvoiceRegistry,
		{},
		'invoice_line'
	>
	type Buyer = {
		buyer_id: PrefixedId<'buy'>
		is_test: boolean
		name: string
	}

	it('reads as never null, with or without a column selection', () => {
		const read = () =>
			invoice.findMany({
				with: {
					buyer: {
						required: true,
					},
				},
			})
		const picked = () =>
			invoice.findFirst({
				with: {
					buyer: {
						columns: {
							name: true,
						},
						required: true,
					},
				},
			})
		const optional = () =>
			invoice.findMany({
				with: {
					buyer: true,
				},
			})

		expectTypeOf<
			Awaited<ReturnType<typeof read>>[number]['buyer']
		>().toEqualTypeOf<Buyer>()
		expectTypeOf<
			NonNullable<Awaited<ReturnType<typeof picked>>>['buyer']
		>().toEqualTypeOf<{
			name: string
		}>()
		expectTypeOf<
			Awaited<ReturnType<typeof optional>>[number]['buyer']
		>().toEqualTypeOf<Buyer | null>()
	})

	it('is asked for at any depth, beside a typed where', () => {
		const read = () =>
			line.findMany({
				with: {
					invoice: {
						with: {
							buyer: {
								required: true,
							},
							lines: {
								where: (fields, { gt }) => gt(fields.amount, 0),
							},
						},
					},
				},
			})

		expectTypeOf<
			Awaited<ReturnType<typeof read>>[number]['invoice']['buyer']
		>().toEqualTypeOf<Buyer>()
	})

	it('is offered on a one relation only', () => {
		type InvoiceWith = RepositoryWithFor<InvoiceRegistry, 'invoice'>
		const relations = {
			buyer: {
				required: true,
			},
			lines: {
				// @ts-expect-error — a list is never null: empty is an answer
				required: true,
			},
		} as const satisfies InvoiceWith

		expectTypeOf(relations).toBeObject()
	})
})
