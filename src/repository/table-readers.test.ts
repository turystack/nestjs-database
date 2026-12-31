import { generateId, type PrefixedId } from '@turystack/fields/id'
import type {
	READER_KINDS as CONTEXT_READER_KINDS,
	Reader as ContextReader,
	ReaderKind,
} from '@turystack/nestjs-context'
import {
	type RequestContext,
	readerFromContext,
	systemReader,
} from '@turystack/nestjs-context'
import {
	aliasedTableColumn,
	and,
	eq,
	getTableColumns,
	inArray,
	isNull,
	mapColumnsInSQLToAlias,
	or,
	relations,
	type SQL,
	sql,
} from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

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
import { transactionStorage } from '@/transaction.context.js'

import { id, idRef } from '@/drizzle/id.column.drizzle.js'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { runInLocale } from '@/i18n/i18n.locale.js'
import {
	defineReaders,
	READER_KINDS,
	type Reader,
	readerKindsOf,
} from '@/repository/table-readers.js'
import { RecordNotFoundError } from '@/repository/table-repository.errors.js'
import { TableRepository } from '@/repository/table-repository.js'
import type { WhereOperators } from '@/repository/table-repository.types.js'

type Row = Record<string, unknown>

const dialect = new PgDialect()
const render = (condition: unknown) => dialect.sqlToQuery(condition as SQL)

// `seller_organization_id` is text, not `idRef('org')`: a reader carries its
// ids as plain strings, and comparing one with a prefixed-id column takes a
// cast (see the partner table below).
const invoice = pgTable('invoice', {
	buyer_user_id: text('buyer_user_id').notNull(),
	deleted_at: timestamp('deleted_at'),
	invoice_id: id('inv'),
	seller_organization_id: text('seller_organization_id').notNull(),
	status: text('status').notNull(),
})

/** `invoice`'s twin, with no readers declared for it anywhere. */
const plainInvoice = pgTable('plain_invoice', {
	buyer_user_id: text('buyer_user_id').notNull(),
	deleted_at: timestamp('deleted_at'),
	invoice_id: id('inv'),
	seller_organization_id: text('seller_organization_id').notNull(),
	status: text('status').notNull(),
})

const partner = pgTable('partner', {
	organization_id: idRef('org').notNull(),
	partner_id: id('ptn'),
	status: text('status').notNull(),
})

const partnerMember = pgTable('partner_member', {
	partner_id: idRef('ptn').notNull(),
	user_id: text('user_id').notNull(),
})

const invoiceReaders = defineReaders(invoice, {
	operator: () => undefined,
	person: (fields, reader, { eq }) => eq(fields.buyer_user_id, reader.user_id),
	system: () => undefined,
	team: (fields, reader, { eq }) =>
		eq(fields.seller_organization_id, reader.organization_id),
})

const TEAM = {
	kind: 'team',
	organization_id: 'org_1',
} as const
const PERSON = {
	kind: 'person',
	user_id: 'usr_1',
} as const

/** A Drizzle client double: every statement records what it was built with. */
function createDatabase(rows: Row[] = []) {
	const findMany = vi.fn(async (_config?: unknown) => rows)
	const findFirst = vi.fn(async (_config?: unknown) => rows[0])
	const selectChain = Object.assign(
		Promise.resolve([
			{
				count: 3,
			},
		]),
		{
			crossJoin: vi.fn(() => selectChain),
			for: vi.fn(async (_strength: string) => []),
			fullJoin: vi.fn(() => selectChain),
			groupBy: vi.fn(async () => []),
			innerJoin: vi.fn(() => selectChain),
			leftJoin: vi.fn(() => selectChain),
			limit: vi.fn(() => selectChain),
			orderBy: vi.fn(() => selectChain),
			rightJoin: vi.fn(() => selectChain),
			where: vi.fn((_condition: unknown) => selectChain),
		},
	)
	const mutationWhere = vi.fn((_condition: unknown) => ({
		returning: vi.fn(async () => rows),
	}))
	const database = {
		delete: vi.fn(() => ({
			where: mutationWhere,
		})),
		execute: vi.fn(async (_query: unknown) => ({
			rows: [
				{
					locked: true,
				},
			],
		})),
		query: {
			invoice: {
				findFirst,
				findMany,
			},
		},
		select: vi.fn(() => ({
			from: () => selectChain,
		})),
		update: vi.fn(() => ({
			set: () => ({
				where: mutationWhere,
			}),
		})),
	}

	// A savepoint runs its work on the same double.
	const transaction = vi.fn(
		async (work: (handle: unknown) => Promise<unknown>) => work(database),
	)

	Object.assign(database, {
		transaction,
	})

	return {
		database: database as typeof database & {
			transaction: typeof transaction
		},
		findFirst,
		findMany,
		mutationWhere,
		selectChain,
	}
}

function createRepository(
	mock: ReturnType<typeof createDatabase>,
	registration: Record<string, unknown> = {
		readers: invoiceReaders,
		softDelete: 'deleted_at',
	},
) {
	return new TableRepository(
		() => mock.database,
		'invoice',
		// `invoice` has readers declared, so a registration without them is
		// refused at boot: the no-readers cases run on a twin no one declared.
		registration.readers ? invoice : plainInvoice,
		registration as never,
	)
}

/** The `where` a relational read handed Drizzle, rendered over the table's own columns. */
function readWhere(call: unknown): ReturnType<typeof render> {
	const where = (call as Row).where as (
		fields: unknown,
		operators: unknown,
	) => unknown
	return render(
		where(getTableColumns(invoice), {
			and,
			eq,
			isNull,
		}),
	)
}

