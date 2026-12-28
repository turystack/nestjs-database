import { relations } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import {
	boolean,
	date,
	integer,
	pgSchema,
	pgTable,
	text,
	timestamp,
} from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { defineReaders } from '@/repository/table-readers.js'
import { TableRepository } from '@/repository/table-repository.js'

type Row = Record<string, unknown>

const seller = pgTable('seller', {
	deleted_at: timestamp('deleted_at'),
	seller_id: text('seller_id').primaryKey(),
})

const payout = pgTable('payout', {
	created_at: timestamp('created_at').notNull(),
	payout_id: text('payout_id').primaryKey(),
	seller_id: text('seller_id'),
	status: text('status').notNull(),
})

const person = pgTable('person', {
	person_id: text('person_id').primaryKey(),
})

/** Two relations to one table, a soft-delete list, and the dates. */
const invoice = pgTable('invoice', {
	approver_id: text('approver_id'),
	buyer_id: text('buyer_id'),
	due_at: timestamp('due_at'),
	due_on: date('due_on'),
	due_text: timestamp('due_text', {
		mode: 'string',
		withTimezone: true,
	}),
	invoice_id: text('invoice_id').primaryKey(),
	tolerance: integer('tolerance'),
})

const line = pgTable('line', {
	deleted_at: timestamp('deleted_at'),
	invoice_id: text('invoice_id').notNull(),
	line_id: text('line_id').primaryKey(),
	refunded: boolean('refunded').notNull(),
})

/** A relation keyed by two columns, in a schema of its own. */
const warehouse = pgSchema('warehouse')
const stock = warehouse.table('stock', {
	organization_id: text('organization_id').notNull(),
	sku: text('sku').notNull(),
	stock_id: text('stock_id').primaryKey(),
})
const movement = warehouse.table('movement', {
	// The TypeScript key and the column are spelled differently on purpose.
	movementId: text('movement_id').primaryKey(),
	organizationId: text('organization_id').notNull(),
	sku: text('sku').notNull(),
})

const document = pgTable('document', {
	document_id: text('document_id').primaryKey(),
	organization_id: text('organization_id').notNull(),
	seller_id: text('seller_id'),
})

/** A `many` without its `one`: Drizzle cannot tell how the two join. */
const loose = pgTable('loose', {
	loose_id: text('loose_id').primaryKey(),
})

const schema = {
	document,
	documentRelations: relations(document, ({ one }) => ({
		seller: one(seller, {
			fields: [
				document.seller_id,
			],
			references: [
				seller.seller_id,
			],
		}),
	})),
	invoice,
	invoiceRelations: relations(invoice, ({ many, one }) => ({
		approver: one(person, {
			fields: [
				invoice.approver_id,
			],
			references: [
				person.person_id,
			],
			relationName: 'approver',
		}),
		buyer: one(person, {
			fields: [
				invoice.buyer_id,
			],
			references: [
				person.person_id,
			],
			relationName: 'buyer',
		}),
		lines: many(line),
	})),
	line,
	lineRelations: relations(line, ({ one }) => ({
		invoice: one(invoice, {
			fields: [
				line.invoice_id,
			],
			references: [
				invoice.invoice_id,
			],
		}),
	})),
	loose,
	looseRelations: relations(loose, ({ many }) => ({
		people: many(person),
	})),
	movement,
	movementRelations: relations(movement, ({ one }) => ({
		stock: one(stock, {
			fields: [
				movement.organizationId,
				movement.sku,
			],
			references: [
				stock.organization_id,
				stock.sku,
			],
		}),
	})),
	payout,
	payoutRelations: relations(payout, ({ one }) => ({
		seller: one(seller, {
			fields: [
				payout.seller_id,
			],
			references: [
				seller.seller_id,
			],
		}),
	})),
	person,
	personRelations: relations(person, ({ many }) => ({
		approved: many(invoice, {
			relationName: 'approver',
		}),
		bought: many(invoice, {
			relationName: 'buyer',
		}),
	})),
	seller,
	sellerRelations: relations(seller, ({ many }) => ({
		documents: many(document),
		payouts: many(payout),
	})),
	stock,
	stockRelations: relations(stock, ({ many }) => ({
		movements: many(movement),
	})),
}

