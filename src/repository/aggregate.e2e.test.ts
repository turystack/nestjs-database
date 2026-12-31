import { Injectable } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import { PublisherService } from '@turystack/nestjs-events/publisher'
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

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { runInLocale } from '@/i18n/i18n.locale.js'
import { defineReaders } from '@/repository/table-readers.js'
import type { TableRepository } from '@/repository/table-repository.js'
import { runInTest } from '@/testing/run-in-test.js'
import { schemaStatements } from '@/testing/schema-statements.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	agg_document: schema.table({
		document_id: schema.id('doc'),
		organization_id: schema.text().notNull(),
	}),
	agg_invoice: schema.table({
		amount: schema.numeric().notNull(),
		deleted_at: schema.timestamp(),
		invoice_id: schema.id('inv'),
		label: schema.text().notNull(),
		opened_at: schema.timestamp(),
		organization_id: schema.text().notNull(),
		origin: schema.text(),
		paid_at: schema.timestamp({
			withTimezone: true,
		}),
		points: schema.bigint({
			mode: 'bigint',
		}),
		rate: schema.doublePrecision(),
		rating: schema.integer(),
		steps: schema.bigint({
			mode: 'number',
		}),
		weight: schema.numeric({
			mode: 'number',
		}),
	}),
	agg_line: schema.table({
		invoice_id: schema.idRef('inv').notNull(),
		line_id: schema.id('inl'),
	}),
	agg_school: schema.table({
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
		school_id: schema.id('sch'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		invoiceRelations: relations(tables.agg_invoice, ({ many }) => ({
			lines: many(tables.agg_line),
		})),
		lineRelations: relations(tables.agg_line, ({ one }) => ({
			invoice: one(tables.agg_invoice, {
				fields: [
					tables.agg_line.invoice_id,
				],
				references: [
					tables.agg_invoice.invoice_id,
				],
			}),
		})),
	}),
)

const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

const databaseTables = defineDatabaseTables(databaseSchema, {
	agg_document: {
		readers: defineReaders(tables.agg_document, {
			system: () => undefined,
			team: (fields, reader, { eq }) =>
				eq(fields.organization_id, reader.organization_id),
		}),
	},
	agg_invoice: {
		softDelete: 'deleted_at',
	},
})

type Registry = InferDatabaseConfig<
	ReturnType<typeof databaseSchema>,
	ReturnType<typeof databaseRelations>
>
type Tables = InferDatabaseTables<typeof databaseTables>
type Name = keyof Registry['schema'] & string

const TABLE_NAMES = Object.keys(tables)

