import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { TrackedEntity } from '@turystack/entity'
import { generateId } from '@turystack/fields/id'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { type Column, type SQL, sql } from 'drizzle-orm'
import {
	alias,
	getTableConfig,
	PgDialect,
	type PgTable,
} from 'drizzle-orm/pg-core'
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
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { getRepositoryToken, InjectRepository } from '@/inject-repository.js'
import { Transactional } from '@/transactional.js'

import {
	advisoryLock,
	tryAdvisoryLock,
} from '@/drizzle/advisory-lock.drizzle.js'
import { ID_SQL_TYPE } from '@/drizzle/id.column.drizzle.js'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { runInLocale } from '@/i18n/i18n.locale.js'
import { defineReaders } from '@/repository/table-readers.js'
import { RecordNotFoundError } from '@/repository/table-repository.errors.js'
import type { TableRepository } from '@/repository/table-repository.js'
import type { WhereOperators } from '@/repository/table-repository.types.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

// Table names of their own: the e2e files share one database, one at a time.
const databaseSchema = defineDatabaseSchema((schema) => ({
	rdr_buyer: schema.table({
		buyer_id: schema.id('buy'),
		name: schema.text('name').notNull(),
	}),
	rdr_invoice: schema.table({
		buyer_id: schema.text('buyer_id'),
		buyer_user_id: schema.text('buyer_user_id').notNull(),
		invoice_id: schema.id('inv'),
		seller_organization_id: schema.text('seller_organization_id').notNull(),
		status: schema.text('status').notNull(),
	}),
	rdr_node: schema.table({
		name: schema.text('name').notNull(),
		node_id: schema.id('nod'),
		organization_id: schema.text('organization_id').notNull(),
		parent_id: schema.text('parent_id'),
	}),
	rdr_partner: schema.table({
		deleted_at: schema.timestamp('deleted_at'),
		name: schema.text('name').notNull(),
		organization_id: schema.text('organization_id').notNull(),
		partner_id: schema.id('ptn'),
		status: schema
			.text('status', {
				enum: [
					'draft',
					'published',
				],
			})
			.notNull(),
	}),
	rdr_partner_member: schema.table({
		partner_id: schema.text('partner_id').notNull(),
		partner_member_id: schema.id('pmb'),
		user_id: schema.text('user_id').notNull(),
	}),
	rdr_school: schema.table({
		name: schema
			.i18nText([
				'pt-br',
				'en',
			])
			.notNull(),
		school_id: schema.id('sch'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		buyerRelations: relations(tables.rdr_buyer, ({ many }) => ({
			invoices: many(tables.rdr_invoice),
		})),
		invoiceRelations: relations(tables.rdr_invoice, ({ one }) => ({
			buyer: one(tables.rdr_buyer, {
				fields: [
					tables.rdr_invoice.buyer_id,
				],
				references: [
					tables.rdr_buyer.buyer_id,
				],
			}),
		})),
		memberRelations: relations(tables.rdr_partner_member, ({ one }) => ({
			partner: one(tables.rdr_partner, {
				fields: [
					tables.rdr_partner_member.partner_id,
				],
				references: [
					tables.rdr_partner.partner_id,
				],
			}),
		})),
		partnerRelations: relations(tables.rdr_partner, ({ many }) => ({
			members: many(tables.rdr_partner_member),
		})),
	}),
)

// What an app declares in its database package, next to the schema.
const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

const partnerReaders = defineReaders(tables.rdr_partner, {
	operator: () => undefined,
	// Published, and with at least one member: a rule that reads another table.
	public: (fields, _reader, { and, eq, exists, sql }) =>
		and(
			eq(fields.status, 'published'),
			exists(
				sql`(select 1 from ${tables.rdr_partner_member} where ${tables.rdr_partner_member.partner_id} = ${fields.partner_id})`,
			),
		),
	system: () => undefined,
	team: (fields, reader, { eq }) =>
		eq(fields.organization_id, reader.organization_id),
})

const invoiceReaders = defineReaders(tables.rdr_invoice, {
	operator: () => undefined,
	person: (fields, reader, { eq }) => eq(fields.buyer_user_id, reader.user_id),
	team: (fields, reader, { eq }) =>
		eq(fields.seller_organization_id, reader.organization_id),
})

// A rule over the table itself: the subquery takes an alias, or its columns
// would name the outer row (`"rdr_node"` inside is the inner table).
const parent = alias(tables.rdr_node, 'parent')
const nodeReaders = defineReaders(tables.rdr_node, {
	team: (fields, reader, { and, eq, exists, sql }) =>
		and(
			eq(fields.organization_id, reader.organization_id),
			exists(
				sql`(select 1 from ${tables.rdr_node} as ${sql.raw('"parent"')} where ${parent.node_id} = ${fields.parent_id} and ${parent.organization_id} = ${reader.organization_id})`,
			),
		),
})

// An i18n field in a filter is its column in the reader's locale.
const schoolReaders = defineReaders(tables.rdr_school, {
	public: (fields, _reader, { eq }) => eq(fields.name, 'Escola aberta'),
})

const ORG_A = {
	kind: 'team',
	organization_id: 'org_a',
} as const
const ORG_B = {
	kind: 'team',
	organization_id: 'org_b',
} as const

type Row = Record<string, unknown>

/** A partner as the domain holds it, so `update(entity)` has one to write back. */
class PartnerEntity extends TrackedEntity {
	deleted_at: Date | null
	name: string
	organization_id: string
	partner_id: string
	status: string

	constructor(row: Row) {
		super()
		this.deleted_at = row.deleted_at as Date | null
		this.name = row.name as string
		this.organization_id = row.organization_id as string
		this.partner_id = row.partner_id as string
		this.status = row.status as string
	}
}

@Injectable()
class Service {
	constructor(
		@InjectRepository('rdr_invoice') readonly invoice: TableRepository,
		@InjectRepository('rdr_partner') readonly partner: TableRepository,
		@InjectRepository('rdr_partner_member')
		readonly member: TableRepository,
		@InjectRepository('rdr_buyer') readonly buyer: TableRepository,
		@InjectRepository('rdr_school') readonly school: TableRepository,
		@InjectRepository('rdr_node') readonly node: TableRepository,
	) {}

	/** Locks what `reader` sees of the partners, then waits for `hold`. */
	@Transactional()
	async lockPartners(
		reader: unknown,
		hold: Promise<void>,
		locked: (rows: Row[]) => void,
	): Promise<void> {
		const rows = (await this.partner.findMany({
			lock: 'update',
			reader,
		})) as Row[]

		locked(rows)
		await hold
	}

	/** Takes the advisory lock, reports it, holds it until `hold`. */
	@Transactional()
	async underAdvisoryLock(
		key: string,
		hold: Promise<void>,
		locked: () => void,
	): Promise<void> {
		await advisoryLock('rdr_slot', key)
		locked()
		await hold
	}

	/**
	 * Inside one transaction: an insert org_a may read, then one it may not.
	 * The second is refused in its savepoint; the caller catches it and the
	 * transaction commits the first.
	 */
	@Transactional()
	async insertOwnThenForeign(): Promise<string> {
		await this.invoice.insert(
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_a',
				status: 'kept',
			},
			{
				reader: ORG_A,
			},
		)

		try {
			await this.invoice.insert(
				{
					buyer_user_id: 'usr_1',
					seller_organization_id: 'org_b',
					status: 'foreign',
				},
				{
					reader: ORG_A,
				},
			)
		} catch (error) {
			return (error as Error).message
		}

		return 'not refused'
	}

	@Transactional()
	tryLock(key: string): Promise<boolean> {
		return tryAdvisoryLock('rdr_slot', key)
	}
}

let service: Service
let partner: TableRepository
let invoice: TableRepository
let member: TableRepository
let buyer: TableRepository
let school: TableRepository
let node: TableRepository

/** The DDL the schema declares, generated columns included (see i18n.e2e). */
function ddlFor(table: PgTable): string {
	const dialect = new PgDialect()
	const columns = getTableConfig(table).columns.map((column) => {
		const generated = (
			column as Column & {
				generated?: {
					as: SQL
				}
			}
		).generated

		return [
			`"${column.name}"`,
			column.getSQLType(),
			generated
				? `GENERATED ALWAYS AS (${dialect.sqlToQuery(generated.as).sql}) STORED`
				: '',
			column.primary ? 'PRIMARY KEY' : '',
			column.notNull && !column.primary ? 'NOT NULL' : '',
			column.default !== undefined
				? `DEFAULT ${JSON.stringify(column.default)}`
				: '',
		].join(' ')
	})

	return `CREATE TABLE "${getTableConfig(table).name}" (${columns.join(', ')})`
}

async function query(text: string): Promise<void> {
	const { Client } = await import('pg')
	const client = new Client({
		connectionString: URL,
	})

	await client.connect()
	await client.query(text)
	await client.end()
}

beforeAll(async () => {
	await query(
		'DROP TABLE IF EXISTS rdr_invoice, rdr_partner, rdr_partner_member, rdr_buyer, rdr_school, rdr_node',
	)
	await query(ddlFor(tables.rdr_school as unknown as PgTable))
	await query(`
		CREATE TABLE rdr_node (
			node_id ${ID_SQL_TYPE} PRIMARY KEY,
			name text NOT NULL,
			organization_id text NOT NULL,
			parent_id text,
			is_test boolean NOT NULL DEFAULT false
		);
		CREATE TABLE rdr_buyer (
			buyer_id ${ID_SQL_TYPE} PRIMARY KEY,
			name text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		);
		CREATE TABLE rdr_invoice (
			invoice_id ${ID_SQL_TYPE} PRIMARY KEY,
			buyer_id text,
			buyer_user_id text NOT NULL,
			seller_organization_id text NOT NULL,
			status text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		);
		CREATE TABLE rdr_partner (
			partner_id ${ID_SQL_TYPE} PRIMARY KEY,
			deleted_at timestamp,
			name text NOT NULL,
			organization_id text NOT NULL,
			status text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		);
		CREATE TABLE rdr_partner_member (
			partner_member_id ${ID_SQL_TYPE} PRIMARY KEY,
			partner_id text NOT NULL,
			user_id text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		);
	`)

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
						rdr_invoice: {
							readers: invoiceReaders,
						},
						rdr_node: {
							readers: nodeReaders,
						},
						rdr_partner: {
							entity: PartnerEntity,
							readers: partnerReaders,
							softDelete: 'deleted_at',
						},
						rdr_school: {
							readers: schoolReaders,
						},
					},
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

	service = moduleRef.get(Service)
	partner = service.partner
	invoice = service.invoice
	member = service.member
	buyer = service.buyer
	school = service.school
	node = service.node
})

beforeEach(async () => {
	await query(
		'TRUNCATE rdr_invoice, rdr_partner, rdr_partner_member, rdr_buyer, rdr_school, rdr_node',
	)
})

afterAll(async () => {
	await query(
		'DROP TABLE IF EXISTS rdr_invoice, rdr_partner, rdr_partner_member, rdr_buyer, rdr_school, rdr_node',
	)
})

/**
 * Seeds a row as a fixture does: on a table with readers an insert takes a
 * reader, or says it is unscoped.
 */
const seed = (repository: TableRepository, data: Row) =>
	repository.insert(data, {
		unscoped: true,
	})
const seedMany = (repository: TableRepository, rows: Row[]) =>
	repository.insertMany(rows, {
		unscoped: true,
	})

/** Inserts a partner as a seed does. */
async function placePartner(
	name: string,
	organization_id: string,
	status = 'published',
	members = 1,
	/** When its id says it was made: ids of one millisecond have no set order. */
	made_at?: number,
): Promise<string> {
	const placed = (await seed(partner, {
		...(made_at !== undefined && {
			partner_id: generateId('ptn', {
				now: made_at,
			}),
		}),
		name,
		organization_id,
		status,
	})) as Row

	for (let index = 0; index < members; index += 1) {
		await member.insert({
			partner_id: placed.partner_id,
			user_id: `usr_${name}_${index}`,
		})
	}

	return placed.partner_id as string
}

const MADE_AT = Date.parse('2026-01-01T00:00:00.000Z')

const names = (rows: unknown) =>
	(rows as Row[]).map((row) => row.name as string).sort()

describe('readers against a real Postgres', () => {
	it('filters by each kind: team, public with an exists, operator and system', async () => {
		await placePartner('a1', 'org_a')
		await placePartner('a2', 'org_a', 'draft')
		await placePartner('b1', 'org_b')
		await placePartner('b2', 'org_b', 'published', 0)

		expect(
			names(
				await partner.findMany({
					reader: ORG_A,
				}),
			),
		).toEqual([
			'a1',
			'a2',
		])
		expect(
			names(
				await partner.findMany({
					reader: {
						kind: 'public',
					},
				}),
			),
		).toEqual([
			'a1',
			'b1',
		])
		expect(
			await partner.count({
				reader: {
					kind: 'operator',
				},
			}),
		).toBe(4)
		expect(
			await partner.count({
				reader: {
					kind: 'system',
				},
			}),
		).toBe(4)
		expect(
			await partner.exists({
				reader: {
					kind: 'public',
				},
				where: (fields: Record<string, never>, { eq }: WhereOperators) =>
					eq(fields.name, 'b2'),
			}),
		).toBe(false)
	})

	it("keeps to the reader when the caller's raw SQL carries an or", async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		const options = {
			reader: ORG_A,
			where: () => sql`1 = 1 or 1 = 2`,
		}

		expect(names(await partner.findMany(options))).toEqual([
			'a1',
		])
		expect(await partner.count(options)).toBe(1)

		const page = await partner.findPage({
			...options,
			pagination: {
				limit: 10,
				mode: 'page',
				page: 1,
			},
		} as never)

		expect(names(page.data)).toEqual([
			'a1',
		])
	})

	it('filters invoices by team and by person', async () => {
		await seedMany(invoice, [
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_a',
				status: 'open',
			},
			{
				buyer_user_id: 'usr_2',
				seller_organization_id: 'org_a',
				status: 'open',
			},
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_b',
				status: 'open',
			},
		])

		const team = (await invoice.findMany({
			reader: ORG_A,
		})) as Row[]
		const person = (await invoice.findMany({
			reader: {
				kind: 'person',
				user_id: 'usr_1',
			},
		})) as Row[]

		expect(team.map((row) => row.buyer_user_id).sort()).toEqual([
			'usr_1',
			'usr_2',
		])
		expect(person.map((row) => row.seller_organization_id).sort()).toEqual([
			'org_a',
			'org_b',
		])
	})

	it('answers undefined for a row the reader cannot see — the 404 of a use-case', async () => {
		const b1 = await placePartner('b1', 'org_b')

		expect(
			await partner.findById(b1, {
				reader: ORG_A,
			}),
		).toBeUndefined()
		await expect(
			partner.findByIdOrThrow(b1, new Error('partner not found'), {
				reader: ORG_A,
			}),
		).rejects.toThrow('partner not found')
		expect(
			await partner.findById(b1, {
				reader: ORG_B,
			}),
		).toMatchObject({
			name: 'b1',
		})
	})

	it('refuses a read without a reader and a kind the table does not declare', async () => {
		await expect(partner.findMany()).rejects.toThrow(
			'findMany on "rdr_partner" needs a reader',
		)
		await expect(
			invoice.findMany({
				reader: {
					kind: 'public',
				},
			}),
		).rejects.toThrow('got a "public" reader, which the table does not declare')
		await expect(
			member.findMany({
				reader: ORG_A,
			}),
		).rejects.toThrow('"rdr_partner_member" declares no readers')
	})

	it('keeps the soft-delete filter: a removed row is out for every reader', async () => {
		const a1 = await placePartner('a1', 'org_a')

		await partner.softDeleteMany({
			reader: ORG_A,
			where: (fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.partner_id, a1),
		})

		expect(
			await partner.count({
				reader: {
					kind: 'operator',
				},
			}),
		).toBe(0)
		expect(
			await partner.count({
				reader: {
					kind: 'operator',
				},
				withDeleted: true,
			}),
		).toBe(1)
	})

	it('updates only the rows the reader sees', async () => {
		await placePartner('a1', 'org_a', 'draft')
		await placePartner('b1', 'org_b', 'draft')

		const updated = (await partner.updateMany({
			data: {
				status: 'published',
			},
			reader: ORG_A,
			where: (fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.status, 'draft'),
		})) as Row[]

		expect(names(updated)).toEqual([
			'a1',
		])
		expect(
			names(
				await partner.findMany({
					reader: ORG_B,
					where: (fields: Record<string, never>, { eq }: WhereOperators) =>
						eq(fields.status, 'draft'),
				}),
			),
		).toEqual([
			'b1',
		])
	})

	it('neither skips nor repeats rows whose ids were made in one millisecond', async () => {
		const placed: string[] = []

		for (let index = 0; index < 7; index += 1) {
			placed.push(
				await placePartner(`a${index}`, 'org_a', 'published', 0, MADE_AT),
			)
		}

		const walked: string[] = []
		let cursor: string | undefined

		do {
			const page = (await partner.findPage({
				pagination: {
					limit: 2,
					mode: 'cursor',
					...(cursor && {
						cursor: {
							direction: 'next',
							value: cursor,
						},
					}),
				},
				reader: ORG_A,
			})) as {
				data: Row[]
				meta: {
					next_cursor?: string
				}
			}

			walked.push(...page.data.map((row) => row.partner_id as string))
			cursor = page.meta.next_cursor
		} while (cursor)

		// The order of the ids themselves, not the one they were inserted in.
		expect(walked).toEqual(placed.sort())
	})

	it('pages by cursor over the rows the reader sees only, the edge never on a row outside', async () => {
		// org_a's rows first in key order, then org_b's: were the filter applied
		// after the cursor, the row one past org_a's last page would be org_b's
		// and the walk would report one more page that does not exist.
		for (const [index, name] of [
			'a1',
			'a2',
			'a3',
			'a4',
			'a5',
			'b1',
			'b2',
			'b3',
		].entries()) {
			await placePartner(
				name,
				name.startsWith('a') ? 'org_a' : 'org_b',
				'published',
				1,
				MADE_AT + index,
			)
		}

		const seen: string[] = []
		let cursor: string | undefined
		let pages = 0

		do {
			const page = (await partner.findPage({
				pagination: {
					limit: 2,
					mode: 'cursor',
					...(cursor && {
						cursor: {
							direction: 'next',
							value: cursor,
						},
					}),
				},
				reader: ORG_A,
			})) as {
				data: Row[]
				meta: {
					has_more: boolean
					next_cursor?: string
				}
			}

			pages += 1
			seen.push(...page.data.map((row) => row.name as string))
			cursor = page.meta.next_cursor

			if (!page.meta.has_more) {
				expect(cursor).toBeUndefined()
			}
		} while (cursor)

		expect(seen).toEqual([
			'a1',
			'a2',
			'a3',
			'a4',
			'a5',
		])
		expect(pages).toBe(3)

		const counted = (await partner.findPage({
			pagination: {
				limit: 2,
				mode: 'page',
				page: 3,
			},
			reader: ORG_A,
		})) as {
			data: Row[]
			meta: Row
		}

		expect(names(counted.data)).toEqual([
			'a5',
		])
		expect(counted.meta).toMatchObject({
			total_items: 5,
			total_pages: 3,
		})
	})

	it("counts by status under the reader's filter", async () => {
		await placePartner('a1', 'org_a')
		await placePartner('a2', 'org_a', 'draft')
		await placePartner('b1', 'org_b')
		await placePartner('b2', 'org_b')

		expect(
			await partner.countBy({
				by: 'status',
				reader: ORG_A,
			}),
		).toEqual({
			by: {
				draft: 1,
				published: 1,
			},
			total: 2,
		})
		expect(
			await partner.countBy({
				by: 'status',
				reader: {
					kind: 'public',
				},
			}),
		).toEqual({
			by: {
				draft: 0,
				published: 3,
			},
			total: 3,
		})
	})

	it('locks only the rows the reader sees', async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		let release!: () => void
		const hold = new Promise<void>((resolve) => {
			release = resolve
		})
		const seen: string[] = []
		let lockedByA: Row[] = []
		const first = service.lockPartners(ORG_A, hold, (rows) => {
			lockedByA = rows
			seen.push('a locked')
		})

		while (seen.length === 0) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}

		// org_b's rows are free: its lock lands while org_a's is still held.
		await service.lockPartners(ORG_B, Promise.resolve(), () =>
			seen.push('b locked'),
		)

		expect(names(lockedByA)).toEqual([
			'a1',
		])
		expect(seen).toEqual([
			'a locked',
			'b locked',
		])

		// The operator sees org_a's row too, so it waits for the first.
		const operator = service.lockPartners(
			{
				kind: 'operator',
			},
			Promise.resolve(),
			() => seen.push('operator locked'),
		)

		await new Promise((resolve) => setTimeout(resolve, 300))
		expect(seen).toEqual([
			'a locked',
			'b locked',
		])

		release()
		await Promise.all([
			first,
			operator,
		])

		expect(seen).toEqual([
			'a locked',
			'b locked',
			'operator locked',
		])
	})
})