const documentReaders = defineReaders(document, {
	// What `related` offers here is typed by the app's registry, which this
	// package's own tests do not augment.
	person: (_fields, _reader, operators) =>
		(operators.related as unknown as Related).seller?.some(),
	team: (fields, reader, { eq }) =>
		eq(fields.organization_id, reader.organization_id),
})

const registrations = {
	document: {
		readers: documentReaders,
	},
	line: {
		softDelete: 'deleted_at',
	},
	seller: {
		softDelete: 'deleted_at',
	},
}

type TableName =
	| 'document'
	| 'invoice'
	| 'line'
	| 'loose'
	| 'payout'
	| 'person'
	| 'seller'
	| 'stock'

// The runtime class takes its callbacks untyped; the types are held in
// `related-tables.types.test.ts`.
type Related = Record<
	string,
	{
		none: (callback?: Where, options?: Row) => never
		some: (callback?: Where, options?: Row) => never
	}
>
type Operators = Record<string, (...operands: unknown[]) => never> & {
	related: Related
}
type Where = (fields: Record<string, never>, operators: Operators) => unknown

/** A repository over Drizzle's own client, every statement it sends recorded. */
function repositoryOf(name: TableName) {
	const statements: {
		params: unknown[]
		text: string
	}[] = []
	const client = {
		query: async (
			query: {
				text: string
			},
			params: unknown[],
		) => {
			statements.push({
				params,
				text: query.text,
			})

			return {
				rows: query.text.startsWith('select count')
					? [
							[
								'0',
							],
						]
					: [],
			}
		},
	}
	const database = drizzle({
		client: client as never,
		schema,
	})

	return {
		repository: new TableRepository(
			() => database,
			name,
			schema[name] as never,
			(registrations as unknown as Record<string, never>)[name],
			registrations as never,
		),
		statements,
	}
}

/** The condition `count` sends for a `where`, and its parameters. */
async function conditionOf(name: TableName, where: Where) {
	const { repository, statements } = repositoryOf(name)

	await repository.count({
		where,
	})

	const { params, text } = statements[0] as (typeof statements)[number]

	return {
		params,
		sql: text.slice(text.indexOf(' where ') + ' where '.length),
	}
}

