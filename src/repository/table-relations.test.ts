import { relations } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { TableRepository } from '@/repository/table-repository.js'

type Row = Record<string, unknown>

/** An organization: soft deletes, and has an entity. */
const organization = pgTable('organization', {
	deleted_at: timestamp('deleted_at'),
	name: text('name').notNull(),
	organization_id: text('organization_id').primaryKey(),
})

/** A product of an organization: soft deletes too. */
const product = pgTable('product', {
	deleted_at: timestamp('deleted_at'),
	name: text('name').notNull(),
	organization_id: text('organization_id').notNull(),
	product_id: text('product_id').primaryKey(),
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
	})),
}

class OrganizationEntity {
	readonly id: string
	readonly name: string
	readonly removed: boolean

	constructor(row: Row) {
		this.id = row.organization_id as string
		this.name = row.name as string
		this.removed = row.deleted_at !== null
	}
}

const registrations = {
	organization: {
		entity: OrganizationEntity,
		softDelete: 'deleted_at',
	},
	product: {
		softDelete: 'deleted_at',
	},
}

/**
 * A client double with Drizzle's real relational metadata: each read renders
 * the statement Drizzle would send (kept in `statements`), and answers `rows`.
 */
function relationalDatabase(rows: Row[]) {
	const real = drizzle.mock({
		schema,
	})
	const statements: string[] = []
	const read = (table: 'organization' | 'product') => {
		const builder = (
			real.query as unknown as Record<
				string,
				Record<
					'findFirst' | 'findMany',
					(config: unknown) => {
						toSQL: () => {
							sql: string
						}
					}
				>
			>
		)[table] as Record<
			'findFirst' | 'findMany',
			(config: unknown) => {
				toSQL: () => {
					sql: string
				}
			}
		>

		return {
			findFirst: vi.fn(async (config: unknown) => {
				statements.push(builder.findFirst(config).toSQL().sql)

				return rows[0]
			}),
			findMany: vi.fn(async (config: unknown) => {
				statements.push(builder.findMany(config).toSQL().sql)

				return rows
			}),
		}
	}
	const database = {
		_: (
			real as unknown as {
				_: unknown
			}
		)._,
		query: {
			organization: read('organization'),
			product: read('product'),
		},
	}

	return {
		database,
		statements,
	}
}

const repository = (database: unknown, name: 'organization' | 'product') =>
	new TableRepository(
		() => database,
		name,
		schema[name],
		registrations[name] as never,
		registrations as never,
	)

const REMOVED_AT = new Date('2026-12-01T00:00:00.000Z')

describe('a one relation into a soft-delete table', () => {
	it('reads the related row whole, as its entity, even when it was removed', async () => {
		const { database, statements } = relationalDatabase([
			{
				name: 'Bike',
				organization: {
					deleted_at: REMOVED_AT,
					name: 'Escola Norte',
					organization_id: 'org_1',
				},
				organization_id: 'org_1',
				product_id: 'prd_1',
			},
		])

		const found = (await repository(database, 'product').findById('prd_1', {
			with: {
				organization: true,
			},
		})) as Row

		expect(found.organization).toBeInstanceOf(OrganizationEntity)
		expect(found.organization).toEqual({
			id: 'org_1',
			name: 'Escola Norte',
			removed: true,
		})
		// The root keeps its live filter; the relation gets none.
		expect(statements[0]).toContain('"product"."deleted_at" is null')
		expect(statements[0]).toContain('"product_organization"')
		expect(statements[0]).not.toContain(
			'"product_organization"."deleted_at" is null',
		)
	})

	it('hands back only the columns asked for, without adding the soft-delete column', async () => {
		const { database, statements } = relationalDatabase([
			{
				name: 'Bike',
				organization: {
					name: 'Escola Norte',
				},
				organization_id: 'org_1',
				product_id: 'prd_1',
			},
		])

		const rows = (await repository(database, 'product').findMany({
			with: {
				organization: {
					columns: {
						name: true,
					},
				},
			},
		})) as Row[]

		expect(rows[0]?.organization).toEqual({
			name: 'Escola Norte',
		})
		expect(statements[0]).toContain('"product_organization"."name"')
		expect(statements[0]).not.toContain('"product_organization"."deleted_at"')
	})

	it('keeps a list inside the removed row filtered: many relations still drop removed rows', async () => {
		const { database, statements } = relationalDatabase([
			{
				name: 'Bike',
				organization: {
					deleted_at: REMOVED_AT,
					name: 'Escola Norte',
					organization_id: 'org_1',
					products: [],
				},
				organization_id: 'org_1',
				product_id: 'prd_1',
			},
		])

		const rows = (await repository(database, 'product').findMany({
			with: {
				organization: {
					with: {
						products: true,
					},
				},
			},
		})) as Row[]

		expect(rows[0]?.organization).toMatchObject({
			products: [],
			removed: true,
		})
		expect(statements[0]).toContain(
			'"product_organization_products"."deleted_at" is null',
		)
	})
})

describe('the root and lists of a soft-delete table', () => {
	it('filters removed rows out of a direct read by id: a removed row is not found', async () => {
		const { database, statements } = relationalDatabase([])

		await expect(
			repository(database, 'organization').findById('org_1'),
		).resolves.toBeUndefined()
		expect(statements[0]).toContain('"organization"."deleted_at" is null')
	})

	it('filters removed rows out of a list, and out of a many relation', async () => {
		const { database, statements } = relationalDatabase([])

		await repository(database, 'organization').findMany({
			with: {
				products: true,
			},
		})

		expect(statements[0]).toContain('"organization"."deleted_at" is null')
		expect(statements[0]).toContain(
			'"organization_products"."deleted_at" is null',
		)
	})

	it('lets withDeleted widen the root and the lists alike', async () => {
		const { database, statements } = relationalDatabase([])

		await repository(database, 'organization').findMany({
			with: {
				products: true,
			},
			withDeleted: true,
		})

		expect(statements[0]).not.toContain('deleted_at" is null')
	})
})

describe('a required relation', () => {
	const orphan = () =>
		relationalDatabase([
			{
				name: 'Bike',
				organization: null,
				organization_id: 'org_1',
				product_id: 'prd_1',
			},
		])

	it('fails the read of a row that has none, naming the table and the relation', async () => {
		const { database } = orphan()

		await expect(
			repository(database, 'product').findMany({
				with: {
					organization: {
						required: true,
					},
				},
			}),
		).rejects.toMatchObject({
			code: 'relation_missing',
			relation: 'organization',
			table: 'product',
		})
	})

	it('answers null when the read did not require it', async () => {
		const { database } = orphan()

		await expect(
			repository(database, 'product').findMany({
				with: {
					organization: true,
				},
			}),
		).resolves.toMatchObject([
			{
				organization: null,
			},
		])
	})

	it('hands the row back, its entity built, and keeps the option from Drizzle', async () => {
		const { database } = relationalDatabase([
			{
				name: 'Bike',
				organization: {
					deleted_at: null,
					name: 'Escola Norte',
					organization_id: 'org_1',
				},
				organization_id: 'org_1',
				product_id: 'prd_1',
			},
		])

		const rows = (await repository(database, 'product').findMany({
			with: {
				organization: {
					required: true,
				},
			},
		})) as Row[]

		expect(rows[0]?.organization).toBeInstanceOf(OrganizationEntity)
		expect(database.query.product.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				with: {
					organization: {},
				},
			}),
		)
	})
})
