import { Injectable } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import type { generateId } from '@turystack/fields/id'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { type Column, relations as drizzleRelations, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { alias, type PgTable } from 'drizzle-orm/pg-core'
import pg from 'pg'
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'

import {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import type {
	InferDatabaseConfig,
	InferDatabaseTables,
	RepositoryFor,
} from '@/database.types.js'
import { InjectRepository } from '@/inject-repository.js'
import { Transactional } from '@/transactional.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { runInLocale } from '@/i18n/i18n.locale.js'
import { defineReaders } from '@/repository/table-readers.js'
import { TableRepository } from '@/repository/table-repository.js'
import type { RelatedInRegistry } from '@/repository/table-repository.types.js'
import { schemaStatements } from '@/testing/schema-statements.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	rel_document: schema.table({
		document_id: schema.id('doc'),
		organization_id: schema.text().notNull(),
		seller_id: schema.idRef('sel').notNull(),
	}),
	rel_invoice: schema.table({
		approver_id: schema.idRef('per'),
		buyer_id: schema.idRef('per'),
		due_at: schema.timestamp(),
		due_text: schema.timestamp({
			mode: 'string',
		}),
		duration_minutes: schema.integer(),
		invoice_id: schema.id('inv'),
		label: schema.text().notNull(),
		starts_at: schema.timestamp({
			withTimezone: true,
		}),
		status: schema
			.text({
				enum: [
					'open',
					'paid',
				],
			})
			.notNull(),
		tolerance_minutes: schema.numeric(),
	}),
	rel_line: schema.table(
		{
			deleted_at: schema.timestamp(),
			invoice_id: schema.idRef('inv').notNull(),
			label: schema.text().notNull(),
			line_id: schema.id('inl'),
			returns_item: schema.boolean().notNull().default(false),
		},
		(table) => [
			schema.index('rel_line_invoice_index').on(table.invoice_id),
		],
	),
	rel_movement: schema.table({
		movement_id: schema.id('mov'),
		organization_id: schema.text().notNull(),
		sku: schema.text(),
	}),
	rel_node: schema.table({
		deleted_at: schema.timestamp(),
		label: schema.text().notNull(),
		node_id: schema.id('nod'),
		parent_id: schema.idRef('nod'),
	}),
	rel_payout: schema.table({
		label: schema.text().notNull(),
		paid_at: schema.timestamp().notNull(),
		payout_id: schema.id('pay'),
		seller_id: schema.idRef('sel').notNull(),
		status: schema.text().notNull(),
	}),
	rel_person: schema.table({
		label: schema.text().notNull(),
		person_id: schema.id('per'),
	}),
	rel_refund: schema.table({
		deleted_at: schema.timestamp(),
		line_id: schema.idRef('inl').notNull(),
		refund_id: schema.id('ref'),
		status: schema.text().notNull(),
	}),
	rel_seller: schema.table({
		label: schema.text().notNull(),
		name: schema
			.i18nText(
				[
					'pt-br',
					'en',
				],
				{
					sort: false,
				},
			)
			.notNull(),
		seller_id: schema.id('sel'),
	}),
	rel_stock: schema.table({
		label: schema.text().notNull(),
		organization_id: schema.text().notNull(),
		sku: schema.text(),
		stock_id: schema.id('stk'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		documentRelations: relations(tables.rel_document, ({ one }) => ({
			seller: one(tables.rel_seller, {
				fields: [
					tables.rel_document.seller_id,
				],
				references: [
					tables.rel_seller.seller_id,
				],
			}),
		})),
		invoiceRelations: relations(tables.rel_invoice, ({ many, one }) => ({
			approver: one(tables.rel_person, {
				fields: [
					tables.rel_invoice.approver_id,
				],
				references: [
					tables.rel_person.person_id,
				],
				relationName: 'approver',
			}),
			buyer: one(tables.rel_person, {
				fields: [
					tables.rel_invoice.buyer_id,
				],
				references: [
					tables.rel_person.person_id,
				],
				relationName: 'buyer',
			}),
			lines: many(tables.rel_line),
		})),
		lineRelations: relations(tables.rel_line, ({ many, one }) => ({
			invoice: one(tables.rel_invoice, {
				fields: [
					tables.rel_line.invoice_id,
				],
				references: [
					tables.rel_invoice.invoice_id,
				],
			}),
			refunds: many(tables.rel_refund),
		})),
		movementRelations: relations(tables.rel_movement, ({ one }) => ({
			stock: one(tables.rel_stock, {
				fields: [
					tables.rel_movement.organization_id,
					tables.rel_movement.sku,
				],
				references: [
					tables.rel_stock.organization_id,
					tables.rel_stock.sku,
				],
			}),
		})),
		nodeRelations: relations(tables.rel_node, ({ many, one }) => ({
			children: many(tables.rel_node, {
				relationName: 'tree',
			}),
			parent: one(tables.rel_node, {
				fields: [
					tables.rel_node.parent_id,
				],
				references: [
					tables.rel_node.node_id,
				],
				relationName: 'tree',
			}),
		})),
		payoutRelations: relations(tables.rel_payout, ({ one }) => ({
			seller: one(tables.rel_seller, {
				fields: [
					tables.rel_payout.seller_id,
				],
				references: [
					tables.rel_seller.seller_id,
				],
			}),
		})),
		personRelations: relations(tables.rel_person, ({ many }) => ({
			approved: many(tables.rel_invoice, {
				relationName: 'approver',
			}),
			bought: many(tables.rel_invoice, {
				relationName: 'buyer',
			}),
		})),
		refundRelations: relations(tables.rel_refund, ({ one }) => ({
			line: one(tables.rel_line, {
				fields: [
					tables.rel_refund.line_id,
				],
				references: [
					tables.rel_line.line_id,
				],
			}),
		})),
		sellerRelations: relations(tables.rel_seller, ({ many }) => ({
			documents: many(tables.rel_document),
			payouts: many(tables.rel_payout),
		})),
		stockRelations: relations(tables.rel_stock, ({ many }) => ({
			movements: many(tables.rel_movement),
		})),
	}),
)