@Injectable()
class Service {
	constructor(
		@InjectRepository('agg_document') readonly agg_document: TableRepository,
		@InjectRepository('agg_invoice') readonly agg_invoice: TableRepository,
		@InjectRepository('agg_line') readonly agg_line: TableRepository,
		@InjectRepository('agg_school') readonly agg_school: TableRepository,
	) {}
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

type InvoiceData = Partial<
	Omit<Registry['schema']['agg_invoice']['$inferInsert'], 'is_test'>
>

const placeInvoice = (organization_id: string, data: InvoiceData = {}) =>
	repositoryOf('agg_invoice').insert({
		amount: '0',
		label: 'invoice',
		organization_id,
		...data,
	})

describe('aggregate on a real server', () => {
	it('counts, averages and finds the last per id, a NULL group and NULL measures included', async () => {
		await placeInvoice('org_1', {
			origin: 'site',
			paid_at: new Date('2026-01-01T10:00:00.123Z'),
			rating: 5,
		})
		await placeInvoice('org_1', {
			origin: 'site',
			paid_at: new Date('2026-01-03T10:00:00.456Z'),
			rating: 4,
		})
		await placeInvoice('org_2', {
			origin: null,
		})

		const invoice = repositoryOf('agg_invoice')

		await expect(
			invoice.aggregate({
				avg: [
					'rating',
				],
				by: [
					'organization_id',
				],
				count: true,
				max: [
					'paid_at',
				],
				min: [
					'rating',
					'label',
				],
			}),
		).resolves.toEqual([
			{
				avg: {
					rating: 4.5,
				},
				by: {
					organization_id: 'org_1',
				},
				count: 2,
				max: {
					paid_at: new Date('2026-01-03T10:00:00.456Z'),
				},
				min: {
					label: 'invoice',
					rating: 4,
				},
			},
			{
				avg: {
					rating: null,
				},
				by: {
					organization_id: 'org_2',
				},
				count: 1,
				max: {
					paid_at: null,
				},
				min: {
					label: 'invoice',
					rating: null,
				},
			},
		])
		await expect(
			invoice.aggregate({
				by: [
					'origin',
				],
				count: true,
			}),
		).resolves.toEqual([
			{
				by: {
					origin: 'site',
				},
				count: 2,
			},
			{
				by: {
					origin: null,
				},
				count: 1,
			},
		])
	})

	it('sums per day of the time zone and origin, with and without a zone in the column', async () => {
		// 23:30 of the 1st and 00:30 of the 2nd in São Paulo (UTC-3).
		const lateFirst = new Date('2026-01-02T02:30:00.000Z')
		const earlySecond = new Date('2026-01-02T03:30:00.000Z')

		for (const [amount, origin, at] of [
			[
				'10.10',
				'site',
				lateFirst,
			],
			[
				'0.20',
				'site',
				lateFirst,
			],
			[
				'5',
				'app',
				lateFirst,
			],
			[
				'7.77',
				'site',
				earlySecond,
			],
		] as const) {
			await placeInvoice('org_1', {
				amount,
				opened_at: at,
				origin,
				paid_at: at,
			})
		}

		await placeInvoice('org_1', {
			amount: '99',
		})

		const invoice = repositoryOf('agg_invoice')
		const expected = [
			[
				'2026-01-01',
				'app',
				'5',
			],
			[
				'2026-01-01',
				'site',
				'10.30',
			],
			[
				'2026-01-02',
				'site',
				'7.77',
			],
			[
				null,
				null,
				'99',
			],
		]

		for (const column of [
			'paid_at',
			'opened_at',
		] as const) {
			const rows = await invoice.aggregate({
				by: {
					day: {
						column,
						unit: 'day',
					},
					origin: 'origin',
				},
				sum: [
					'amount',
				],
				timeZone: 'America/Sao_Paulo',
			})

			expect(
				rows.map(({ by, sum }) => [
					by.day,
					by.origin,
					sum.amount,
				]),
			).toEqual(expected)
		}

		// The days are the filter's days too.
		await expect(
			invoice.aggregate({
				count: true,
				filter: {
					paid_at: {
						operator: 'equal',
						value: {
							date: '2026-01-01',
							kind: 'date',
						},
					},
				},
				timeZone: 'America/Sao_Paulo',
			}),
		).resolves.toEqual([
			{
				count: 3,
			},
		])
	})

	it('starts a week on Monday, a month and a year on their first day, across a clock change', async () => {
		// New York leaves daylight time on 2026-11-01 at 06:00Z.
		await placeInvoice('org_1', {
			paid_at: new Date('2026-11-01T03:59:00.000Z'),
		})
		await placeInvoice('org_1', {
			paid_at: new Date('2026-11-02T04:59:00.000Z'),
		})

		await expect(
			repositoryOf('agg_invoice').aggregate({
				by: {
					day: {
						column: 'paid_at',
						unit: 'day',
					},
					month: {
						column: 'paid_at',
						unit: 'month',
					},
					week: {
						column: 'paid_at',
						unit: 'week',
					},
					year: {
						column: 'paid_at',
						unit: 'year',
					},
				},
				timeZone: 'America/New_York',
			}),
		).resolves.toEqual([
			{
				by: {
					day: '2026-10-31',
					month: '2026-10-01',
					week: '2026-10-26',
					year: '2026-01-01',
				},
			},
			{
				by: {
					day: '2026-11-01',
					month: '2026-11-01',
					week: '2026-10-26',
					year: '2026-01-01',
				},
			},
		])
	})

	it('sums each column in its own type, and nothing to zero', async () => {
		const invoice = repositoryOf('agg_invoice')
		const sum = [
			'amount',
			'points',
			'rate',
			'rating',
			'steps',
			'weight',
		] as const

		await expect(
			invoice.aggregate({
				count: true,
				max: [
					'paid_at',
				],
				sum,
			}),
		).resolves.toEqual([
			{
				count: 0,
				max: {
					paid_at: null,
				},
				sum: {
					amount: '0',
					points: 0n,
					rate: 0,
					rating: 0,
					steps: 0,
					weight: 0,
				},
			},
		])

		for (let index = 0; index < 2; index += 1) {
			await placeInvoice('org_1', {
				amount: '9007199254740993.01',
				points: 9_007_199_254_740_993n,
				rate: 0.25,
				rating: 2_000_000_000,
				steps: 3_000_000_000,
				weight: 1.5,
			})
		}

		const [total] = await invoice.aggregate({
			sum,
		})

		expect(total.sum).toEqual({
			amount: '18014398509481986.02',
			points: 18_014_398_509_481_986n,
			rate: 0.5,
			rating: 4_000_000_000,
			steps: 6_000_000_000,
			weight: 3,
		})
	})

	it('answers the largest groups first, conditional counts and related rows included', async () => {
		for (const [organization, invoices, withLine] of [
			[
				'org_1',
				1,
				1,
			],
			[
				'org_2',
				3,
				2,
			],
			[
				'org_3',
				3,
				0,
			],
			[
				'org_4',
				2,
				2,
			],
		] as const) {
			for (let index = 0; index < invoices; index += 1) {
				const { invoice_id } = await placeInvoice(organization, {
					rating: index,
				})

				// Two lines each: a join would double the rows.
				for (let line = 0; line < 2 && index < withLine; line += 1) {
					await repositoryOf('agg_line').insert({
						invoice_id,
					})
				}
			}
		}

		const invoice = repositoryOf('agg_invoice')

		await expect(
			invoice.aggregate({
				by: [
					'organization_id',
				],
				count: {
					all: true,
					rated: (fields, { gt }) => gt(fields.rating, 0),
					with_line: (_fields, { related }) => related.lines.some(),
				},
				limit: 3,
				sort: [
					{
						direction: 'desc',
						field: 'count.all',
					},
				],
			}),
		).resolves.toEqual([
			{
				by: {
					organization_id: 'org_2',
				},
				count: {
					all: 3,
					rated: 2,
					with_line: 2,
				},
			},
			{
				by: {
					organization_id: 'org_3',
				},
				count: {
					all: 3,
					rated: 2,
					with_line: 0,
				},
			},
			{
				by: {
					organization_id: 'org_4',
				},
				count: {
					all: 2,
					rated: 1,
					with_line: 2,
				},
			},
		])
		await expect(
			invoice.aggregate({
				count: true,
				where: (_fields, { related }) => related.lines.some(),
			}),
		).resolves.toEqual([
			{
				count: 5,
			},
		])
	})

	it('counts what count and findPage count: scope, filter, search, removed rows', async () => {
		const removed = await placeInvoice('org_1', {
			label: 'João',
		})
		await placeInvoice('org_1', {
			label: 'João',
		})
		await placeInvoice('org_1', {
			label: 'Ana',
		})
		await placeInvoice('org_2', {
			label: 'João',
		})
		const invoice = repositoryOf('agg_invoice')

		await invoice.softDeleteById(removed.invoice_id)

		const list = {
			search: {
				fields: [
					'label',
				],
				mode: 'contains',
				term: 'joao',
			},
			where: {
				organization_id: 'org_1',
			},
		} as const
		const page = await invoice.findPage({
			...list,
			pagination: {
				limit: 10,
				mode: 'page',
				page: 1,
			},
		})

		await expect(
			invoice.aggregate({
				...list,
				count: true,
			}),
		).resolves.toEqual([
			{
				count: page.data.length,
			},
		])
		await expect(
			invoice.aggregate({
				...list,
				count: true,
				withDeleted: true,
			}),
		).resolves.toEqual([
			{
				count: 2,
			},
		])
	})

	it('leaves the test rows out, unless inside a test', async () => {
		await placeInvoice('org_1')
		await runInTest(() => placeInvoice('org_1'))

		const count = () =>
			repositoryOf('agg_invoice').aggregate({
				by: [
					'organization_id',
				],
				count: true,
			})

		expect((await count())[0]?.count).toBe(1)
		expect((await runInTest(count))[0]?.count).toBe(2)
	})

	it('groups only the rows the reader sees, and refuses a call without one', async () => {
		const document = repositoryOf('agg_document')

		for (const organization_id of [
			'org_1',
			'org_1',
			'org_2',
		]) {
			await document.insert(
				{
					organization_id,
				},
				{
					unscoped: true,
				},
			)
		}

		await expect(
			document.aggregate({
				by: [
					'organization_id',
				],
				count: true,
				reader: {
					kind: 'team',
					organization_id: 'org_1',
				},
				// A caller's `or` stays inside the reader's filter.
				where: (_fields, { sql }) => sql`false or true`,
			}),
		).resolves.toEqual([
			{
				by: {
					organization_id: 'org_1',
				},
				count: 2,
			},
		])
		await expect(
			document.aggregate({
				count: true,
			}),
		).rejects.toThrow('aggregate on "agg_document" needs a reader')
	})

	it('groups a translated field by its text in the reader’s locale', async () => {
		await runInLocale('pt-br', () =>
			repositoryOf('agg_school').insert({
				name: 'Escola',
			}),
		)

		await expect(
			runInLocale('pt-br', () =>
				repositoryOf('agg_school').aggregate({
					by: [
						'name',
					],
					count: true,
				}),
			),
		).resolves.toEqual([
			{
				by: {
					name: 'Escola',
				},
				count: 1,
			},
		])
	})
})