describe('defineReaders', () => {
	it('keeps the table and a frozen copy of the filters', () => {
		const filters = {
			public: () => undefined,
		}
		const readers = defineReaders(partner, filters)

		expect(readers.table).toBe(partner)
		expect(readers.filters).toEqual(filters)
		expect(readers.filters).not.toBe(filters)
		expect(Object.isFrozen(readers)).toBe(true)
		expect(Object.isFrozen(readers.filters)).toBe(true)
	})

	it('refuses no kind, an unknown kind and a filter that is not a function', () => {
		expect(() => defineReaders(partner, {})).toThrow('declares no reader')
		expect(() =>
			defineReaders(partner, {
				user: () => undefined,
			} as never),
		).toThrow('"user" is not a reader kind')
		expect(() =>
			defineReaders(partner, {
				team: undefined,
			} as never),
		).toThrow('the "team" reader is not a function')
	})

	it("types each filter's reader by its kind, and refuses a kind that is not one", () => {
		defineReaders(invoice, {
			person: (fields, reader) => {
				expectTypeOf(reader).toEqualTypeOf<{
					kind: 'person'
					user_id: string
				}>()
				expectTypeOf(fields.buyer_user_id).toEqualTypeOf(invoice.buyer_user_id)

				return undefined
			},
			team: (_fields, reader) => {
				expectTypeOf(reader.organization_id).toBeString()

				return undefined
			},
		})

		const _unknownKind = () =>
			defineReaders(invoice, {
				// @ts-expect-error — `user` is an actor kind, not a reader kind
				user: () => undefined,
			})

		const _unknownColumn = () =>
			defineReaders(invoice, {
				team: (fields, reader, { eq }) =>
					// @ts-expect-error — no such column
					eq(fields.nope, reader.organization_id),
			})
	})

	it('answers the kinds a table declares, and undefined for one that declares none', () => {
		const ledger = pgTable('reader_kinds_ledger', {
			ledger_id: id('ldg'),
		})

		expect(readerKindsOf(ledger)).toBeUndefined()

		defineReaders(ledger, {
			system: () => undefined,
			team: () => undefined,
		})

		expect(readerKindsOf(ledger)).toEqual([
			'system',
			'team',
		])
		expect(readerKindsOf(plainInvoice)).toBeUndefined()
	})

	describe('confines a team reader to its workspace', () => {
		const shift = pgTable('reader_workspace_shift', {
			organization_id: text('organization_id').notNull(),
			shift_id: id('sft'),
			workspace_id: text('workspace_id'),
		})
		const operators = {
			and,
			eq,
			inArray,
			isNull,
			or,
		} as unknown as WhereOperators
		const teamOf = (readers: { filters: Record<string, unknown> }) =>
			readers.filters.team as (
				fields: unknown,
				reader: unknown,
				operators: unknown,
			) => SQL | undefined

		it('joins workspace_id to the team filter on a table with the column', () => {
			const team = teamOf(
				defineReaders(shift, {
					team: (fields, reader, { eq }) =>
						eq(fields.organization_id, reader.organization_id),
				}),
			)
			const confined = render(
				team(
					getTableColumns(shift),
					{
						kind: 'team',
						organization_id: 'org_1',
						workspace_id: 'wks_1',
					},
					operators,
				),
			)

			expect(confined.sql).toBe(
				'("reader_workspace_shift"."organization_id" = $1 and ("reader_workspace_shift"."workspace_id" is null or "reader_workspace_shift"."workspace_id" in ($2)))',
			)
			expect(confined.params).toEqual([
				'org_1',
				'wks_1',
			])
		})

		it('bounds a reader of the whole organization by the workspaces it holds a link in', () => {
			const team = teamOf(
				defineReaders(shift, {
					team: (fields, reader, { eq }) =>
						eq(fields.organization_id, reader.organization_id),
				}),
			)
			const bounded = render(
				team(
					getTableColumns(shift),
					{
						kind: 'team',
						organization_id: 'org_1',
						workspace_ids: [
							'wks_1',
							'wks_2',
						],
					},
					operators,
				),
			)
			const none = render(
				team(
					getTableColumns(shift),
					{
						kind: 'team',
						organization_id: 'org_1',
						workspace_ids: [],
					},
					operators,
				),
			)

			expect(bounded.sql).toBe(
				'("reader_workspace_shift"."organization_id" = $1 and ("reader_workspace_shift"."workspace_id" is null or "reader_workspace_shift"."workspace_id" in ($2, $3)))',
			)
			expect(bounded.params).toEqual([
				'org_1',
				'wks_1',
				'wks_2',
			])
			expect(none.sql).toBe(
				'("reader_workspace_shift"."organization_id" = $1 and "reader_workspace_shift"."workspace_id" is null)',
			)
		})

		it('leaves a reader of the whole organization with the declared filter alone', () => {
			const team = teamOf(
				defineReaders(shift, {
					team: (fields, reader, { eq }) =>
						eq(fields.organization_id, reader.organization_id),
				}),
			)
			const whole = render(team(getTableColumns(shift), TEAM, operators))

			expect(whole.sql).toBe('"reader_workspace_shift"."organization_id" = $1')
		})

		it('confines a team filter that reads everything to the workspace alone', () => {
			const team = teamOf(
				defineReaders(shift, {
					team: () => undefined,
				}),
			)
			const confined = render(
				team(
					getTableColumns(shift),
					{
						kind: 'team',
						organization_id: 'org_1',
						workspace_id: 'wks_1',
					},
					operators,
				),
			)

			expect(confined.sql).toBe(
				'("reader_workspace_shift"."workspace_id" is null or "reader_workspace_shift"."workspace_id" in ($1))',
			)
		})

		it('keeps the declared filter on a table without the column, or when turned off', () => {
			const declared = () => undefined
			const onPartner = defineReaders(partner, {
				team: declared,
			})
			const turnedOff = defineReaders(
				shift,
				{
					team: declared,
				},
				{
					confineToWorkspace: false,
				},
			)

			expect(onPartner.filters.team).toBe(declared)
			expect(turnedOff.filters.team).toBe(declared)
		})
	})

	it("is @turystack/nestjs-context's Reader, kind for kind", () => {
		expectTypeOf<Reader>().toEqualTypeOf<ContextReader>()
		expectTypeOf<(typeof READER_KINDS)[number]>().toEqualTypeOf<ReaderKind>()
		expectTypeOf<typeof READER_KINDS>().toEqualTypeOf<
			typeof CONTEXT_READER_KINDS
		>()
		expect([
			...READER_KINDS,
		]).toEqual([
			'operator',
			'system',
			'team',
			'person',
			'public',
		])
	})
})

