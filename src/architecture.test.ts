import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
	clearDatabaseArchitecture,
	describeArchitecture,
	describeDatabaseArchitecture,
} from '@/architecture.js'
import {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
} from '@/database.helpers.js'

class OrderEntity {
	constructor(readonly row: unknown) {}
}

const databaseSchema = defineDatabaseSchema((schema) => ({
	order: schema.table({
		deleted_at: schema.timestamp({
			withTimezone: true,
		}),
		id: schema.id('ord'),
		note: schema.text(),
		total: schema.integer().notNull(),
	}),
	order_item: schema.table({
		id: schema.id('oit'),
		order_id: schema.idRef('ord').notNull(),
	}),
}))

describe('database architecture', () => {
	beforeEach(() => {
		clearDatabaseArchitecture()
	})

	afterEach(() => {
		clearDatabaseArchitecture()
	})

	it('has nothing to say before a declaration', () => {
		expect(describeArchitecture()).toEqual([])
	})

	it('summarizes the tables a declaration registers, with their columns, key and relations', () => {
		const tables = {
			order: {
				entity: OrderEntity,
				softDelete: 'deleted_at',
			},
		} as const
		expect(defineDatabaseTables(databaseSchema, tables)).toBe(tables)
		defineDatabaseRelations(databaseSchema, (schema, { relations }) => ({
			orderItemRelations: relations(schema.order_item, ({ one }) => ({
				order: one(schema.order, {
					fields: [
						schema.order_item.order_id,
					],
					references: [
						schema.order.id,
					],
				}),
			})),
			orderRelations: relations(schema.order, ({ many }) => ({
				items: many(schema.order_item),
			})),
		}))

		const [section] = describeDatabaseArchitecture()

		expect(section.section).toBe('database')
		expect(section.source).toBe('@turystack/nestjs-database')
		expect(section.version).toBe(1)
		expect(section.items.map(({ id }) => id)).toEqual([
			'order',
			'order_item',
		])
		const [order, item] = section.items
		expect(order).toMatchObject({
			entity: 'OrderEntity',
			id: 'order',
			key: 'order',
			primaryKey: [
				'id',
			],
			registered: true,
			relations: [
				{
					kind: 'many',
					name: 'items',
					to: 'order_item',
				},
			],
			softDelete: 'deleted_at',
		})
		expect(order.columns).toEqual(
			expect.arrayContaining([
				{
					name: 'total',
					nullable: false,
					type: 'integer',
				},
				{
					name: 'note',
					nullable: true,
					type: 'text',
				},
			]),
		)
		expect(item).toMatchObject({
			registered: false,
			relations: [
				{
					kind: 'one',
					name: 'order',
					to: 'order',
				},
			],
		})
		expect(item).not.toHaveProperty('entity')
	})

	it('is plain JSON and lives on globalThis', () => {
		defineDatabaseTables(databaseSchema, {
			order_item: {},
		})

		const sections = describeArchitecture()

		expect(JSON.parse(JSON.stringify(sections))).toEqual(sections)
		const registry = (
			globalThis as Record<
				symbol,
				| {
						schemas: Map<unknown, unknown>
				  }
				| undefined
			>
		)[Symbol.for('@turystack/nestjs-database:architecture')]
		expect(registry?.schemas.has(databaseSchema)).toBe(true)
	})

	it('never throws while recording a declaration it cannot read', () => {
		expect(() =>
			defineDatabaseTables('not a resolver' as never, null as never),
		).not.toThrow()
		expect(() =>
			defineDatabaseTables(databaseSchema, null as never),
		).not.toThrow()
		expect(() =>
			defineDatabaseRelations(databaseSchema, null as never),
		).not.toThrow()

		const [section] = describeArchitecture()

		expect(section.items.map(({ registered }) => registered)).toEqual([
			false,
			false,
		])
	})

	it('leaves out the entity of a table registered without a class name', () => {
		defineDatabaseTables(databaseSchema, {
			order: {
				entity: (() => class {})(),
			},
			order_item: undefined as never,
		})

		const [section] = describeArchitecture()

		expect(section.items).toHaveLength(2)
		for (const item of section.items) {
			expect(item).toMatchObject({
				registered: true,
			})
			expect(item).not.toHaveProperty('entity')
			expect(item).not.toHaveProperty('softDelete')
		}
	})

	it('names every column of a composite key once', () => {
		defineDatabaseTables(
			defineDatabaseSchema((schema) => ({
				membership: schema.table(
					{
						order_id: schema.text().notNull(),
						user_id: schema.text().notNull(),
					},
					(table) => [
						schema.primaryKey({
							columns: [
								table.user_id,
								table.order_id,
							],
						}),
					],
				),
			})),
			{
				membership: {},
			},
		)

		expect(describeArchitecture()[0].items[0].primaryKey).toEqual([
			'user_id',
			'order_id',
		])
	})

	it('counts a relations declaration once, and skips what is not a relation', () => {
		const relationsResolver = defineDatabaseRelations(
			databaseSchema,
			(tables, { relations }) => ({
				note: sql`select 1` as never,
				orderRelations: relations(tables.order, ({ many }) => ({
					items: many(tables.order_item),
				})),
			}),
		)

		defineDatabaseRelations(databaseSchema, relationsResolver)
		defineDatabaseRelations(databaseSchema, () => undefined as never)

		expect(describeArchitecture()[0].items[0].relations).toEqual([
			{
				kind: 'many',
				name: 'items',
				to: 'order_item',
			},
		])
	})

	describe('when two schemas declare the same table', () => {
		const declareOther = (withRelations: boolean) => {
			const otherSchema = defineDatabaseSchema((schema) => ({
				order: schema.table({
					id: schema.id('ord'),
				}),
				refund: schema.table({
					id: schema.id('rfn'),
				}),
			}))

			defineDatabaseRelations(otherSchema, (tables, { relations }) =>
				withRelations
					? {
							orderRelations: relations(tables.order, ({ many }) => ({
								refunds: many(tables.refund),
							})),
						}
					: ({} as never),
			)
		}

		beforeEach(() => {
			defineDatabaseTables(databaseSchema, {
				order: {
					entity: OrderEntity,
				},
			})
			defineDatabaseRelations(databaseSchema, (tables, { relations }) => ({
				orderRelations: relations(tables.order, ({ many }) => ({
					items: many(tables.order_item),
				})),
			}))
		})

		it('keeps the registration and takes the relations of the one that only relates', () => {
			declareOther(true)

			expect(describeArchitecture()[0].items[0]).toMatchObject({
				entity: 'OrderEntity',
				id: 'order',
				registered: true,
				relations: [
					{
						name: 'refunds',
						to: 'refund',
					},
				],
			})
		})

		it('keeps the relations too when the other one has none', () => {
			declareOther(false)

			expect(describeArchitecture()[0].items[0]).toMatchObject({
				entity: 'OrderEntity',
				relations: [
					{
						name: 'items',
						to: 'order_item',
					},
				],
			})
		})
	})
})