const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

type Registry = InferDatabaseConfig<
	ReturnType<typeof databaseSchema>,
	ReturnType<typeof databaseRelations>
>

const documentReaders = defineReaders(tables.rel_document, {
	// A rule that reads another table. An app gets `related` typed from its
	// registry; this package's own tests do not augment one.
	public: (_fields, _reader, operators) =>
		(
			operators.related as unknown as RelatedInRegistry<
				Registry,
				'rel_document'
			>
		).seller.some((_seller, { eq, related }) =>
			related.payouts.some((payout) => eq(payout.status, 'paid')),
		),
	system: () => undefined,
	team: (fields, reader, { eq }) =>
		eq(fields.organization_id, reader.organization_id),
})

const databaseTables = defineDatabaseTables(databaseSchema, {
	rel_document: {
		readers: documentReaders,
	},
	rel_line: {
		softDelete: 'deleted_at',
	},
	rel_node: {
		softDelete: 'deleted_at',
	},
	rel_refund: {
		softDelete: 'deleted_at',
	},
})

type Tables = InferDatabaseTables<typeof databaseTables>
type Name = keyof Registry['schema'] & string

const TABLE_NAMES = Object.keys(tables)

/** Every repository, and a transaction for the row lock. */
@Injectable()
class Service {
	constructor(
		@InjectRepository('rel_document') readonly rel_document: TableRepository,
		@InjectRepository('rel_invoice') readonly rel_invoice: TableRepository,
		@InjectRepository('rel_line') readonly rel_line: TableRepository,
		@InjectRepository('rel_movement') readonly rel_movement: TableRepository,
		@InjectRepository('rel_node') readonly rel_node: TableRepository,
		@InjectRepository('rel_payout') readonly rel_payout: TableRepository,
		@InjectRepository('rel_person') readonly rel_person: TableRepository,
		@InjectRepository('rel_refund') readonly rel_refund: TableRepository,
		@InjectRepository('rel_seller') readonly rel_seller: TableRepository,
		@InjectRepository('rel_stock') readonly rel_stock: TableRepository,
	) {}

	@Transactional()
	run<T>(work: () => Promise<T>): Promise<T> {
		return work()
	}
}

let app: TestingModule
let pool: pg.Pool

const repositoryOf = <TName extends Name>(name: TName) =>
	app.get(Service)[name] as unknown as RepositoryFor<Registry, Tables, TName>

const drop = () =>
	pool.query(`drop table if exists ${TABLE_NAMES.join(', ')} cascade`)