describe('a table that declares readers', () => {
	describe('at boot', () => {
		// On a twin nothing was declared for, so the registered readers are
		// checked on their own rather than against a declaration.
		const undeclared = pgTable('undeclared_invoice', {
			invoice_id: id('inv'),
		})
		const register = (readers: unknown) =>
			new TableRepository(() => ({}), 'undeclared_invoice', undeclared, {
				readers,
			} as never)

		it('refuses readers declared for another table', () => {
			expect(() =>
				register(
					defineReaders(partner, {
						system: () => undefined,
					}),
				),
			).toThrow(
				'table "undeclared_invoice" registers readers declared for "public.partner"',
			)
		})

		it('refuses readers other than the ones declared for the table', () => {
			expect(() =>
				createRepository(createDatabase(), {
					readers: {
						filters: {
							system: () => undefined,
						},
						table: invoice,
					},
				}),
			).toThrow(
				'table "invoice" is registered with readers other than the ones defineReaders declared for it',
			)
		})

		it('refuses readers that skipped defineReaders: no kind, an unknown kind, a non-function', () => {
			for (const filters of [
				{},
				{
					user: () => undefined,
				},
				{
					team: 'org_1',
				},
			]) {
				expect(() =>
					register({
						filters,
						table: undeclared,
					}),
				).toThrow('table "undeclared_invoice" registers')
			}
		})
	})

	describe('refuses a call without a reader, before any statement', () => {
		const calls: [
			string,
			(repository: TableRepository) => Promise<unknown>,
		][] = [
			[
				'findFirst',
				(repository) => repository.findFirst(),
			],
			[
				'findMany',
				(repository) => repository.findMany(),
			],
			[
				'findFirst',
				(repository) => repository.findFirstOrThrow({}, new Error('nope')),
			],
			[
				'findById',
				(repository) => repository.findById('inv_1'),
			],
			[
				'findById',
				(repository) => repository.findByIdOrThrow('inv_1', new Error('nope')),
			],
			[
				'findManyByIds',
				(repository) => repository.findManyByIds([]),
			],
			[
				'count',
				(repository) => repository.count(),
			],
			[
				'exists',
				(repository) =>
					repository.exists({
						where: sql`true`,
					}),
			],
			[
				'findPage',
				(repository) =>
					repository.findPage({
						pagination: {
							limit: 10,
							mode: 'page',
							page: 1,
						},
					}),
			],
			[
				'countBy',
				(repository) =>
					repository.countBy({
						by: 'status',
					}),
			],
			[
				'aggregate',
				(repository) =>
					repository.aggregate({
						count: true,
					}),
			],
			[
				'updateMany',
				(repository) =>
					repository.updateMany({
						data: {
							status: 'paid',
						},
						where: sql`true`,
					}),
			],
			[
				'softDeleteMany',
				(repository) =>
					repository.softDeleteMany({
						where: sql`true`,
					}),
			],
			[
				'purgeMany',
				(repository) =>
					repository.purgeMany({
						where: sql`true`,
					}),
			],
		]

		for (const [method, call] of calls) {
			it(`${method}`, async () => {
				const mock = createDatabase()

				await expect(call(createRepository(mock))).rejects.toThrow(
					`${method} on "invoice" needs a reader — the table declares readers (operator, person, system, team)`,
				)
				expect(mock.findMany).not.toHaveBeenCalled()
				expect(mock.findFirst).not.toHaveBeenCalled()
				expect(mock.database.select).not.toHaveBeenCalled()
				expect(mock.database.update).not.toHaveBeenCalled()
				expect(mock.database.delete).not.toHaveBeenCalled()
			})
		}

		it('deleteMany, on a table that hard deletes', async () => {
			const mock = createDatabase()

			await expect(
				createRepository(mock, {
					readers: invoiceReaders,
				}).deleteMany({
					where: sql`true`,
				}),
			).rejects.toThrow('deleteMany on "invoice" needs a reader')
			expect(mock.database.delete).not.toHaveBeenCalled()
		})
	})

	it('refuses a kind the table does not declare', async () => {
		const mock = createDatabase()

		await expect(
			createRepository(mock).findMany({
				reader: {
					kind: 'public',
				},
			}),
		).rejects.toThrow(
			'findMany on "invoice" got a "public" reader, which the table does not declare (operator, person, system, team)',
		)
		expect(mock.findMany).not.toHaveBeenCalled()
	})

	it('refuses a malformed reader: no kind, an unknown kind, a team without its organization, a person without an id', async () => {
		const repository = createRepository(createDatabase())

		for (const [reader, message] of [
			[
				null,
				'got null as reader',
			],
			[
				{},
				'got {} as reader',
			],
			[
				{
					kind: 'user',
				},
				'got {"kind":"user"} as reader',
			],
			[
				{
					kind: 'team',
				},
				'got a "team" reader without organization_id',
			],
			[
				{
					kind: 'team',
					organization_id: '',
				},
				'got a "team" reader without organization_id',
			],
			[
				{
					kind: 'person',
					user_id: 7,
				},
				'got a "person" reader without user_id',
			],
			[
				{
					kind: 'team',
					organization_id: 'org_1',
					workspace_id: '',
				},
				'got a "team" reader with an empty or non-string workspace_id',
			],
			[
				{
					kind: 'team',
					organization_id: 'org_1',
					workspace_ids: [
						'',
					],
				},
				'got a "team" reader whose workspace_ids is not a list of ids',
			],
		] as const) {
			await expect(
				repository.findMany({
					reader,
				}),
			).rejects.toThrow(message)
		}
	})

	it('does not read a kind off the prototype', async () => {
		await expect(
			createRepository(createDatabase()).findMany({
				reader: {
					kind: 'constructor',
				},
			}),
		).rejects.toThrow('as reader')
	})

	describe('joins the filter to the where', () => {
		it('on a relational read, with the where as a callback, before the soft-delete filter', async () => {
			const mock = createDatabase()

			await createRepository(mock).findMany({
				reader: TEAM,
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.status as never, 'open'),
			})

			const config = mock.findMany.mock.calls[0]?.[0] as Row

			expect(config).not.toHaveProperty('reader')
			expect(readWhere(config)).toEqual({
				params: [
					'open',
					'org_1',
				],
				sql: '(("invoice"."status" = $1 and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
				typings: [
					'none',
					'none',
				],
			})
		})

		it('on a relational read, with the where as a statement', async () => {
			const mock = createDatabase()

			await createRepository(mock).findFirst({
				reader: PERSON,
				where: sql`${invoice.status} = 'open'`,
			})

			expect(readWhere(mock.findFirst.mock.calls[0]?.[0]).sql).toBe(
				`(("invoice"."status" = 'open' and ("invoice"."buyer_user_id" = $1)) and "invoice"."deleted_at" is null)`,
			)
		})

		it('on a relational read with no where of its own', async () => {
			const mock = createDatabase()

			await createRepository(mock).findMany({
				reader: TEAM,
			})

			expect(readWhere(mock.findMany.mock.calls[0]?.[0]).sql).toBe(
				'(("invoice"."seller_organization_id" = $1) and "invoice"."deleted_at" is null)',
			)
		})

		it('not at all for a kind whose filter is undefined', async () => {
			const mock = createDatabase()

			await createRepository(mock).findMany({
				reader: {
					kind: 'operator',
				},
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.status as never, 'open'),
			})

			expect(readWhere(mock.findMany.mock.calls[0]?.[0]).sql).toBe(
				'("invoice"."status" = $1 and "invoice"."deleted_at" is null)',
			)
		})

		it('on findById and findManyByIds', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.findById('inv_1', {
				reader: TEAM,
			})
			await repository.findManyByIds(
				[
					'inv_1',
				],
				{
					reader: TEAM,
				},
			)

			expect(readWhere(mock.findFirst.mock.calls[0]?.[0]).sql).toBe(
				'(("invoice"."invoice_id" = $1 and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
			)
			expect(readWhere(mock.findMany.mock.calls[0]?.[0]).sql).toBe(
				'(("invoice"."invoice_id" in ($1) and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
			)
		})

		it('on count and exists', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await repository.count({
				reader: TEAM,
			})
			await repository.exists({
				reader: PERSON,
				where: (fields: Row, { eq }: WhereOperators) =>
					eq(fields.status as never, 'open'),
			})

			const [counted, existed] = mock.selectChain.where.mock.calls.map(
				([condition]) => render(condition).sql,
			)

			expect(counted).toBe(
				'("invoice"."seller_organization_id" = $1 and "invoice"."deleted_at" is null)',
			)
			expect(existed).toBe(
				'(("invoice"."status" = $1 and "invoice"."buyer_user_id" = $2) and "invoice"."deleted_at" is null)',
			)
		})

		it('on the lock: only the rows the reader sees are locked', async () => {
			const mock = createDatabase()

			await transactionStorage.run(mock.database as never, () =>
				createRepository(mock).findFirst({
					lock: 'update',
					reader: TEAM,
					where: (fields: Row, { eq }: WhereOperators) =>
						eq(fields.invoice_id as never, 'inv_1'),
				}),
			)

			expect(mock.selectChain.for).toHaveBeenCalledWith('update')
			expect(render(mock.selectChain.where.mock.calls[0]?.[0])).toMatchObject({
				params: [
					'inv_1',
					'org_1',
				],
				sql: '(("invoice"."invoice_id" = $1 and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
			})
		})

		it('on updateMany, softDeleteMany, purgeMany and deleteMany', async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)
			const open = (fields: Row, { eq }: WhereOperators) =>
				eq(fields.status as never, 'open')

			await repository.updateMany({
				data: {
					status: 'void',
				},
				reader: TEAM,
				where: open,
			})
			await repository.softDeleteMany({
				reader: TEAM,
				where: open,
			})
			await repository.purgeMany({
				reader: TEAM,
				where: open,
			})
			await createRepository(mock, {
				readers: invoiceReaders,
			}).deleteMany({
				reader: PERSON,
				where: open,
			})

			const [updated, softDeleted, purged, deleted] =
				mock.mutationWhere.mock.calls.map(
					([condition]) => render(condition).sql,
				)

			expect(updated).toBe(
				'(("invoice"."status" = $1 and "invoice"."seller_organization_id" = $2) and "invoice"."deleted_at" is null)',
			)
			expect(softDeleted).toBe(updated)
			expect(purged).toBe(
				'("invoice"."status" = $1 and "invoice"."seller_organization_id" = $2)',
			)
			expect(deleted).toBe(
				'("invoice"."status" = $1 and "invoice"."buyer_user_id" = $2)',
			)
		})

		it("never in place of the write's own where: a where of nothing is still refused", async () => {
			const mock = createDatabase()
			const repository = createRepository(mock)

			await expect(
				repository.updateMany({
					data: {
						status: 'void',
					},
					reader: TEAM,
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for update')
			await expect(
				repository.softDeleteMany({
					reader: TEAM,
					where: () => undefined,
				}),
			).rejects.toThrow('where condition is required for softDeleteMany')
			expect(mock.database.update).not.toHaveBeenCalled()
		})

		it('on findPage: the page, its count, and the where in object form', async () => {
			const mock = createDatabase()

			await createRepository(mock).findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				reader: TEAM,
				where: {
					status: 'open',
				},
			})

			expect(readWhere(mock.findMany.mock.calls[0]?.[0]).sql).toBe(
				'(("invoice"."status" = $1 and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
			)
			expect(render(mock.selectChain.where.mock.calls[0]?.[0]).sql).toBe(
				'(("invoice"."status" = $1 and ("invoice"."seller_organization_id" = $2)) and "invoice"."deleted_at" is null)',
			)
		})

		it('on countBy', async () => {
			const mock = createDatabase()
			const groupBy = vi.fn(async () => [])

			mock.selectChain.where.mockImplementation(
				() =>
					({
						groupBy,
					}) as never,
			)

			const statuses = pgTable('invoice', {
				buyer_user_id: text('buyer_user_id').notNull(),
				deleted_at: timestamp('deleted_at'),
				invoice_id: id('inv'),
				seller_organization_id: text('seller_organization_id').notNull(),
				status: text('status', {
					enum: [
						'open',
						'paid',
					],
				}).notNull(),
			})

			await new TableRepository(() => mock.database, 'invoice', statuses, {
				readers: defineReaders(statuses, {
					team: (fields, reader, { eq }) =>
						eq(fields.seller_organization_id, reader.organization_id),
				}),
			}).countBy({
				by: 'status',
				reader: TEAM,
			})

			expect(render(mock.selectChain.where.mock.calls[0]?.[0]).sql).toBe(
				'"invoice"."seller_organization_id" = $1',
			)
		})
	})

	it('reads by key path the repository takes on its own, without a reader: the refetch after a write', async () => {
		const mock = createDatabase([
			{
				buyer_user_id: 'usr_1',
				deleted_at: null,
				invoice_id: 'inv_00000000000000000000000001',
				seller_organization_id: 'org_000000000000000000000001',
				status: 'open',
			},
		])
		Object.assign(mock.database, {
			insert: () => ({
				values: () => ({
					returning: async () => [
						{
							invoice_id: 'inv_00000000000000000000000001',
						},
					],
				}),
			}),
		})

		await createRepository(mock).insert(
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_000000000000000000000001',
				status: 'open',
			},
			{
				unscoped: true,
				with: {},
			},
		)

		expect(mock.findFirst).toHaveBeenCalledTimes(1)
	})

	it('builds an exists over another table for a public reader', async () => {
		const mock = createDatabase()

		mock.database.query = {
			partner: mock.database.query.invoice,
		} as never

		const repository = new TableRepository(
			() => mock.database,
			'partner',
			partner,
			{
				readers: defineReaders(partner, {
					public: (fields, _reader, { and, eq, exists, sql }) =>
						and(
							eq(fields.status, 'published'),
							exists(
								sql`(select 1 from ${partnerMember} where ${partnerMember.partner_id} = ${fields.partner_id})`,
							),
						),
					team: (fields, reader, { eq }) =>
						eq(
							fields.organization_id,
							reader.organization_id as PrefixedId<'org'>,
						),
				}),
			} as never,
		)

		await repository.count({
			reader: {
				kind: 'public',
			},
		})

		expect(render(mock.selectChain.where.mock.calls[0]?.[0]).sql).toBe(
			'("partner"."status" = $1 and exists (select 1 from "partner_member" where "partner_member"."partner_id" = "partner"."partner_id"))',
		)
	})

	it("keeps another table's columns out of the relational query's alias rewrite", async () => {
		const mock = createDatabase()

		mock.database.query = {
			partner: mock.database.query.invoice,
		} as never

		await new TableRepository(() => mock.database, 'partner', partner, {
			readers: defineReaders(partner, {
				public: (fields, _reader, { exists, sql }) =>
					exists(
						sql`(select 1 from ${partnerMember} where ${partnerMember.partner_id} = ${fields.partner_id})`,
					),
			}),
		} as never).findMany({
			reader: {
				kind: 'public',
			},
		})

		// What Drizzle's relational query does with a `where`: the callback gets
		// the root's columns under its alias, and every column of the result is
		// rewritten to that alias — which would turn the subquery's own
		// `partner_member.partner_id` into the root's.
		const where = (mock.findMany.mock.calls[0]?.[0] as Row | undefined)
			?.where as (fields: unknown, operators: unknown) => SQL
		const aliased = Object.fromEntries(
			Object.entries(getTableColumns(partner)).map(([key, column]) => [
				key,
				aliasedTableColumn(column, 'p'),
			]),
		)

		expect(
			render(
				mapColumnsInSQLToAlias(
					where(aliased, {
						and,
						eq,
					}),
					'p',
				),
			).sql,
		).toBe(
			'(exists (select 1 from "partner_member" where "partner_member"."partner_id" = "p"."partner_id"))',
		)
	})

	it("hands an i18n field to the filter as its column in the reader's locale", async () => {
		const tables = materializeSchema(
			defineDatabaseSchema((s) => ({
				school: s.table({
					name: s
						.i18nText([
							'pt-br',
							'en',
						])
						.notNull(),
					school_id: s.id('sch'),
				}),
			}))(createSchemaBuilder()),
		)
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'school',
			tables.school,
			{
				readers: defineReaders(tables.school, {
					public: (fields, _reader, { eq }) => eq(fields.name, 'Escola'),
				}),
			} as never,
		)

		await runInLocale('en', () =>
			repository.count({
				reader: {
					kind: 'public',
				},
			}),
		)

		expect(render(mock.selectChain.where.mock.calls[0]?.[0]).sql).toBe(
			'("school"."name_en" = $1 and "school"."is_test" = $2)',
		)
	})
})