describe('readers across relations, writes by key and the rest', () => {
	async function sharedBuyer(): Promise<{
		buyer_id: string
		ids: string[]
	}> {
		const placed = (await buyer.insert({
			name: 'shared',
		})) as Row
		const invoices = (await seedMany(invoice, [
			{
				buyer_id: placed.buyer_id,
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_a',
				status: 'open',
			},
			{
				buyer_id: placed.buyer_id,
				buyer_user_id: 'usr_2',
				seller_organization_id: 'org_b',
				status: 'open',
			},
		])) as Row[]

		return {
			buyer_id: placed.buyer_id as string,
			ids: invoices.map((row) => row.invoice_id as string),
		}
	}

	it("filters a with that reaches a table with readers by the same reader — the root's buyer's invoices", async () => {
		await sharedBuyer()

		const rows = (await invoice.findMany({
			reader: ORG_A,
			with: {
				buyer: {
					with: {
						invoices: true,
					},
				},
			},
		})) as Row[]

		expect(rows).toHaveLength(1)
		expect(
			(((rows[0] as Row).buyer as Row).invoices as Row[]).map(
				(row) => row.seller_organization_id,
			),
		).toEqual([
			'org_a',
		])

		const page = (await invoice.findPage({
			pagination: {
				limit: 10,
				mode: 'page',
				page: 1,
			},
			reader: {
				kind: 'person',
				user_id: 'usr_2',
			},
			with: {
				buyer: {
					with: {
						invoices: true,
					},
				},
			},
		})) as {
			data: Row[]
		}

		expect(
			(((page.data[0] as Row).buyer as Row).invoices as Row[]).map(
				(row) => row.buyer_user_id,
			),
		).toEqual([
			'usr_2',
		])
	})

	it('refuses a with into a table with readers when the call has no reader', async () => {
		await sharedBuyer()

		await expect(
			buyer.findMany({
				with: {
					invoices: true,
				},
			}),
		).rejects.toThrow(
			'with.invoices on "rdr_buyer" reaches "rdr_invoice", which declares readers, and the call has no reader',
		)
		await expect(
			member.findMany({
				with: {
					partner: true,
				},
			}),
		).rejects.toThrow('and the call has no reader')
	})

	it("reads a one relation into a table with readers, null where the reader cannot see it — the root's own rows untouched", async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		// The members have no readers: every one comes back, its partner only
		// when org_a sees it.
		const rows = (await member.findMany({
			reader: ORG_A,
			with: {
				partner: true,
			},
		})) as Row[]
		const byUser = Object.fromEntries(
			rows.map((row) => [
				row.user_id,
				(row.partner as Row | null)?.name ?? null,
			]),
		)

		expect(byUser).toEqual({
			usr_a1_0: 'a1',
			usr_b1_0: null,
		})
		expect(
			rows.every(
				(row) => !('__reader_visible' in ((row.partner as Row) ?? {})),
			),
		).toBe(true)

		// The public sees both: published, with a member.
		const seen = (await member.findMany({
			reader: {
				kind: 'public',
			},
			with: {
				partner: true,
			},
		})) as Row[]

		expect(seen.every((row) => row.partner !== null)).toBe(true)
	})

	it('nests the one relation in a many, filtered at both levels', async () => {
		await placePartner('a1', 'org_a')

		const rows = (await partner.findMany({
			reader: {
				kind: 'operator',
			},
			with: {
				members: {
					with: {
						partner: true,
					},
				},
			},
		})) as Row[]

		expect(
			((rows[0] as Row).members as Row[]).map(
				(member) => (member.partner as Row).name,
			),
		).toEqual([
			'a1',
		])
	})

	it("writes by key reach only the reader's rows: another tenant's is not found", async () => {
		const { ids } = await sharedBuyer()
		const theirs = ids[1] as string

		await expect(
			invoice.updateById(
				theirs,
				{
					status: 'hijacked',
				},
				{
					reader: ORG_A,
				},
			),
		).rejects.toThrow(RecordNotFoundError)
		await expect(
			invoice.deleteById(theirs, {
				reader: ORG_A,
			}),
		).rejects.toThrow(RecordNotFoundError)
		await expect(
			invoice.updateById(theirs, {
				status: 'hijacked',
			}),
		).rejects.toThrow('updateById on "rdr_invoice" needs a reader')
		// All or nothing: one id org_a cannot see undoes the batch.
		await expect(
			invoice.deleteManyByIds(ids, {
				reader: ORG_A,
			}),
		).rejects.toThrow(RecordNotFoundError)
		expect(
			await invoice.deleteManyByIds(
				[
					ids[0] as string,
					ids[0] as string,
				],
				{
					reader: ORG_A,
				},
			),
		).toBe(1)

		const left = (await invoice.findMany({
			reader: {
				kind: 'operator',
			},
		})) as Row[]

		expect(
			left.map((row) => [
				row.seller_organization_id,
				row.status,
			]),
		).toEqual([
			[
				'org_b',
				'open',
			],
		])
	})

	it("updates an entity it loaded under the reader, and calls another tenant's not found, not stale", async () => {
		const a1 = await placePartner('a1', 'org_a')
		const loaded = (await partner.findById(a1, {
			reader: ORG_A,
		})) as Row

		loaded.name = 'renamed'

		await partner.update(loaded, {
			reader: ORG_A,
		})
		expect(
			(
				(await partner.findById(a1, {
					reader: ORG_A,
				})) as Row
			).name,
		).toBe('renamed')

		loaded.name = 'stolen'

		await expect(
			partner.update(loaded, {
				reader: ORG_B,
			}),
		).rejects.toThrow(RecordNotFoundError)
	})

	it("an upsert whose conflict is another tenant's row updates nothing and fails", async () => {
		const { ids } = await sharedBuyer()

		await expect(
			invoice.upsert({
				data: {
					buyer_user_id: 'usr_1',
					invoice_id: ids[1],
					seller_organization_id: 'org_a',
					status: 'taken',
				},
				reader: ORG_A,
				target: [
					'invoice_id',
				],
			}),
		).rejects.toThrow('or one the reader cannot see updates nothing')

		const own = (await invoice.upsert({
			data: {
				buyer_user_id: 'usr_1',
				invoice_id: ids[0],
				seller_organization_id: 'org_a',
				status: 'paid',
			},
			reader: ORG_A,
			target: [
				'invoice_id',
			],
		})) as Row

		expect(own.status).toBe('paid')
		expect(
			(
				(await invoice.findById(ids[1], {
					reader: ORG_B,
				})) as Row
			).status,
		).toBe('open')
	})

	it('deleteMany and findManyByIds keep to the reader', async () => {
		const { ids } = await sharedBuyer()

		expect(
			(
				(await invoice.findManyByIds(ids, {
					reader: ORG_A,
				})) as Row[]
			).map((row) => row.seller_organization_id),
		).toEqual([
			'org_a',
		])
		expect(
			(await invoice.deleteMany({
				reader: ORG_B,
				where: (fields: Record<string, never>, { eq }: WhereOperators) =>
					eq(fields.status, 'open'),
			})) as Row[],
		).toHaveLength(1)
		expect(
			await invoice.count({
				reader: {
					kind: 'operator',
				},
			}),
		).toBe(1)
	})

	it("a cursor issued to one tenant, replayed by another, pages the other's rows only", async () => {
		for (const name of [
			'a1',
			'b1',
			'a2',
			'b2',
		]) {
			await placePartner(name, name.startsWith('a') ? 'org_a' : 'org_b')
		}

		const first = (await partner.findPage({
			pagination: {
				limit: 1,
				mode: 'cursor',
			},
			reader: ORG_B,
		})) as {
			meta: {
				next_cursor?: string
			}
		}
		const replayed = (await partner.findPage({
			pagination: {
				cursor: {
					direction: 'next',
					value: first.meta.next_cursor as string,
				},
				limit: 10,
				mode: 'cursor',
			},
			reader: ORG_A,
		})) as {
			data: Row[]
		}

		expect(replayed.data.every((row) => row.organization_id === 'org_a')).toBe(
			true,
		)
	})

	it('filters on a subquery over the table itself, written with an alias', async () => {
		const parentA = (await seed(node, {
			name: 'pA',
			organization_id: 'org_a',
		})) as Row
		const parentB = (await seed(node, {
			name: 'pB',
			organization_id: 'org_b',
		})) as Row

		await seed(node, {
			name: 'cA',
			organization_id: 'org_a',
			parent_id: parentA.node_id,
		})
		await seed(node, {
			name: 'cX',
			organization_id: 'org_a',
			parent_id: parentB.node_id,
		})

		expect(
			names(
				await node.findMany({
					reader: ORG_A,
				}),
			),
		).toEqual([
			'cA',
		])
		expect(
			await node.count({
				reader: ORG_A,
			}),
		).toBe(1)
	})

	it("filters an i18n field in the reader's locale", async () => {
		await seed(school, {
			name: 'Escola aberta',
		})

		const translated = (await seed(school, {
			name: 'Escola fechada',
		})) as Row

		await query(
			`UPDATE rdr_school SET name = '{"$ref":"Escola fechada","en":"Escola aberta"}' WHERE school_id = '${translated.school_id}'`,
		)

		const visible = async (locale: string) =>
			runInLocale(locale, () =>
				school.count({
					reader: {
						kind: 'public',
					},
				}),
			)

		expect(await visible('en')).toBe(2)
		expect(await visible('pt-br')).toBe(1)
	})

	it('undoes an insert or an upsert whose row the reader could not read', async () => {
		await expect(
			invoice.insert(
				{
					buyer_user_id: 'usr_1',
					seller_organization_id: 'org_b',
					status: 'open',
				},
				{
					reader: ORG_A,
				},
			),
		).rejects.toThrow('wrote a row the reader cannot see — the write is undone')
		await expect(
			invoice.upsert({
				data: {
					buyer_user_id: 'usr_1',
					seller_organization_id: 'org_b',
					status: 'open',
				},
				reader: ORG_A,
				target: [
					'invoice_id',
				],
			}),
		).rejects.toThrow('wrote a row the reader cannot see')
		expect(
			await invoice.count({
				reader: {
					kind: 'operator',
				},
			}),
		).toBe(0)

		const own = (await invoice.insert(
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_a',
				status: 'open',
			},
			{
				reader: ORG_A,
				returning: {
					status: true,
				},
			},
		)) as Row

		expect(own).toEqual({
			status: 'open',
		})
	})

	it('refuses extras on a table with readers unless unscoped', async () => {
		await placePartner('a1', 'org_a')

		await expect(
			partner.findMany({
				extras: {
					one: sql`1`.as('one'),
				},
				reader: ORG_A,
			}),
		).rejects.toThrow('reads extras on "rdr_partner"')
		expect(
			(
				(await partner.findMany({
					columns: {
						name: true,
					},
					extras: {
						one: sql`1`.as('one'),
					},
					reader: ORG_A,
					unscoped: true,
				})) as Row[]
			)[0]?.one,
		).toBe(1)
	})

	it('filters a one relation the same way in findPage, findFirst and findById', async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		const partnerOf = (row: unknown) =>
			((row as Row).partner as Row | null)?.name ?? null
		const page = (await member.findPage({
			pagination: {
				limit: 10,
				mode: 'page',
				page: 1,
			},
			reader: ORG_A,
			sort: [
				{
					direction: 'asc',
					field: 'user_id',
				},
			],
			with: {
				partner: true,
			},
		})) as {
			data: Row[]
		}

		expect(page.data.map(partnerOf)).toEqual([
			'a1',
			null,
		])

		const foreign = (await member.findFirst({
			reader: ORG_A,
			where: (fields: Record<string, never>, { eq }: WhereOperators) =>
				eq(fields.user_id, 'usr_b1_0'),
			with: {
				partner: true,
			},
		})) as Row

		expect(partnerOf(foreign)).toBeNull()
		expect(
			partnerOf(
				await member.findById(foreign.partner_member_id as string, {
					reader: ORG_B,
					with: {
						partner: true,
					},
				}),
			),
		).toBe('b1')
	})

	it('settles a one relation that picks part of its columns, the visibility gone with it', async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		const rows = (await member.findMany({
			reader: ORG_A,
			with: {
				partner: {
					columns: {
						name: true,
					},
				},
			},
		})) as Row[]

		expect(
			rows
				.map((row) => row.partner)
				.sort((a, b) => (a === null ? 1 : b === null ? -1 : 0)),
		).toEqual([
			{
				name: 'a1',
			},
			null,
		])
	})

	it('undoes only the refused write inside an outer transaction, which still commits', async () => {
		expect(await service.insertOwnThenForeign()).toContain(
			'wrote a row the reader cannot see — the write is undone',
		)

		const left = (await invoice.findMany({
			reader: {
				kind: 'operator',
			},
		})) as Row[]

		expect(left.map((row) => row.status)).toEqual([
			'kept',
		])
	})

	it('refuses an insert without a reader on a table with readers', async () => {
		await expect(
			invoice.insert({
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_a',
				status: 'open',
			}),
		).rejects.toThrow('insert on "rdr_invoice" needs a reader')
	})

	it('reads by the declared readers in an app whose register names no table at all', async () => {
		await placePartner('a1', 'org_a')
		await placePartner('b1', 'org_b')

		const other = await Test.createTestingModule({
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
						tables: {},
					},
				),
			],
		}).compile()

		try {
			const partners = other.get(
				getRepositoryToken('rdr_partner'),
			) as TableRepository
			const members = other.get(
				getRepositoryToken('rdr_partner_member'),
			) as TableRepository

			await expect(partners.findMany()).rejects.toThrow('needs a reader')
			expect(
				names(
					await partners.findMany({
						reader: ORG_A,
					}),
				),
			).toEqual([
				'a1',
			])

			const rows = (await members.findMany({
				reader: ORG_A,
				with: {
					partner: true,
				},
			})) as Row[]

			expect(
				rows.filter((row) => row.partner !== null).map((row) => row.user_id),
			).toEqual([
				'usr_a1_0',
			])
		} finally {
			await other.close()
		}
	})

	it('refuses query and raw on a table with readers unless unscoped', async () => {
		await placePartner('a1', 'org_a')

		expect(() => partner.query()).toThrow('reads past its readers')
		expect(
			await (partner.query({
				unscoped: true,
			}) as unknown as Promise<Row[]>),
		).toHaveLength(1)
	})
})