beforeAll(async () => {
	pool = new pg.Pool({
		connectionString: URL,
	})
	await drop()

	for (const statement of schemaStatements(databaseSchema)) {
		await pool.query(statement)
	}

	app = await Test.createTestingModule({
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
					tables: databaseTables,
				},
			),
		],
		providers: [
			Service,
			{
				provide: PublisherService,
				useValue: {
					publish: vi.fn(),
				},
			},
		],
	}).compile()
	await app.init()
})

beforeEach(async () => {
	await pool.query(`truncate ${TABLE_NAMES.join(', ')}`)
})

afterAll(async () => {
	await app?.close()
	await drop()
	await pool?.end()
})

const labels = (
	rows: readonly {
		label: string
	}[],
) => rows.map((row) => row.label).sort()

const placeInvoice = (
	label: string,
	data: Partial<Registry['schema']['rel_invoice']['$inferInsert']> = {},
) => {
	const { is_test: _, ...columns } = data

	return repositoryOf('rel_invoice').insert({
		label,
		status: 'open',
		...columns,
	})
}

const placeLine = (
	label: string,
	invoice_id: Registry['schema']['rel_line']['$inferSelect']['invoice_id'],
	returns_item = false,
) =>
	repositoryOf('rel_line').insert({
		invoice_id,
		label,
		returns_item,
	})

describe('some and none', () => {
	it('match by a condition on a one relation, and on a many', async () => {
		const paid = await placeInvoice('paid', {
			status: 'paid',
		})
		const open = await placeInvoice('open')
		await placeInvoice('empty')
		await placeLine('of paid', paid.invoice_id, true)
		await placeLine('of open', open.invoice_id)

		const lines = await repositoryOf('rel_line').findMany({
			where: (_fields, { related }) =>
				related.invoice.some((invoice, { eq }) => eq(invoice.status, 'paid')),
		})
		const returning = await repositoryOf('rel_invoice').findMany({
			where: (_fields, { related }) =>
				related.lines.some((line, { eq }) => eq(line.returns_item, true)),
		})
		const without = await repositoryOf('rel_invoice').findMany({
			where: (_fields, { related }) =>
				related.lines.none((line, { eq }) => eq(line.returns_item, true)),
		})

		expect(labels(lines)).toEqual([
			'of paid',
		])
		expect(labels(returning)).toEqual([
			'paid',
		])
		expect(labels(without)).toEqual([
			'empty',
			'open',
		])
	})

	it('read a null key as no related row: some leaves it out, none keeps it', async () => {
		const buyer = await repositoryOf('rel_person').insert({
			label: 'buyer',
		})
		await placeInvoice('bought', {
			buyer_id: buyer.person_id,
		})
		await placeInvoice('counter')

		const invoice = repositoryOf('rel_invoice')

		expect(
			labels(
				await invoice.findMany({
					where: (_fields, { related }) => related.buyer.some(),
				}),
			),
		).toEqual([
			'bought',
		])
		expect(
			labels(
				await invoice.findMany({
					where: (_fields, { related }) => related.buyer.none(),
				}),
			),
		).toEqual([
			'counter',
		])
	})

	it('tell two relations to the same table apart, from both sides', async () => {
		const person = repositoryOf('rel_person')
		const ada = await person.insert({
			label: 'ada',
		})
		const bia = await person.insert({
			label: 'bia',
		})
		await placeInvoice('invoice', {
			approver_id: bia.person_id,
			buyer_id: ada.person_id,
		})

		expect(
			labels(
				await person.findMany({
					where: (_fields, { related }) => related.bought.some(),
				}),
			),
		).toEqual([
			'ada',
		])
		expect(
			labels(
				await person.findMany({
					where: (_fields, { related }) => related.approved.some(),
				}),
			),
		).toEqual([
			'bia',
		])
		expect(
			await repositoryOf('rel_invoice').count({
				where: (_fields, { related }) =>
					related.approver.some((approver, { eq }) =>
						eq(approver.label, 'ada'),
					),
			}),
		).toBe(0)
	})

	it('join by every column of a composite relation, a null in either being no match', async () => {
		const stock = repositoryOf('rel_stock')
		await stock.insertMany([
			{
				label: 'matched',
				organization_id: 'org_a',
				sku: 'bike',
			},
			{
				label: 'other organization',
				organization_id: 'org_b',
				sku: 'bike',
			},
			{
				label: 'no sku',
				organization_id: 'org_a',
				sku: null,
			},
		])
		await repositoryOf('rel_movement').insertMany([
			{
				organization_id: 'org_a',
				sku: 'bike',
			},
			{
				organization_id: 'org_a',
				sku: null,
			},
		])

		expect(
			labels(
				await stock.findMany({
					where: (_fields, { related }) => related.movements.some(),
				}),
			),
		).toEqual([
			'matched',
		])
		expect(
			await repositoryOf('rel_movement').count({
				where: (_fields, { related }) => related.stock.some(),
			}),
		).toBe(1)
	})
})

