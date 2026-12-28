import { generateId } from '@turystack/fields/id'
import type { SQL } from 'drizzle-orm'
import { describe, expectTypeOf, it } from 'vitest'

import {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
} from '@/database.helpers.js'
import type {
	InferDatabaseConfig,
	InferDatabaseTables,
	RepositoryFor,
} from '@/database.types.js'

import type { RelatedInRegistry } from '@/repository/table-repository.types.js'

// Every call sits inside an arrow that never runs: the compiler is what is
// under test here.

const databaseSchema = defineDatabaseSchema((schema) => ({
	billing_invoice: schema.table({
		due_at: schema.timestamp(),
		due_on: schema.date(),
		invoice_id: schema.id('inv'),
		organization_id: schema.idRef('org').notNull(),
		status: schema
			.text({
				enum: [
					'open',
					'paid',
				],
			})
			.notNull(),
		tolerance_minutes: schema.integer(),
	}),
	billing_line: schema.table({
		amount: schema.integer().notNull(),
		deleted_at: schema.timestamp(),
		invoice_id: schema.idRef('inv').notNull(),
		line_id: schema.id('inl'),
	}),
	organization: schema.table({
		name: schema.text().notNull(),
		organization_id: schema.id('org'),
	}),
	tag: schema.table({
		tag_id: schema.id('tag'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		invoiceRelations: relations(tables.billing_invoice, ({ many, one }) => ({
			lines: many(tables.billing_line),
			organization: one(tables.organization, {
				fields: [
					tables.billing_invoice.organization_id,
				],
				references: [
					tables.organization.organization_id,
				],
			}),
		})),
		lineRelations: relations(tables.billing_line, ({ one }) => ({
			invoice: one(tables.billing_invoice, {
				fields: [
					tables.billing_line.invoice_id,
				],
				references: [
					tables.billing_invoice.invoice_id,
				],
			}),
		})),
		organizationRelations: relations(tables.organization, ({ many }) => ({
			invoices: many(tables.billing_invoice),
		})),
	}),
)

const databaseTables = defineDatabaseTables(databaseSchema, {
	billing_line: {
		softDelete: 'deleted_at',
	},
})

type Registry = InferDatabaseConfig<
	ReturnType<typeof databaseSchema>,
	ReturnType<typeof databaseRelations>
>
type Tables = InferDatabaseTables<typeof databaseTables>

declare const invoice: RepositoryFor<Registry, Tables, 'billing_invoice'>
declare const line: RepositoryFor<Registry, Tables, 'billing_line'>
declare const organization: RepositoryFor<Registry, Tables, 'organization'>
declare const tag: RepositoryFor<Registry, Tables, 'tag'>

const ORGANIZATION_ID = generateId('org')
const USER_ID = generateId('usr')

describe('related', () => {
	it('offers each declared relation, its columns typed as the repository types them', () => {
		expectTypeOf(() =>
			line.findMany({
				where: (_fields, { related }) => {
					expectTypeOf(related).toHaveProperty('invoice')
					expectTypeOf(related.invoice.some()).toEqualTypeOf<SQL>()

					return related.invoice.some((parent, { eq, related }) => {
						expectTypeOf(parent.organization_id._.data).toEqualTypeOf(
							ORGANIZATION_ID,
						)
						// The inner operators are the related table's.
						expectTypeOf(related).toHaveProperty('lines')
						expectTypeOf(related).not.toHaveProperty('invoice')

						return eq(parent.organization_id, ORGANIZATION_ID)
					})
				},
			}),
		)
	})

	it('refuses a relation the table does not declare', () => {
		expectTypeOf(() =>
			invoice.count({
				// @ts-expect-error — billing_invoice has no `payments`
				where: (_fields, { related }) => related.payments.some(),
			}),
		)
		expectTypeOf(() =>
			tag.count({
				// @ts-expect-error — tag declares no relation at all
				where: (_fields, { related }) => related.invoices.some(),
			}),
		)
	})

	it('refuses a column the related table does not have, and a value of another type', () => {
		expectTypeOf(() =>
			line.count({
				where: (_fields, { related }) =>
					related.invoice.some((parent, { eq }) =>
						// @ts-expect-error — billing_invoice has no `total`
						eq(parent.total, 1),
					),
			}),
		)
		expectTypeOf(() =>
			line.count({
				where: (_fields, { related }) =>
					related.invoice.some((parent, { eq }) =>
						// @ts-expect-error — not a value of the enum
						eq(parent.status, 'refunded'),
					),
			}),
		)
		expectTypeOf(() =>
			line.count({
				where: (_fields, { related }) =>
					related.invoice.some((parent, { eq }) =>
						// @ts-expect-error — a usr_ id is not an org_ id
						eq(parent.organization_id, USER_ID),
					),
			}),
		)
	})

	it('takes withDeleted only where the related table soft deletes', () => {
		expectTypeOf(() =>
			invoice.count({
				where: (_fields, { related }) =>
					related.lines.none(undefined, {
						withDeleted: true,
					}),
			}),
		)
		expectTypeOf(() =>
			line.count({
				where: (_fields, { related }) =>
					related.invoice.some(undefined, {
						// @ts-expect-error — billing_invoice does not soft delete
						withDeleted: true,
					}),
			}),
		)
	})

	it('is on every call that takes a where', () => {
		expectTypeOf(() => [
			invoice.findFirst({
				where: (_fields, { related }) => related.lines.some(),
			}),
			invoice.exists({
				where: (_fields, { related }) => related.lines.some(),
			}),
			invoice.countBy({
				by: 'status',
				where: (_fields, { related }) => related.lines.some(),
			}),
			invoice.findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				where: (_fields, { related }) => related.lines.some(),
			}),
			invoice.updateMany({
				data: {
					status: 'paid',
				},
				where: (_fields, { related }) => related.lines.some(),
			}),
			invoice.deleteMany({
				where: (_fields, { related }) => related.lines.none(),
			}),
			line.softDeleteMany({
				where: (_fields, { related }) => related.invoice.none(),
			}),
			line.purgeMany({
				where: (_fields, { related }) => related.invoice.none(),
			}),
			organization.findMany({
				with: {
					invoices: {
						where: (_fields, { related }) => related.lines.some(),
						with: {
							lines: {
								where: (_fields, { related }) => related.invoice.some(),
							},
						},
					},
				},
			}),
		])
	})

	it('is not in the predicate of a partial index, which holds no subquery', () => {
		expectTypeOf(() =>
			invoice.upsert({
				data: {
					organization_id: ORGANIZATION_ID,
					status: 'open',
				},
				target: [
					'invoice_id',
				],
				// @ts-expect-error — an index predicate takes no subquery
				targetWhere: (_fields, { related }) => related.lines.some(),
				where: (_fields, { related }) => related.lines.some(),
			}),
		)
	})

	it('is typed from the registry for a readers filter, by the table name', () => {
		type Related = RelatedInRegistry<Registry, 'billing_invoice'>

		expectTypeOf<keyof Related>().toEqualTypeOf<'lines' | 'organization'>()
		expectTypeOf<
			keyof RelatedInRegistry<Registry, 'missing'>
		>().toEqualTypeOf<never>()
		expectTypeOf<keyof RelatedInRegistry<{}, 'tag'>>().toEqualTypeOf<never>()
	})
})

describe('never and addMinutes', () => {
	it('compose with the other operators', () => {
		expectTypeOf(() =>
			invoice.findMany({
				where: (fields, { addMinutes, and, lt, never, not, or }) => {
					expectTypeOf(never()).toEqualTypeOf<SQL>()

					return and(
						or(not(never()), never()),
						lt(
							addMinutes(
								addMinutes(fields.due_at, fields.tolerance_minutes),
								24 * 60,
							),
							new Date(),
						),
						lt(addMinutes(fields.due_at, 5), fields.due_at),
					)
				},
			}),
		)
	})

	it('adds minutes to a timestamp only, from a number or a numeric column', () => {
		expectTypeOf(() =>
			invoice.count({
				where: (fields, { addMinutes, lt }) =>
					// @ts-expect-error — a text column is no moment
					lt(addMinutes(fields.status, 5), new Date()),
			}),
		)
		expectTypeOf(() =>
			invoice.count({
				where: (fields, { addMinutes, lt }) =>
					// @ts-expect-error — a date has no time to add minutes to
					lt(addMinutes(fields.due_on, 5), new Date()),
			}),
		)
		expectTypeOf(() =>
			invoice.count({
				where: (fields, { addMinutes, lt }) =>
					// @ts-expect-error — a text column holds no minutes
					lt(addMinutes(fields.due_at, fields.status), new Date()),
			}),
		)
		expectTypeOf(() =>
			invoice.count({
				where: (fields, { addMinutes, lt }) =>
					// @ts-expect-error — nor is a string a number of minutes
					lt(addMinutes(fields.due_at, '5'), new Date()),
			}),
		)
	})
})