describe('writes by key on a table that declares readers', () => {
	const ROW = {
		buyer_user_id: 'usr_1',
		deleted_at: null,
		invoice_id: generateId('inv'),
		seller_organization_id: 'org_1',
		status: 'open',
	}

	const calls: [
		string,
		(repository: TableRepository, reader?: unknown) => Promise<unknown>,
	][] = [
		[
			'updateById',
			(repository, reader) =>
				repository.updateById(
					ROW.invoice_id,
					{
						status: 'paid',
					},
					reader
						? {
								reader,
							}
						: undefined,
				),
		],
		[
			'softDeleteById',
			(repository, reader) =>
				repository.softDeleteById(ROW.invoice_id, {
					reader,
				}),
		],
		[
			'restoreById',
			(repository, reader) =>
				repository.restoreById(ROW.invoice_id, {
					reader,
				}),
		],
		[
			'purgeById',
			(repository, reader) =>
				repository.purgeById(ROW.invoice_id, {
					reader,
				}),
		],
	]

	for (const [method, call] of calls) {
		it(`${method} needs a reader, and is filtered by it`, async () => {
			const refused = createDatabase([
				ROW,
			])

			await expect(call(createRepository(refused))).rejects.toThrow(
				`${method} on "invoice" needs a reader`,
			)
			expect(refused.database.update).not.toHaveBeenCalled()
			expect(refused.database.delete).not.toHaveBeenCalled()

			const mock = createDatabase([
				ROW,
			])

			await call(createRepository(mock), TEAM)

			expect(render(mock.mutationWhere.mock.calls[0]?.[0]).sql).toContain(
				'"invoice"."invoice_id" = $1 and "invoice"."seller_organization_id" = $2',
			)
		})
	}

	it('deleteById and deleteManyByIds, on a table that hard deletes', async () => {
		const mock = createDatabase([
			ROW,
		])
		const repository = createRepository(mock, {
			readers: invoiceReaders,
		})

		await expect(repository.deleteById(ROW.invoice_id)).rejects.toThrow(
			'deleteById on "invoice" needs a reader',
		)
		await expect(repository.deleteManyByIds([])).rejects.toThrow(
			'deleteManyByIds on "invoice" needs a reader',
		)

		await repository.deleteById(ROW.invoice_id, {
			reader: PERSON,
		})
		await repository.deleteManyByIds(
			[
				ROW.invoice_id,
			],
			{
				reader: PERSON,
			},
		)

		const [byId, byIds] = mock.mutationWhere.mock.calls.map(
			([condition]) => render(condition).sql,
		)

		expect(byId).toBe(
			'("invoice"."invoice_id" = $1 and "invoice"."buyer_user_id" = $2)',
		)
		expect(byIds).toBe(
			'("invoice"."invoice_id" in ($1) and "invoice"."buyer_user_id" = $2)',
		)
	})

	it("another tenant's row is not found", async () => {
		const mock = createDatabase([])

		await expect(
			createRepository(mock).updateById(
				ROW.invoice_id,
				{
					status: 'paid',
				},
				{
					reader: TEAM,
				},
			),
		).rejects.toThrow(RecordNotFoundError)
	})

	it('upsert needs a reader, and a conflict outside it updates nothing', async () => {
		const mock = createDatabase()
		const onConflictDoUpdate = vi.fn((_options: unknown) => ({
			returning: async () => [],
		}))

		Object.assign(mock.database, {
			insert: () => ({
				values: () => ({
					onConflictDoUpdate,
				}),
			}),
		})

		const repository = createRepository(mock)
		const upsert = {
			data: {
				buyer_user_id: 'usr_1',
				invoice_id: ROW.invoice_id,
				seller_organization_id: 'org_1',
				status: 'open',
			},
			target: [
				'invoice_id',
			],
		}

		await expect(repository.upsert(upsert)).rejects.toThrow(
			'upsert on "invoice" needs a reader',
		)
		await expect(
			repository.upsert({
				...upsert,
				reader: TEAM,
			}),
		).rejects.toThrow(
			'upsert wrote 0 of 1 rows in "invoice": a conflict with a removed row, one outside where, or one the reader cannot see updates nothing',
		)

		const { setWhere } = (
			onConflictDoUpdate.mock.calls[0] as unknown as [
				{
					setWhere: SQL
				},
			]
		)[0]

		expect(render(setWhere).sql).toBe(
			'("invoice"."seller_organization_id" = $1 and "invoice"."deleted_at" is null)',
		)
	})
})