describe('nesting', () => {
	it('reaches the same table again, the inner callback comparing with the outer row', async () => {
		const seller = await repositoryOf('rel_seller').insert({
			label: 'seller',
			name: 'Escola',
		})
		const other = await repositoryOf('rel_seller').insert({
			label: 'other',
			name: 'Outra',
		})
		await repositoryOf('rel_payout').insertMany([
			{
				label: 'recovered',
				paid_at: new Date('2026-01-01T00:00:00.000Z'),
				seller_id: seller.seller_id,
				status: 'failed',
			},
			{
				label: 'paid',
				paid_at: new Date('2026-01-02T00:00:00.000Z'),
				seller_id: seller.seller_id,
				status: 'paid',
			},
			{
				label: 'still failed',
				paid_at: new Date('2026-01-03T00:00:00.000Z'),
				seller_id: seller.seller_id,
				status: 'failed',
			},
			{
				label: 'failed elsewhere',
				paid_at: new Date('2026-01-01T00:00:00.000Z'),
				seller_id: other.seller_id,
				status: 'failed',
			},
		])

		const payout = repositoryOf('rel_payout')
		// The relational read and the plain count name the outer row apart.
		const found = await payout.findMany({
			where: (fields, { and, eq, related }) =>
				and(
					eq(fields.status, 'failed'),
					related.seller.none((_seller, { related }) =>
						related.payouts.some((after, { and, eq, gt }) =>
							and(eq(after.status, 'paid'), gt(after.paid_at, fields.paid_at)),
						),
					),
				),
		})
		const recovered = await payout.count({
			where: (fields, { and, eq, related }) =>
				and(
					eq(fields.status, 'failed'),
					related.seller.some((_seller, { related }) =>
						related.payouts.some((after, { and, eq, gt }) =>
							and(eq(after.status, 'paid'), gt(after.paid_at, fields.paid_at)),
						),
					),
				),
		})

		expect(labels(found)).toEqual([
			'failed elsewhere',
			'still failed',
		])
		expect(recovered).toBe(1)
	})

	it('walks a table related to itself, both ways', async () => {
		const node = repositoryOf('rel_node')
		const root = await node.insert({
			label: 'root',
		})
		const middle = await node.insert({
			label: 'middle',
			parent_id: root.node_id,
		})
		await node.insert({
			label: 'leaf',
			parent_id: middle.node_id,
		})

		const labelled = async (
			where: NonNullable<Parameters<typeof node.findMany>[0]>['where'],
		) =>
			labels(
				await node.findMany({
					where,
				}),
			)

		expect(
			await labelled((_fields, { related }) => related.children.some()),
		).toEqual([
			'middle',
			'root',
		])
		expect(
			await labelled((_fields, { related }) => related.parent.none()),
		).toEqual([
			'root',
		])
		expect(
			await labelled((_fields, { related }) =>
				related.parent.some((_parent, { related }) => related.parent.some()),
			),
		).toEqual([
			'leaf',
		])
	})
})

