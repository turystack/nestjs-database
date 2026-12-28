import { describe, expect, it } from 'vitest'

import { deletionOrder } from '@/drizzle/deletion-order.drizzle.js'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'

const schema = createSchemaBuilder()

/** `order` ← `order_item` → `product`, and `order_item` ← `refund`. */
function shopTables() {
	return materializeSchema({
		order: schema.table({
			order_id: schema.id('ord'),
		}),
		order_item: schema.table(
			{
				order_id: schema.idRef('ord').notNull(),
				order_item_id: schema.id('ori'),
				product_id: schema.idRef('prd').notNull(),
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
				schema.foreignKey({
					columns: [
						table.product_id,
					],
					foreignColumns: [
						all.product.product_id,
					],
				}),
			],
		),
		product: schema.table({
			product_id: schema.id('prd'),
		}),
		refund: schema.table(
			{
				order_item_id: schema.idRef('ori').notNull(),
				refund_id: schema.id('rfd'),
			},
			(table, all) => [
				schema.foreignKey({
					columns: [
						table.order_item_id,
					],
					foreignColumns: [
						all.order_item.order_item_id,
					],
				}),
			],
		),
	})
}

describe('deletionOrder', () => {
	it('puts every table before the tables it points at', () => {
		const order = deletionOrder(shopTables())

		expect(order).toEqual([
			'refund',
			'order_item',
			'order',
			'product',
		])
	})

	it('orders only the subset it was given', () => {
		const { order, order_item } = shopTables()

		expect(
			deletionOrder({
				order,
				order_item,
			}),
		).toEqual([
			'order_item',
			'order',
		])
	})

	it('ignores a table pointing at itself', () => {
		const tables = materializeSchema({
			category: schema.table(
				{
					category_id: schema.id('cat'),
					parent_id: schema.idRef('cat'),
				},
				(table) => [
					schema.foreignKey({
						columns: [
							table.parent_id,
						],
						foreignColumns: [
							table.category_id,
						],
					}),
				],
			),
		})

		expect(deletionOrder(tables)).toEqual([
			'category',
		])
	})

	it('names the tables of a cycle instead of guessing an order', () => {
		const tables = materializeSchema({
			a: schema.table(
				{
					a_id: schema.id('aa'),
					b_id: schema.idRef('bb'),
				},
				(table, all) => [
					schema.foreignKey({
						columns: [
							table.b_id,
						],
						foreignColumns: [
							all.b.b_id,
						],
					}),
				],
			),
			b: schema.table(
				{
					a_id: schema.idRef('aa'),
					b_id: schema.id('bb'),
				},
				(table, all) => [
					schema.foreignKey({
						columns: [
							table.a_id,
						],
						foreignColumns: [
							all.a.a_id,
						],
					}),
				],
			),
		})

		expect(() => deletionOrder(tables)).toThrow('foreign-key cycle')
		expect(() => deletionOrder(tables)).toThrow(': a, b')
	})
})