describe('the open builders on a table that declares readers', () => {
	it('refuse query and raw unless the call says unscoped', async () => {
		const mock = createDatabase()
		const repository = createRepository(mock)

		expect(() => repository.query()).toThrow(
			'query on "invoice" reads past its readers',
		)
		expect(() =>
			repository.query((columns) => ({
				id: columns.invoice_id,
			})),
		).toThrow('query on "invoice" reads past its readers')
		await expect(repository.raw(sql`select 1`)).rejects.toThrow(
			'raw on "invoice" reads past its readers',
		)

		repository.query({
			unscoped: true,
		})
		repository.query(
			(columns) => ({
				id: columns.invoice_id,
			}),
			{
				unscoped: true,
			},
		)
		await repository.raw(sql`select 1`, {
			unscoped: true,
		})

		expect(mock.database.select).toHaveBeenCalledTimes(2)
		expect(mock.database.execute).toHaveBeenCalledTimes(1)
	})

	it('stay open on a table without readers', async () => {
		const mock = createDatabase()
		const repository = createRepository(mock, {})

		repository.query()
		await repository.raw(sql`select 1`)

		expect(mock.database.execute).toHaveBeenCalledTimes(1)
	})
})

describe('a reader written as a raw or', () => {
	const project = pgTable('project', {
		organization_id: text('organization_id').notNull(),
		project_id: id('prj'),
		status: text('status', {
			enum: [
				'draft',
				'open',
			],
		}).notNull(),
		workspace_id: text('workspace_id'),
	})
	const readers = defineReaders(project, {
		team: (fields, reader) =>
			sql`${fields.organization_id} = ${reader.organization_id} or ${fields.status} = 'open'`,
	})
	const OWN = `("project"."organization_id" = $1 or "project"."status" = 'open')`

	it('never undoes what is added beside it, in a read, a count by value or a write', async () => {
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'project',
			project,
			{
				readers,
			} as never,
		)
		const reader = {
			...TEAM,
			workspace_id: 'wks_1',
		}

		await repository.count({
			reader,
		})
		await repository.countBy({
			by: 'status',
			reader,
		})
		await repository.updateMany({
			data: {
				status: 'draft',
			},
			reader,
			where: sql`true`,
		})

		const conditions = [
			...mock.selectChain.where.mock.calls,
			...mock.mutationWhere.mock.calls,
		].map(([condition]) => render(condition).sql)

		expect(conditions).toHaveLength(3)

		for (const condition of conditions) {
			expect(condition).toContain(
				`${OWN} and ("project"."workspace_id" is null or`,
			)
		}
	})
})