describe('related', () => {
	it('turns some over a one relation into a correlated exists', async () => {
		const { params, sql } = await conditionOf('line', (_fields, { related }) =>
			related.invoice?.some((parent, { eq }) => eq(parent.tolerance, 5)),
		)

		expect(sql).toBe(
			'(exists (select 1 from "invoice" as "__related_1" where ("__related_1"."invoice_id" = "line"."invoice_id" and ("__related_1"."tolerance" = $1))) and "line"."deleted_at" is null)',
		)
		expect(params).toEqual([
			5,
		])
	})

	it('turns none into not exists, over a many relation', async () => {
		const { sql } = await conditionOf('seller', (_fields, { related }) =>
			related.payouts?.none(),
		)

		expect(sql).toContain(
			'not exists (select 1 from "payout" as "__related_1" where "__related_1"."seller_id" = "seller"."seller_id")',
		)
	})

	it('joins by every field of the relation, by column and not by key', async () => {
		const { sql } = await conditionOf('stock', (_fields, { related }) =>
			related.movements?.some(),
		)

		expect(sql).toBe(
			'exists (select 1 from "warehouse"."movement" as "__related_1" where ("__related_1"."organization_id" = "warehouse"."stock"."organization_id" and "__related_1"."sku" = "warehouse"."stock"."sku"))',
		)
	})

	it('tells two relations to one table apart by relationName, both ways', async () => {
		const buyer = await conditionOf('invoice', (_fields, { related }) =>
			related.buyer?.some(),
		)
		const approver = await conditionOf('invoice', (_fields, { related }) =>
			related.approver?.some(),
		)
		const bought = await conditionOf('person', (_fields, { related }) =>
			related.bought?.some(),
		)
		const approved = await conditionOf('person', (_fields, { related }) =>
			related.approved?.some(),
		)

		expect(buyer.sql).toContain(
			'"__related_1"."person_id" = "invoice"."buyer_id"',
		)
		expect(approver.sql).toContain(
			'"__related_1"."person_id" = "invoice"."approver_id"',
		)
		expect(bought.sql).toContain(
			'"__related_1"."buyer_id" = "person"."person_id"',
		)
		expect(approved.sql).toContain(
			'"__related_1"."approver_id" = "person"."person_id"',
		)
	})

	it('gives every level its own alias, and keeps the outer fields naming the outer row', async () => {
		const { sql } = await conditionOf('payout', (fields, { related }) =>
			related.seller?.some((_seller, inner) =>
				inner.related.payouts?.some((after, { gt }) =>
					gt(after.created_at, fields.created_at),
				),
			),
		)

		expect(sql).toBe(
			'exists (select 1 from "seller" as "__related_1" where ("__related_1"."seller_id" = "payout"."seller_id" and "__related_1"."deleted_at" is null and (exists (select 1 from "payout" as "__related_2" where ("__related_2"."seller_id" = "__related_1"."seller_id" and ("__related_2"."created_at" > "payout"."created_at"))))))',
		)
	})

	it('does not reuse an alias when the outer related is called from an inner callback', async () => {
		const { sql } = await conditionOf('seller', (_fields, { related }) =>
			related.payouts?.some((payout) =>
				related.payouts?.some((other, { gt }) =>
					gt(other.created_at, payout.created_at),
				),
			),
		)

		expect(sql).toContain(
			'"__related_2"."created_at" > "__related_1"."created_at"',
		)
	})

	it('correlates with the alias the relational query gives the root', async () => {
		const { repository, statements } = repositoryOf('payout')

		await repository.findMany({
			where: ((fields: Record<string, never>, { related }: Operators) =>
				related.seller?.some((_seller, inner) =>
					inner.related.payouts?.some((after, { gt }) =>
						gt(after.created_at, fields.created_at),
					),
				)) as never,
		})

		expect(statements[0]?.text).toContain(
			'exists (select 1 from "seller" as "__related_1" where ("__related_1"."seller_id" = "payout"."seller_id"',
		)
		expect(statements[0]?.text).toContain(
			'"__related_2"."created_at" > "payout"."created_at"',
		)
	})

	it('correlates a with relation where with that relation, not with the root', async () => {
		const { repository, statements } = repositoryOf('seller')

		await repository.findMany({
			with: {
				payouts: {
					where: (_fields: never, { related }: Operators) =>
						related.seller?.some(),
				},
			},
		})

		expect(statements[0]?.text).toContain(
			'exists (select 1 from "seller" as "__related_1" where ("__related_1"."seller_id" = "seller_payouts"."seller_id"',
		)
	})

	it('leaves removed rows out, unless withDeleted asks for them', async () => {
		const live = await conditionOf('invoice', (_fields, { related }) =>
			related.lines?.none(),
		)
		const all = await conditionOf('invoice', (_fields, { related }) =>
			related.lines?.none(undefined, {
				withDeleted: true,
			}),
		)

		expect(live.sql).toContain('"__related_1"."deleted_at" is null')
		expect(all.sql).not.toContain('deleted_at')
	})

	it('reads a callback of undefined as no extra condition', async () => {
		const bare = await conditionOf('invoice', (_fields, { related }) =>
			related.lines?.some(),
		)
		const nothing = await conditionOf('invoice', (_fields, { related }) =>
			related.lines?.some(() => undefined),
		)

		expect(nothing).toEqual(bare)
	})

	it('keeps the join around a raw condition holding an or', async () => {
		const { sql } = await conditionOf('invoice', (_fields, operators) =>
			operators.related.lines?.some(
				(_line, inner) =>
					(inner.sql as unknown as (
						text: TemplateStringsArray,
					) => never)`a or b`,
			),
		)

		expect(sql).toContain('"__related_1"."deleted_at" is null and (a or b))')
	})

	it('serves a reader filter, and does not apply the readers of the related table', async () => {
		const filtered = repositoryOf('document')

		await filtered.repository.findMany({
			reader: {
				kind: 'person',
				user_id: 'usr_1',
			},
		})

		expect(filtered.statements[0]?.text).toContain(
			'"__related_1"."seller_id" = "document"."seller_id"',
		)

		const { sql } = await conditionOf('seller', (_fields, { related }) =>
			related.documents?.some(),
		)

		expect(sql).not.toContain('organization_id')
	})

	it('reaches writes by where, their upsert condition included', async () => {
		const { repository, statements } = repositoryOf('payout')
		const where: Where = (_fields, { related }) => related.seller?.some()

		await repository.updateMany({
			data: {
				status: 'paid',
			},
			where,
		})
		await repository.deleteMany({
			where,
		})
		await repository
			.upsert({
				data: {
					created_at: new Date(),
					payout_id: 'pay_1',
					status: 'paid',
				},
				target: [
					'payout_id',
				],
				where,
			} as never)
			.catch(() => undefined)

		expect(statements).toHaveLength(3)

		for (const { text } of statements) {
			expect(text).toContain('"__related_1"."seller_id" = "payout"."seller_id"')
		}
	})

	it('refuses a relation the client does not know, naming it', async () => {
		await expect(
			conditionOf('invoice', (_fields, { related }) =>
				related.payments?.some(),
			),
		).rejects.toThrow(
			'[TableRepository] related.payments on "invoice" does not resolve to a relation of the client',
		)
	})

	it('refuses a relation Drizzle cannot join', async () => {
		await expect(
			conditionOf('loose', (_fields, { related }) => related.people?.some()),
		).rejects.toThrow(
			'[TableRepository] related.people on "loose" cannot be joined',
		)
	})
})