describe('removed rows', () => {
	it('count for neither some nor none, at any level, unless asked for', async () => {
		const invoice = repositoryOf('rel_invoice')
		const line = repositoryOf('rel_line')
		const refund = repositoryOf('rel_refund')

		const removedLine = await placeInvoice('line removed')
		const removedRefund = await placeInvoice('refund removed')
		const refunded = await placeInvoice('refunded')

		const first = await placeLine('a', removedLine.invoice_id)
		const second = await placeLine('b', removedRefund.invoice_id)
		const third = await placeLine('c', refunded.invoice_id)

		for (const { line_id } of [
			first,
			second,
			third,
		]) {
			await refund.insert({
				line_id,
				status: 'done',
			})
		}
		await line.softDeleteById(first.line_id)
		await refund.softDeleteMany({
			where: (fields, { eq }) => eq(fields.line_id, second.line_id),
		})

		expect(
			labels(
				await invoice.findMany({
					where: (_fields, { related }) => related.lines.none(),
				}),
			),
		).toEqual([
			'line removed',
		])
		expect(
			labels(
				await invoice.findMany({
					where: (_fields, { related }) =>
						related.lines.some((_line, { related }) => related.refunds.some()),
				}),
			),
		).toEqual([
			'refunded',
		])
		expect(
			await invoice.count({
				where: (_fields, { related }) =>
					related.lines.some(undefined, {
						withDeleted: true,
					}),
			}),
		).toBe(3)
		// Asked for at one level, it is not inherited by the next.
		expect(
			labels(
				await invoice.findMany({
					where: (_fields, { related }) =>
						related.lines.some((_line, { related }) => related.refunds.some(), {
							withDeleted: true,
						}),
				}),
			),
		).toEqual([
			'line removed',
			'refunded',
		])
	})

	it('are not let in by the withDeleted of the read around it', async () => {
		const parent = await repositoryOf('rel_node').insert({
			label: 'parent',
		})
		await repositoryOf('rel_node').insert({
			label: 'child',
			parent_id: parent.node_id,
		})
		await repositoryOf('rel_node').softDeleteById(parent.node_id)

		expect(
			await repositoryOf('rel_node').findMany({
				where: (_fields, { related }) => related.parent.some(),
				withDeleted: true,
			}),
		).toEqual([])
	})
})