describe('a table that declares no readers', () => {
	it('refuses a reader, which would filter nothing', async () => {
		const mock = createDatabase()
		const repository = createRepository(mock, {})

		await expect(
			repository.findMany({
				reader: TEAM,
			}),
		).rejects.toThrow(
			'findMany on "invoice" got a reader, and "invoice" declares no readers',
		)
		await expect(
			repository.updateMany({
				data: {
					status: 'void',
				},
				reader: TEAM,
				where: sql`true`,
			}),
		).rejects.toThrow('updateMany on "invoice" got a reader')
		expect(mock.findMany).not.toHaveBeenCalled()
		expect(mock.database.update).not.toHaveBeenCalled()
	})

	it('reads exactly as before without one: the config reaches Drizzle untouched', async () => {
		const mock = createDatabase()
		const config = {
			where: sql`true`,
		}

		await createRepository(mock, {}).findMany(config)

		expect(mock.findMany.mock.calls[0]?.[0]).toEqual(config)
	})
})

describe('the repository type', () => {
	const schema = defineDatabaseSchema((s) => ({
		ledger: s.table({
			ledger_id: s.id('led'),
			organization_id: s.text().notNull(),
		}),
		note: s.table({
			body: s.text().notNull(),
			deleted_at: s.timestamp(),
			note_id: s.id('not'),
		}),
	}))
	const tables = materializeSchema(schema(createSchemaBuilder()))
	const registered = defineDatabaseTables(schema, {
		ledger: {
			readers: defineReaders(tables.ledger, {
				system: () => undefined,
				team: (fields, reader, { eq }) =>
					eq(fields.organization_id, reader.organization_id),
			}),
		},
		note: {
			softDelete: 'deleted_at',
		},
	})

	type Registry = InferDatabaseConfig<ReturnType<typeof schema>>
	type Tables = InferDatabaseTables<typeof registered>

	it('takes a reader of a declared kind on every read and write by where', () => {
		const _check = (
			ledger: RepositoryFor<Registry, Tables, 'ledger'>,
			note: RepositoryFor<Registry, Tables, 'note'>,
		) => {
			ledger.findMany({
				reader: TEAM,
			})
			ledger.findFirst({
				reader: {
					kind: 'system',
				},
			})
			ledger.findById('led_1' as never, {
				reader: TEAM,
			})
			ledger.count({
				reader: TEAM,
			})
			ledger.exists({
				reader: TEAM,
				where: sql`true`,
			})
			ledger.findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				reader: TEAM,
			})
			ledger.updateMany({
				data: {},
				reader: TEAM,
				where: sql`true`,
			})
			ledger.deleteMany({
				reader: TEAM,
				where: sql`true`,
			})
			ledger.findMany({
				reader: {
					// @ts-expect-error — `public` is not declared on ledger
					kind: 'public',
				},
			})
			note.softDeleteMany({
				// @ts-expect-error — note declares no readers
				reader: TEAM,
				where: sql`true`,
			})
			// A root without readers takes one for the relations of its `with`
			// (refused at runtime without one).
			note.findMany({
				reader: TEAM,
			})
			note.findMany({})
			ledger.updateById(
				'led_1' as never,
				{},
				{
					reader: TEAM,
				},
			)
			ledger.deleteById('led_1' as never, {
				reader: TEAM,
			})
			ledger.upsert({
				data: {
					organization_id: 'org_1',
				},
				reader: TEAM,
				target: [
					'ledger_id',
				],
			})
			ledger.query({
				unscoped: true,
			})
			note.softDeleteById('not_1' as never, {
				// @ts-expect-error — note declares no readers
				reader: TEAM,
			})
		}

		expect(_check).toBeTypeOf('function')
	})
})

