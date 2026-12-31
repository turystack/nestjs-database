import { relations } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { TableRepository } from '@/repository/table-repository.js'

const organization = pgTable('organization', {
	deleted_at: timestamp('deleted_at'),
	name: text('name').notNull(),
	organization_id: text('organization_id').primaryKey(),
	settings: jsonb('settings'),
})

const product = pgTable('product', {
	name: text('name').notNull(),
	organization_id: text('organization_id').notNull(),
	product_id: text('product_id').primaryKey(),
})

const stock = pgTable('stock', {
	counted_at: timestamp('counted_at'),
	product_id: text('product_id').notNull(),
	stock_id: text('stock_id').primaryKey(),
})

const schema = {
	organization,
	organizationRelations: relations(organization, ({ many }) => ({
		products: many(product),
	})),
	product,
	productRelations: relations(product, ({ one }) => ({
		organization: one(organization, {
			fields: [
				product.organization_id,
			],
			references: [
				organization.organization_id,
			],
		}),
		stock: one(stock),
	})),
	stock,
	stockRelations: relations(stock, ({ one }) => ({
		product: one(product, {
			fields: [
				stock.product_id,
			],
			references: [
				product.product_id,
			],
		}),
	})),
}

/** The statements a page of `table` sends, rendered by Drizzle itself. */
function pageOf(table: 'organization' | 'product') {
	const real = drizzle.mock({
		schema,
	})
	const statements: string[] = []
	const query = real.query[table] as {
		findMany: (config: never) => {
			toSQL: () => {
				sql: string
			}
		}
	}
	const findMany = vi.fn(async (config: unknown) => {
		statements.push(query.findMany(config as never).toSQL().sql)

		return []
	})
	const repository = new TableRepository(
		() => ({
			_: (
				real as unknown as {
					_: unknown
				}
			)._,
			query: {
				[table]: {
					findMany,
				},
			},
		}),
		table,
		schema[table],
		{},
		{
			organization: {
				softDelete: 'deleted_at',
			},
		} as never,
	)

	return {
		findMany,
		page: (options: object) =>
			repository.findPage({
				pagination: {
					limit: 2,
					mode: 'cursor',
				},
				...options,
			}),
		statements,
	}
}

const by = (field: string, direction: 'asc' | 'desc' = 'asc') => [
	{
		direction,
		field,
	},
]

type Related = Record<string, Record<string, unknown>>

const ORGANIZATION_NAME = {
	owner: ({ organization }: Related) => organization?.name,
}

describe('relatedSort', () => {
	it('orders by a subquery over the live related row, in the one statement', async () => {
		const { page, statements } = pageOf('product')

		await page({
			relatedSort: ORGANIZATION_NAME,
			sort: by('owner', 'desc'),
		})

		expect(statements).toHaveLength(1)
		expect(statements[0]).toContain(
			'order by (select "__sort_0"."name" from "organization" as "__sort_0" where ("__sort_0"."organization_id" = "product"."organization_id" and "__sort_0"."deleted_at" is null)) desc nulls last, "product"."product_id" asc',
		)
	})

	it('reads the removed related row under withDeleted', async () => {
		const { page, statements } = pageOf('product')

		await page({
			relatedSort: ORGANIZATION_NAME,
			sort: by('owner'),
			withDeleted: true,
		})

		expect(statements[0]).not.toContain('"deleted_at" is null')
	})

	it('takes the first row by key where the relation is not joined by the primary key', async () => {
		const { page, statements } = pageOf('product')

		await page({
			relatedSort: {
				counted_at: ({ stock }: Related) => stock?.counted_at,
			},
			sort: by('counted_at'),
		})

		expect(statements[0]).toContain(
			'order by (select "__sort_0"."counted_at" from "stock" as "__sort_0" where "__sort_0"."product_id" = "product"."product_id" order by "__sort_0"."stock_id" limit 1) asc nulls last',
		)
	})

	it('means the related column where the name is a column of the table too', async () => {
		const { page, statements } = pageOf('product')

		await page({
			relatedSort: {
				name: ({ organization }: Related) => organization?.name,
			},
			sort: by('name'),
		})

		expect(statements[0]).toContain('order by (select "__sort_0"."name"')
	})

	it('changes nothing of a page that does not sort by a declared name', async () => {
		const declared = pageOf('product')
		const plain = pageOf('product')

		await declared.page({
			relatedSort: ORGANIZATION_NAME,
			sort: by('name'),
		})
		await plain.page({
			sort: by('name'),
		})

		expect(declared.statements).toEqual(plain.statements)
	})

	it.each([
		[
			'a to-many relation',
			'organization',
			({ products }: Related) => products?.name,
			/relatedSort\.x on "organization" goes through "products", a to-many relation/,
		],
		[
			'a relation the client does not have',
			'product',
			({ owner }: Related) => owner?.name,
			/names "owner", which does not resolve to a relation/,
		],
		[
			'a column the related table does not have',
			'product',
			({ organization }: Related) => organization?.title,
			/relatedSort\.x on "organization" names "title"/,
		],
		[
			'a JSON column',
			'product',
			({ organization }: Related) => organization?.settings,
			/cannot sort by "organization\.settings": a json column/,
		],
		[
			'a string',
			'product',
			() => 'organization.name',
			/relatedSort\.x on "product" does not return a column of a relation/,
		],
	] as const)(
		'refuses %s before any statement',
		async (_case, table, pick, error) => {
			const { findMany, page } = pageOf(table)

			await expect(
				page({
					relatedSort: {
						x: pick,
					},
					sort: by('x'),
				}),
			).rejects.toThrow(error)
			expect(findMany).not.toHaveBeenCalled()
		},
	)
})