describe('where it applies', () => {
	async function placeFive() {
		for (let index = 0; index < 5; index += 1) {
			const invoice = await placeInvoice(`with ${index}`)

			// Two lines each: a join would double the rows, an exists does not.
			await placeLine('a', invoice.invoice_id)
			await placeLine('b', invoice.invoice_id)
			await placeInvoice(`without ${index}`)
		}
	}

	it('pages and counts under the same condition, by page and by cursor', async () => {
		await placeFive()
		const invoice = repositoryOf('rel_invoice')
		const page = await invoice.findPage({
			pagination: {
				limit: 2,
				mode: 'page',
				page: 2,
			},
			where: (_fields, { related }) => related.lines.some(),
		})

		expect(page.meta).toMatchObject({
			total_items: 5,
			total_pages: 3,
		})
		expect(labels(page.data)).toEqual([
			'with 2',
			'with 3',
		])

		const walked: string[] = []
		let cursor: string | undefined

		do {
			const { data, meta } = await invoice.findPage({
				pagination: {
					cursor: cursor
						? {
								direction: 'next',
								value: cursor,
							}
						: undefined,
					limit: 2,
					mode: 'cursor',
				} as never,
				where: (_fields, { related }) => related.lines.some(),
			})

			walked.push(...data.map((row) => row.label))
			cursor = (
				meta as {
					next_cursor?: string
				}
			).next_cursor
		} while (cursor)

		expect(walked).toEqual([
			'with 0',
			'with 1',
			'with 2',
			'with 3',
			'with 4',
		])
		await expect(
			invoice.countBy({
				by: 'status',
				where: (_fields, { related }) => related.lines.some(),
			}),
		).resolves.toEqual({
			by: {
				open: 5,
				paid: 0,
			},
			total: 5,
		})
		await expect(
			invoice.exists({
				where: (_fields, { and, eq, related }) =>
					and(eq(_fields.label, 'without 1'), related.lines.some()),
			}),
		).resolves.toBe(false)
	})

	it('filters the rows of a with relation, correlated with each of them', async () => {
		const invoice = await placeInvoice('invoice')
		const refunded = await placeLine('refunded', invoice.invoice_id)
		await placeLine('kept', invoice.invoice_id)
		await repositoryOf('rel_refund').insert({
			line_id: refunded.line_id,
			status: 'done',
		})

		const [found] = await repositoryOf('rel_invoice').findMany({
			with: {
				lines: {
					where: (_fields, { related }) => related.refunds.some(),
				},
			},
		})

		expect(labels(found?.lines ?? [])).toEqual([
			'refunded',
		])
	})

	it('locks, updates and removes only the rows that match', async () => {
		const line = repositoryOf('rel_line')
		const paid = await placeInvoice('paid', {
			status: 'paid',
		})
		const open = await placeInvoice('open')
		await placeLine('of paid', paid.invoice_id)
		await placeLine('of open', open.invoice_id)

		const locked = await app.get(Service).run(() =>
			line.findMany({
				lock: 'update',
				where: (_fields, { related }) =>
					related.invoice.some((invoice, { eq }) => eq(invoice.status, 'paid')),
			}),
		)
		const updated = await line.updateMany({
			data: {
				label: 'updated',
			},
			where: (_fields, { related }) =>
				related.invoice.some((invoice, { eq }) => eq(invoice.status, 'paid')),
		})
		await line.softDeleteMany({
			where: (_fields, { related }) =>
				related.invoice.some((invoice, { eq }) => eq(invoice.status, 'open')),
		})
		const removed = await repositoryOf('rel_invoice').deleteMany({
			where: (_fields, { related }) => related.lines.none(),
		})

		expect(labels(locked)).toEqual([
			'of paid',
		])
		expect(updated).toHaveLength(1)
		expect(labels(await line.findMany())).toEqual([
			'updated',
		])
		expect(labels(removed)).toEqual([
			'open',
		])
	})

	it('narrows the conflict an upsert updates', async () => {
		const invoice = repositoryOf('rel_invoice')
		const placed = await placeInvoice('placed')
		const upsert = () =>
			invoice.upsert({
				data: {
					invoice_id: placed.invoice_id,
					label: 'upserted',
					status: 'paid',
				},
				target: [
					'invoice_id',
				],
				where: (_fields, { related }) => related.lines.some(),
			})

		await expect(upsert()).rejects.toThrow()
		await placeLine('line', placed.invoice_id)
		await expect(upsert()).resolves.toMatchObject({
			label: 'upserted',
		})
	})

	it('serves a readers filter; the readers of the related table do not apply', async () => {
		const place = (label: string) =>
			repositoryOf('rel_seller').insert({
				label,
				name: label,
			})
		const paid = await place('paid')
		const unpaid = await place('unpaid')
		const document = repositoryOf('rel_document')

		for (const { seller_id } of [
			paid,
			unpaid,
		]) {
			await document.insert(
				{
					organization_id: 'org_b',
					seller_id,
				},
				{
					unscoped: true,
				},
			)
		}
		await repositoryOf('rel_payout').insert({
			label: 'payout',
			paid_at: new Date(),
			seller_id: paid.seller_id,
			status: 'paid',
		})
		const reader = {
			kind: 'public',
		} as const

		expect(
			(
				await document.findMany({
					reader,
				})
			).map((row) => row.seller_id),
		).toEqual([
			paid.seller_id,
		])
		await expect(
			document.count({
				reader,
			}),
		).resolves.toBe(1)
		// No reader on the call, and none asked for: only whether a document
		// exists is answered, whoever may read it.
		await expect(
			repositoryOf('rel_seller').count({
				where: (_fields, { related }) => related.documents.some(),
			}),
		).resolves.toBe(2)
	})

	it('reads an i18n field of the related table in the locale of the operation', async () => {
		const seller = await repositoryOf('rel_seller').insert({
			label: 'seller',
			name: 'Escola',
		})
		await pool.query(
			`update rel_seller set name = name || '{"en": "School"}', name_source_locale = 'pt-br'`,
		)
		await repositoryOf('rel_payout').insert({
			label: 'payout',
			paid_at: new Date(),
			seller_id: seller.seller_id,
			status: 'paid',
		})
		const named = (name: string) =>
			repositoryOf('rel_payout').count({
				where: (_fields, { related }) =>
					related.seller.some((seller, { eq }) => eq(seller.name, name)),
			})

		await expect(runInLocale('en', () => named('School'))).resolves.toBe(1)
		await expect(runInLocale('en', () => named('Escola'))).resolves.toBe(0)
		await expect(named('Escola')).resolves.toBe(1)
	})
})