describe('advisory locks against a real Postgres', () => {
	it('serializes two transactions on the same keys, and leaves other keys free', async () => {
		let release!: () => void
		const hold = new Promise<void>((resolve) => {
			release = resolve
		})
		const seen: string[] = []
		const first = service.underAdvisoryLock('slot_1', hold, () =>
			seen.push('first'),
		)

		while (seen.length === 0) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}

		const second = service.underAdvisoryLock('slot_1', Promise.resolve(), () =>
			seen.push('second'),
		)

		await service.underAdvisoryLock('slot_2', Promise.resolve(), () =>
			seen.push('other key'),
		)
		expect(await service.tryLock('slot_1')).toBe(false)
		expect(await service.tryLock('slot_2')).toBe(true)

		await new Promise((resolve) => setTimeout(resolve, 300))
		expect(seen).toEqual([
			'first',
			'other key',
		])

		release()
		await Promise.all([
			first,
			second,
		])

		expect(seen).toEqual([
			'first',
			'other key',
			'second',
		])
		// Released with its transaction: nothing holds it now.
		expect(await service.tryLock('slot_1')).toBe(true)
	})

	it('is refused outside a transaction', async () => {
		await expect(advisoryLock('rdr_slot', 'slot_1')).rejects.toThrow(
			'called outside a transaction',
		)
	})
})