describe('never', () => {
	it('is a condition no row meets, and its negation one every row meets', async () => {
		const none = await conditionOf('invoice', (_fields, { never }) => never?.())
		const every = await conditionOf('invoice', (_fields, { never, not }) =>
			not?.(never?.()),
		)

		expect(none.sql).toBe('false')
		expect(every.sql).toBe('not false')
	})
})

describe('addMinutes', () => {
	it('adds a column of minutes, null as 0, and encodes a Date as the column does', async () => {
		const now = new Date('2026-12-24T15:00:00.000Z')
		const { params, sql } = await conditionOf(
			'invoice',
			(fields, { addMinutes, lt }) =>
				lt?.(addMinutes?.(fields.due_at, fields.tolerance), now),
		)

		expect(sql).toBe(
			`("invoice"."due_at" + coalesce("invoice"."tolerance", 0) * interval '1 minute') < $1`,
		)
		// Left to `pg`, a Date binds in the process's own time zone.
		expect(params).toEqual([
			'2026-12-24T15:00:00.000Z',
		])
	})

	it('chains, and takes a string column with a Date', async () => {
		const now = new Date('2026-12-24T15:00:00.000Z')
		const { params, sql } = await conditionOf(
			'invoice',
			(fields, { addMinutes, gte }) =>
				gte?.(
					addMinutes?.(addMinutes?.(fields.due_text, fields.tolerance), 1440),
					now,
				),
		)

		expect(sql).toBe(
			`(("invoice"."due_text" + coalesce("invoice"."tolerance", 0) * interval '1 minute') + $1::double precision * interval '1 minute') >= $2`,
		)
		expect(params).toEqual([
			1440,
			'2026-12-24T15:00:00.000Z',
		])
	})

	it('compares with another column', async () => {
		const { params, sql } = await conditionOf(
			'invoice',
			(fields, { addMinutes, lte }) =>
				lte?.(addMinutes?.(fields.due_at, -5), fields.due_at),
		)

		expect(sql).toContain('<= "invoice"."due_at"')
		expect(params).toEqual([
			-5,
		])
	})

	it.each([
		[
			'a date without a time',
			(fields: Row, { addMinutes }: Operators) =>
				addMinutes?.(fields.due_on, 5),
			/addMinutes takes a timestamp column/u,
		],
		[
			'minutes that are not a finite number',
			(fields: Row, { addMinutes }: Operators) =>
				addMinutes?.(fields.due_at, Number.NaN),
			/addMinutes takes a finite number of minutes/u,
		],
		[
			'minutes left undefined',
			(fields: Row, { addMinutes }: Operators) =>
				addMinutes?.(fields.due_at, undefined),
			/addMinutes takes a finite number of minutes/u,
		],
	])('refuses %s', async (_name, where, message) => {
		await expect(conditionOf('invoice', where as Where)).rejects.toThrow(
			message,
		)
	})
})