describe('sql over another table', () => {
	const tablesOf = () =>
		tables as unknown as Record<string, Record<string, Column>>

	const placeTwo = async () => {
		const paid = await placeInvoice('paid')
		const open = await placeInvoice('open')

		await placeLine('b', paid.invoice_id, true)
		await placeLine('a', open.invoice_id)
	}

	it('keeps a column on the table it names, in where and in orderBy', async () => {
		const { rel_line: line } = tablesOf()

		await placeTwo()

		const lineOf = (invoice_id: unknown) =>
			sql`(select ${line?.label} from ${line} where ${line?.invoice_id} = ${invoice_id})`
		const found = await repositoryOf('rel_invoice').findMany({
			where: (fields) =>
				sql`exists (select 1 from ${line} where ${line?.invoice_id} = ${fields.invoice_id} and ${line?.returns_item})`,
		})
		const ordered = await repositoryOf('rel_invoice').findMany({
			orderBy: (fields) => [
				lineOf(fields.invoice_id),
			],
		})

		expect(labels(found)).toEqual([
			'paid',
		])
		expect(ordered.map((row) => row.label)).toEqual([
			'open',
			'paid',
		])
	})

	it('compares a table with an alias of itself, and still takes its bare columns for the row read', async () => {
		const invoice = tables.rel_invoice as unknown as PgTable &
			Record<string, Column>
		const previous = alias(invoice, 'previous') as unknown as Record<
			string,
			Column
		>

		await placeInvoice('first', {
			duration_minutes: 1,
		})
		await placeInvoice('second', {
			duration_minutes: 2,
		})

		const found = await repositoryOf('rel_invoice').findMany({
			where: () =>
				sql`exists (select 1 from ${invoice} as "previous" where ${previous.duration_minutes} < ${invoice.duration_minutes})`,
		})

		expect(labels(found)).toEqual([
			'second',
		])
	})

	it('holds in the relations of a with', async () => {
		const { rel_refund: refund } = tablesOf()

		await placeTwo()

		const [line] = await repositoryOf('rel_line').findMany({
			where: (fields, { eq }) => eq(fields.label, 'b'),
		})
		await repositoryOf('rel_refund').insert({
			line_id: line?.line_id as `inl_${string}`,
			status: 'paid',
		})

		const invoices = await repositoryOf('rel_invoice').findMany({
			with: {
				lines: {
					where: (fields) =>
						sql`exists (select 1 from ${refund} where ${refund?.line_id} = ${fields.line_id})`,
				},
			},
		})

		expect(invoices.flatMap((invoice) => labels(invoice.lines))).toEqual([
			'b',
		])
	})
})

describe('never', () => {
	it('matches nothing, everything negated, and adds nothing to an or', async () => {
		await placeInvoice('a')
		await placeInvoice('b')
		const invoice = repositoryOf('rel_invoice')

		await expect(
			invoice.findMany({
				where: (_fields, { never }) => never(),
			}),
		).resolves.toEqual([])
		await expect(
			invoice.count({
				where: (_fields, { never, not }) => not(never()),
			}),
		).resolves.toBe(2)
		await expect(
			invoice.count({
				where: (fields, { eq, never, or }) =>
					or(never(), eq(fields.label, 'a')),
			}),
		).resolves.toBe(1)
		// A condition, not a missing one: the write runs and reaches nothing.
		await expect(
			invoice.deleteMany({
				where: (_fields, { never }) => never(),
			}),
		).resolves.toEqual([])
	})
})