describe('relations into tables that declare readers', () => {
	const relOrg = pgTable('rel_org', {
		org_id: text('org_id').primaryKey(),
		status: text('status').notNull(),
	})
	const relGroup = pgTable('rel_group', {
		group_id: text('group_id').primaryKey(),
	})
	const relMember = pgTable('rel_member', {
		group_id: text('group_id'),
		member_id: text('member_id').primaryKey(),
		org_id: text('org_id').notNull(),
	})
	const schema = {
		rel_group: relGroup,
		rel_groupRelations: relations(relGroup, ({ many }) => ({
			members: many(relMember),
		})),
		rel_member: relMember,
		rel_memberRelations: relations(relMember, ({ one }) => ({
			group: one(relGroup, {
				fields: [
					relMember.group_id,
				],
				references: [
					relGroup.group_id,
				],
			}),
			org: one(relOrg, {
				fields: [
					relMember.org_id,
				],
				references: [
					relOrg.org_id,
				],
			}),
		})),
		rel_org: relOrg,
	}
	const registrations = {
		rel_member: {
			readers: defineReaders(relMember, {
				team: (fields, reader, { eq }) =>
					eq(fields.org_id, reader.organization_id),
			}),
		},
		rel_org: {
			readers: defineReaders(relOrg, {
				operator: () => undefined,
				team: (fields, reader, { eq }) =>
					eq(fields.org_id, reader.organization_id),
			}),
		},
	}

	/**
	 * A client double with Drizzle's real relational metadata: each read
	 * renders the statement Drizzle would send, and answers `rows`.
	 */
	function relationalDatabase(rows: Row[]) {
		const real = drizzle.mock({
			schema,
		})
		const statements: string[] = []
		const read = (table: string) => {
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
		const mock = createDatabase(rows)
		const database = Object.assign(mock.database, {
			_: (
				real as unknown as {
					_: unknown
				}
			)._,
			query: {
				rel_group: read('rel_group'),
				rel_member: read('rel_member'),
				rel_org: read('rel_org'),
			},
		})

		return {
			database,
			mock,
			statements,
		}
	}

	const repository = (database: unknown, name: 'rel_group' | 'rel_member') =>
		new TableRepository(
			() => database,
			name,
			schema[name],
			(registrations as unknown as Record<string, never>)[name] ?? {},
			registrations as never,
		)

	it('reads a one relation with its visibility, and nulls it where the reader cannot see', async () => {
		const { database, statements } = relationalDatabase([
			{
				member_id: 'm1',
				org: {
					__reader_visible: true,
					org_id: 'org_1',
					status: 'open',
				},
				org_id: 'org_1',
			},
			{
				member_id: 'm2',
				org: {
					__reader_visible: false,
					org_id: 'org_2',
					status: 'open',
				},
				org_id: 'org_1',
			},
			{
				member_id: 'm3',
				org: {
					org_id: 'org_3',
					status: 'open',
				},
				org_id: 'org_1',
			},
		])
		const rows = (await repository(database, 'rel_member').findMany({
			reader: TEAM,
			with: {
				org: true,
			},
		})) as Row[]

		expect(statements[0]).toContain(
			'coalesce(("rel_member_org"."org_id" = $1), false)',
		)
		expect(rows.map((row) => row.org)).toEqual([
			{
				org_id: 'org_1',
				status: 'open',
			},
			// The reader cannot see it, and a row with no visibility at all.
			null,
			null,
		])
	})

	it('marks a kind with no filter as visible', async () => {
		const { database, statements } = relationalDatabase([])

		await repository(database, 'rel_group').findMany({
			reader: {
				kind: 'operator',
			},
			with: {
				members: false,
			},
		})
		await expect(
			repository(database, 'rel_member').findMany({
				reader: {
					kind: 'operator',
				},
				with: {
					org: true,
				},
			}),
		).rejects.toThrow(
			'got a "operator" reader, which the table does not declare',
		)

		expect(statements).toHaveLength(1)
	})

	it('filters a many relation and nulls a one nested in it, from a root without readers', async () => {
		const { database, statements } = relationalDatabase([
			{
				group_id: 'g1',
				members: [
					{
						member_id: 'm1',
						org: {
							__reader_visible: false,
							org_id: 'org_2',
							status: 'open',
						},
						org_id: 'org_1',
					},
				],
			},
		])
		const rows = (await repository(database, 'rel_group').findMany({
			reader: TEAM,
			with: {
				members: {
					with: {
						org: true,
					},
				},
			},
		})) as Row[]

		expect(statements[0]).toContain('("rel_group_members"."org_id" = $')
		expect(statements[0]).toContain(
			'coalesce(("rel_group_members_org"."org_id" = $',
		)
		expect(((rows[0] as Row).members as Row[])[0]?.org).toBeNull()
	})

	it('keeps the visibility with a lock: the root is locked, the relation still settled', async () => {
		const { database, mock } = relationalDatabase([
			{
				member_id: 'm1',
				org: {
					__reader_visible: false,
					org_id: 'org_2',
					status: 'open',
				},
				org_id: 'org_1',
			},
		])
		const row = (await transactionStorage.run(database as never, () =>
			repository(database, 'rel_member').findFirst({
				lock: 'update',
				reader: TEAM,
				with: {
					org: true,
				},
			}),
		)) as Row

		expect(mock.selectChain.for).toHaveBeenCalledWith('update')
		expect(row.org).toBeNull()
	})

	it('refuses a with into a table with readers when the call has no reader', async () => {
		const { database, statements } = relationalDatabase([])

		await expect(
			repository(database, 'rel_group').findMany({
				with: {
					members: true,
				},
			}),
		).rejects.toThrow(
			'with.members on "rel_group" reaches "rel_member", which declares readers, and the call has no reader',
		)
		expect(statements).toHaveLength(0)
	})

	it('refuses a reader on a root without readers when there is no with', async () => {
		const { database } = relationalDatabase([])

		await expect(
			repository(database, 'rel_group').findMany({
				reader: TEAM,
			}),
		).rejects.toThrow('declares no readers')
	})

	it('refuses a relation that does not resolve, once readers are declared', async () => {
		const { database } = relationalDatabase([])

		await expect(
			repository(database, 'rel_group').findMany({
				reader: TEAM,
				with: {
					nope: true,
				},
			}),
		).rejects.toThrow('with.nope on "rel_group" does not resolve')
	})

	it('refuses extras on a table with readers, root or relation, unless unscoped', async () => {
		const { database, statements } = relationalDatabase([])
		const members = repository(database, 'rel_member')

		await expect(
			members.findMany({
				extras: {
					x: sql`1`.as('x'),
				},
				reader: TEAM,
			}),
		).rejects.toThrow('findMany reads extras on "rel_member"')
		await expect(
			repository(database, 'rel_group').findMany({
				reader: TEAM,
				with: {
					members: {
						extras: {
							x: sql`1`.as('x'),
						},
					},
				},
			}),
		).rejects.toThrow('with.members reads extras on "rel_member"')

		await members.findMany({
			extras: {
				x: sql`1`.as('x'),
			},
			reader: TEAM,
			unscoped: true,
		})

		expect(statements).toHaveLength(1)
	})

	it('takes the readers declared for a table the register did not name — on its object, or by its name', async () => {
		const declared = pgTable('marked_by_object', {
			marked_id: text('marked_id').primaryKey(),
		})
		// What the boot materializes from the schema: another object, same name.
		const twin = pgTable('marked_by_object', {
			marked_id: text('marked_id').primaryKey(),
		})
		const declaration = defineReaders(declared, {
			system: () => undefined,
		})

		expect(
			(declared as unknown as Record<symbol, unknown>)[
				Symbol.for('@turystack/nestjs-database/readers')
			],
		).toBe(declaration)
		expect(
			(twin as unknown as Record<symbol, unknown>)[
				Symbol.for('@turystack/nestjs-database/readers')
			],
		).toBeUndefined()
		// The name lives on globalThis, which a second copy of the package reads.
		expect(
			(globalThis as unknown as Record<symbol, Map<string, Set<unknown>>>)[
				Symbol.for('@turystack/nestjs-database/readers-by-name')
			]
				?.get('public.marked_by_object')
				?.has(declaration),
		).toBe(true)

		for (const table of [
			declared,
			twin,
		]) {
			const repository = new TableRepository(
				() => createDatabase().database,
				'invoice',
				table,
			)

			// Not refused at boot, and never read unfiltered.
			await expect(repository.findMany()).rejects.toThrow(
				'needs a reader — the table declares readers (system)',
			)
		}
	})

	it('reads a relation into a table the register did not name by the readers declared for it', async () => {
		const { database, statements } = relationalDatabase([])

		await new TableRepository(
			() => database,
			'rel_group',
			relGroup,
			{},
			// No registration at all: rel_member's readers come with the table.
			{},
		).findMany({
			reader: TEAM,
			with: {
				members: true,
			},
		})

		expect(statements[0]).toContain('("rel_group_members"."org_id" = $')
	})

	it('sees a declaration made by a second copy of the package', async () => {
		vi.resetModules()

		const copy = (await import(
			'@/repository/table-readers.js?second-copy' as string
		)) as typeof import('@/repository/table-readers.js')
		const declaredByCopy = pgTable('declared_by_copy', {
			copy_id: text('copy_id').primaryKey(),
		})
		const booted = pgTable('declared_by_copy', {
			copy_id: text('copy_id').primaryKey(),
		})

		expect(copy.defineReaders).not.toBe(defineReaders)

		copy.defineReaders(declaredByCopy, {
			system: () => undefined,
		})

		await expect(
			new TableRepository(
				() => createDatabase().database,
				'invoice',
				booted,
			).findMany(),
		).rejects.toThrow('needs a reader')
	})

	it('refuses two different declarations for one name it cannot tell apart', () => {
		const first = pgTable('declared_twice', {
			twice_id: text('twice_id').primaryKey(),
		})
		const second = pgTable('declared_twice', {
			twice_id: text('twice_id').primaryKey(),
		})
		const booted = pgTable('declared_twice', {
			twice_id: text('twice_id').primaryKey(),
		})

		defineReaders(first, {
			system: () => undefined,
		})
		defineReaders(second, {
			operator: () => undefined,
		})

		expect(() => new TableRepository(() => ({}), 'twice', booted)).toThrow(
			'has 2 different defineReaders declarations and none registered',
		)
	})
})

describe('writes that check what they wrote', () => {
	const ROW = {
		buyer_user_id: 'usr_1',
		invoice_id: generateId('inv'),
		seller_organization_id: 'org_1',
		status: 'open',
	}

	function insertable(seen: Row[]) {
		const mock = createDatabase([
			ROW,
		])
		const values = vi.fn(() => ({
			returning: async () => [
				ROW,
			],
		}))

		Object.assign(mock.database, {
			insert: () => ({
				values,
			}),
		})
		mock.selectChain.where.mockImplementation(
			() => Promise.resolve(seen) as never,
		)

		return {
			mock,
			values,
		}
	}

	it('insert with a reader keeps a row the reader can see', async () => {
		const { mock } = insertable([
			{
				invoice_id: ROW.invoice_id,
			},
		])

		await createRepository(mock).insert(
			{
				buyer_user_id: 'usr_1',
				seller_organization_id: 'org_1',
				status: 'open',
			},
			{
				reader: TEAM,
			},
		)

		expect(render(mock.selectChain.where.mock.calls[0]?.[0]).sql).toBe(
			'("invoice"."invoice_id" in ($1) and "invoice"."seller_organization_id" = $2)',
		)
	})

	it('insert and insertMany with a reader undo a row the reader cannot see', async () => {
		const { mock } = insertable([])
		const repository = createRepository(mock)

		await expect(
			repository.insert(
				{
					buyer_user_id: 'usr_1',
					seller_organization_id: 'org_2',
					status: 'open',
				},
				{
					reader: TEAM,
				},
			),
		).rejects.toThrow(
			'insert on "invoice" wrote a row the reader cannot see — the write is undone',
		)
		await expect(
			repository.insertMany(
				[
					{
						buyer_user_id: 'usr_1',
						seller_organization_id: 'org_2',
						status: 'open',
					},
				],
				{
					reader: TEAM,
				},
			),
		).rejects.toThrow(
			'insertMany on "invoice" wrote a row the reader cannot see',
		)
		expect(mock.database.transaction).toHaveBeenCalledTimes(2)
	})

	it('insert and insertMany on a table with readers need a reader, or unscoped: true to write unchecked', async () => {
		const { mock, values } = insertable([])
		const repository = createRepository(mock)
		const row = {
			buyer_user_id: 'usr_1',
			seller_organization_id: 'org_2',
			status: 'open',
		}

		await expect(repository.insert(row)).rejects.toThrow(
			'insert on "invoice" needs a reader',
		)
		await expect(
			repository.insertMany([
				row,
			]),
		).rejects.toThrow('insertMany on "invoice" needs a reader')
		expect(values).not.toHaveBeenCalled()

		await repository.insert(row, {
			unscoped: true,
		})

		expect(mock.database.transaction).not.toHaveBeenCalled()
		expect(mock.selectChain.where).not.toHaveBeenCalled()
	})

	it('insert on a table without readers writes as it always did, with no check', async () => {
		const { mock } = insertable([])

		await createRepository(mock, {}).insert({
			buyer_user_id: 'usr_1',
			seller_organization_id: 'org_2',
			status: 'open',
		})

		expect(mock.database.transaction).not.toHaveBeenCalled()
		expect(mock.selectChain.where).not.toHaveBeenCalled()
	})

	it('reserves the __reader prefix: a column or an extra named with it is refused', async () => {
		const shadowing = pgTable('shadowing', {
			__reader_visible: text('__reader_visible'),
			shadowing_id: text('shadowing_id').primaryKey(),
		})
		const renamed = pgTable('renamed', {
			flag: text('__reader_flag'),
			renamed_id: text('renamed_id').primaryKey(),
		})

		expect(
			() => new TableRepository(() => ({}), 'shadowing', shadowing),
		).toThrow('names starting with "__reader" are the repository\'s')
		expect(() => new TableRepository(() => ({}), 'renamed', renamed)).toThrow(
			'has a column "flag"',
		)
		await expect(
			createRepository(createDatabase()).findMany({
				extras: {
					__reader_visible: sql`true`.as('__reader_visible'),
				},
				reader: TEAM,
				unscoped: true,
			}),
		).rejects.toThrow('names the extra "__reader_visible"')
	})

	it('deleteManyByIds with a reader is all or nothing, a repeated id counted once', async () => {
		const mock = createDatabase([
			ROW,
		])
		const repository = createRepository(mock, {
			readers: invoiceReaders,
		})
		const other = generateId('inv')

		await expect(
			repository.deleteManyByIds(
				[
					ROW.invoice_id,
					other,
				],
				{
					reader: TEAM,
				},
			),
		).rejects.toThrow(RecordNotFoundError)
		await expect(
			repository.deleteManyByIds(
				[
					ROW.invoice_id,
					ROW.invoice_id,
				],
				{
					reader: TEAM,
				},
			),
		).resolves.toBe(1)
		expect(render(mock.mutationWhere.mock.calls[1]?.[0]).params).toEqual([
			ROW.invoice_id,
			'org_1',
		])
	})

	it('updateById refuses a with it cannot filter before writing anything', async () => {
		const mock = createDatabase([
			ROW,
		])

		await expect(
			createRepository(mock).updateById(
				ROW.invoice_id,
				{
					status: 'paid',
				},
				{
					reader: TEAM,
					with: {
						nope: true,
					},
				},
			),
		).rejects.toThrow('does not resolve')
		expect(mock.database.update).not.toHaveBeenCalled()
	})
})

describe('the types readers give a call', () => {
	const schema = defineDatabaseSchema((s) => ({
		bill: s.table({
			bill_id: s.id('bil'),
			buyer_user_id: s.text().notNull(),
			payer_id: s.idRef('pyr').notNull(),
			seller_organization_id: s.text().notNull(),
		}),
		payer: s.table({
			name: s.text().notNull(),
			organization_id: s.text().notNull(),
			payer_id: s.id('pyr'),
		}),
	}))
	const relationsOf = defineDatabaseRelations(
		schema,
		(tables, { relations }) => ({
			billRelations: relations(tables.bill, ({ one }) => ({
				payer: one(tables.payer, {
					fields: [
						tables.bill.payer_id,
					],
					references: [
						tables.payer.payer_id,
					],
				}),
			})),
		}),
	)
	const tables = materializeSchema(schema(createSchemaBuilder()))
	const registered = defineDatabaseTables(schema, {
		// No public: a bill is never read by anyone.
		bill: {
			readers: defineReaders(tables.bill, {
				person: (fields, reader, { eq }) =>
					eq(fields.buyer_user_id, reader.user_id),
				team: (fields, reader, { eq }) =>
					eq(fields.seller_organization_id, reader.organization_id),
			}),
		},
		payer: {
			readers: defineReaders(tables.payer, {
				team: (fields, reader, { eq }) =>
					eq(fields.organization_id, reader.organization_id),
			}),
		},
	})

	type Registry = InferDatabaseConfig<
		ReturnType<typeof schema>,
		ReturnType<typeof relationsOf>
	>
	type Tables = InferDatabaseTables<typeof registered>

	it("takes readerFromContext's narrowed reader for a declared kind, and refuses another", () => {
		const _check = async (
			bill: RepositoryFor<Registry, Tables, 'bill'>,
			context: RequestContext,
		) => {
			await bill.findMany({
				reader: readerFromContext(context, 'team'),
			})
			await bill.findMany({
				// @ts-expect-error — bill declares no public reader
				reader: readerFromContext(context, 'public'),
			})
			await bill.findMany({
				// @ts-expect-error — nor the system
				reader: systemReader(),
			})
		}

		expect(_check).toBeTypeOf('function')
	})

	it('types a one relation into a table with readers as possibly null, even on a NOT NULL key', () => {
		const _check = async (bill: RepositoryFor<Registry, Tables, 'bill'>) => {
			const [row] = await bill.findMany({
				reader: TEAM,
				with: {
					payer: true,
				},
			})

			expectTypeOf(row!.payer).toEqualTypeOf<{
				is_test: boolean
				name: string
				organization_id: string
				payer_id: PrefixedId<'pyr'>
			} | null>()
		}

		expect(_check).toBeTypeOf('function')
	})
})