describe('addMinutes', () => {
	const now = new Date('2026-12-24T15:00:00.000Z')
	const minutesBefore = (minutes: number) =>
		new Date(now.getTime() - minutes * 60_000)

	it('moves a timestamp by a column, null minutes as 0, whatever the zone of the process', async () => {
		await placeInvoice('past', {
			due_at: minutesBefore(31),
			tolerance_minutes: '30',
		})
		await placeInvoice('within', {
			due_at: minutesBefore(29),
			tolerance_minutes: '30',
		})
		await placeInvoice('past, no tolerance', {
			due_at: minutesBefore(1),
		})
		await placeInvoice('no date', {
			tolerance_minutes: '30',
		})

		const late = await repositoryOf('rel_invoice').findMany({
			where: (fields, { addMinutes, lt }) =>
				lt(addMinutes(fields.due_at, fields.tolerance_minutes), now),
		})

		expect(labels(late)).toEqual([
			'past',
			'past, no tolerance',
		])
	})

	it('chains: the start, plus its duration, plus 24 hours', async () => {
		const day = 24 * 60
		await placeInvoice('over', {
			duration_minutes: 90,
			starts_at: minutesBefore(day + 91),
		})
		await placeInvoice('running', {
			duration_minutes: 90,
			starts_at: minutesBefore(day + 89),
		})

		const invoice = repositoryOf('rel_invoice')

		expect(
			labels(
				await invoice.findMany({
					where: (fields, { addMinutes, gt }) =>
						gt(
							addMinutes(
								addMinutes(fields.starts_at, fields.duration_minutes),
								day,
							),
							now,
						),
				}),
			),
		).toEqual([
			'running',
		])
		await expect(
			invoice.count({
				where: (fields, { addMinutes, gt }) =>
					gt(
						addMinutes(
							addMinutes(fields.starts_at, fields.duration_minutes),
							day,
						),
						now,
					),
			}),
		).resolves.toBe(1)
	})

	it('compares a string column with a Date, and with another column', async () => {
		await placeInvoice('late', {
			due_at: now,
			due_text: '2026-12-24 14:29:00',
		})

		const invoice = repositoryOf('rel_invoice')

		await expect(
			invoice.count({
				where: (fields, { addMinutes, lt }) =>
					lt(addMinutes(fields.due_text, 30), now),
			}),
		).resolves.toBe(1)
		await expect(
			invoice.count({
				where: (fields, { addMinutes, gte }) =>
					gte(addMinutes(fields.due_text, 31), fields.due_at),
			}),
		).resolves.toBe(1)
		await expect(
			invoice.count({
				where: (fields, { addMinutes, gte }) =>
					gte(addMinutes(fields.due_text, 30.5), fields.due_at),
			}),
		).resolves.toBe(0)
	})
})

describe('the plan', () => {
	it('is the one of the exists written by hand, over the index', async () => {
		await pool.query(`
			insert into rel_invoice (invoice_id, label, status)
				select 'inv_' || n, 'n' || n, 'open' from generate_series(1, 20000) n;
			insert into rel_line (line_id, invoice_id, label, returns_item)
				select 'inl_' || n, 'inv_' || (n % 20000 + 1), 'n', n % 10 = 0
				from generate_series(1, 60000) n;
			analyze rel_invoice; analyze rel_line;
		`)
		const statements: {
			params: unknown[]
			text: string
		}[] = []
		const database = drizzle(pool, {
			casing: 'snake_case',
			logger: {
				logQuery: (text, params) => {
					statements.push({
						params,
						text,
					})
				},
			},
			schema: {
				...tables,
				...(databaseRelations(tables as never, {
					relations: drizzleRelations,
				}) as unknown as Record<string, never>),
			},
		})
		const invoice = new TableRepository(
			() => database,
			'rel_invoice',
			tables.rel_invoice as never,
			{},
			databaseTables as never,
		) as unknown as RepositoryFor<Registry, Tables, 'rel_invoice'>
		const invoiceId = 'inv_42' as ReturnType<typeof generateId<'inv'>>

		await invoice.findMany({
			where: (fields, { and, eq, related }) =>
				and(
					eq(fields.invoice_id, invoiceId),
					related.lines.some((line, { eq }) => eq(line.returns_item, true)),
				),
		})
		await invoice.findMany({
			where: (fields, { and, eq, sql }) =>
				and(
					eq(fields.invoice_id, invoiceId),
					sql`exists (select 1 from rel_line as "__related_1" where "__related_1".invoice_id = ${fields.invoice_id} and "__related_1".deleted_at is null and "__related_1".is_test = ${false} and "__related_1".returns_item = ${true})`,
				),
		})
		// The whole table too, where the planner picks a join of its own.
		await invoice.count({
			where: (_fields, { related }) =>
				related.lines.some((line, { eq }) => eq(line.returns_item, true)),
		})
		await invoice.count({
			where: (fields, { sql }) =>
				sql`exists (select 1 from rel_line as "__related_1" where "__related_1".invoice_id = ${fields.invoice_id} and "__related_1".deleted_at is null and "__related_1".is_test = ${false} and "__related_1".returns_item = ${true})`,
		})

		const plans: string[] = []

		for (const { params, text } of statements) {
			const { rows } = await pool.query(`explain ${text}`, params)

			plans.push(rows.map((row) => row['QUERY PLAN']).join('\n'))
		}

		expect(plans).toHaveLength(4)
		expect(plans[0]).toBe(plans[1])
		expect(plans[0]).toContain('rel_line_invoice_index')
		expect(plans[2]).toBe(plans[3])
	})
})
