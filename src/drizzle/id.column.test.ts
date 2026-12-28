import { getTableColumns, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import {
	ID_SQL_TYPE,
	id,
	idRef,
	ownIdPrefixOf,
} from '@/drizzle/id.column.drizzle.js'
import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'

const schema = createSchemaBuilder()

describe('id columns', () => {
	const tables = materializeSchema({
		billing_invoice: schema.table({
			invoice_id: schema.id('inv'),
			organization_id: schema.idRef('org').notNull(),
			reviewer_id: schema.idRef('usr'),
		}),
		iam_organization: schema.table({
			organization_id: schema.id('org'),
		}),
		iam_user: schema.table({
			user_id: schema.id('usr'),
		}),
	})
	const columns = getTableColumns(tables.billing_invoice)

	it('declares text COLLATE "C", so the keys sort by bytes — the order they were made in', () => {
		expect(ID_SQL_TYPE).toBe('text COLLATE "C"')
		expect(columns.invoice_id.getSQLType()).toBe('text COLLATE "C"')
		expect(columns.organization_id.getSQLType()).toBe('text COLLATE "C"')
		expect(columns.reviewer_id.getSQLType()).toBe('text COLLATE "C"')
	})

	it('stays a PgText to every reader of the column', () => {
		for (const column of [
			columns.invoice_id,
			columns.organization_id,
			columns.reviewer_id,
		]) {
			expect(column.columnType).toBe('PgText')
			expect(column.dataType).toBe('string')
		}
	})

	it('makes the own id the primary key, not null, with no database default', () => {
		expect(columns.invoice_id.primary).toBe(true)
		expect(columns.invoice_id.notNull).toBe(true)
		expect(columns.invoice_id.hasDefault).toBe(false)
		expect(ownIdPrefixOf(columns.invoice_id)).toBe('inv')
	})

	it('leaves a reference nullable until .notNull(), and never a key', () => {
		expect(columns.reviewer_id.notNull).toBe(false)
		expect(columns.reviewer_id.primary).toBe(false)
		expect(columns.organization_id.notNull).toBe(true)
		expect(columns.organization_id.primary).toBe(false)
		expect(ownIdPrefixOf(columns.organization_id)).toBeUndefined()
		expect(ownIdPrefixOf(columns.reviewer_id)).toBeUndefined()
	})

	it('is exported standalone, the same column as the builder', () => {
		expect(schema.id).toBe(id)
		expect(schema.idRef).toBe(idRef)
	})
})

describe('id refusals at boot', () => {
	it('refuses a prefix that is not 2 to 4 lowercase letters, as soon as it is declared', () => {
		for (const prefix of [
			'A1',
			'i',
			'abcde',
			'Inv',
			'in_v',
			'',
		]) {
			expect(() => schema.id(prefix)).toThrow(
				`[id] prefix "${prefix}" is not 2 to 4 lowercase ASCII letters`,
			)
			expect(() => schema.idRef(prefix)).toThrow(
				`[id] prefix "${prefix}" is not 2 to 4 lowercase ASCII letters`,
			)
		}
	})

	it('refuses two tables with the same prefix, naming both', () => {
		expect(() =>
			materializeSchema({
				billing_invoice: schema.table({
					invoice_id: schema.id('inv'),
				}),
				iam_invitation: schema.table({
					invitation_id: schema.id('inv'),
				}),
			}),
		).toThrow(
			'[DatabaseModule] tables "billing_invoice" and "iam_invitation" both declare the id prefix "inv" — a prefix names one table; give one of them another',
		)
	})

	it('refuses a reserved prefix on a table that does not own it', () => {
		for (const [prefix, owner, library] of [
			[
				'obx',
				'outbox_event',
				'@turystack/nestjs-events',
			],
			[
				'tre',
				'test_run_entry',
				'@turystack/nestjs-testing',
			],
			[
				'idk',
				'idempotency_record',
				'@turystack/nestjs-idempotency',
			],
			[
				'ntf',
				'notification',
				'@turystack/nestjs-notifications',
			],
			[
				'ntd',
				'notification_delivery',
				'@turystack/nestjs-notifications',
			],
			[
				'ntp',
				'notification_preference',
				'@turystack/nestjs-notifications',
			],
			[
				'npd',
				'notification_push_device',
				'@turystack/nestjs-notifications',
			],
		] as const) {
			expect(() =>
				materializeSchema({
					my_table: schema.table({
						my_table_id: schema.id(prefix),
					}),
				}),
			).toThrow(
				`[DatabaseModule] table "my_table" declares the id prefix "${prefix}", which is reserved for "${owner}" of ${library} — choose another prefix`,
			)
		}
	})

	it('accepts a reserved prefix on its owner table', () => {
		const tables = materializeSchema({
			outbox_event: schema.table({
				outbox_event_id: schema.id('obx'),
			}),
		})

		expect(
			ownIdPrefixOf(getTableColumns(tables.outbox_event).outbox_event_id),
		).toBe('obx')
	})

	it('refuses a reference to a prefix no table owns, listing the known ones', () => {
		expect(() =>
			materializeSchema({
				billing_invoice: schema.table({
					invoice_id: schema.id('inv'),
					organization_id: schema.idRef('ogr').notNull(),
				}),
				iam_user: schema.table({
					user_id: schema.id('usr'),
				}),
			}),
		).toThrow(
			'[DatabaseModule] column "billing_invoice.organization_id" holds ids of prefix "ogr", which no table of the schema owns — known prefixes: inv, usr',
		)
		expect(() =>
			materializeSchema({
				lonely: schema.table({
					lonely_id: schema.text().primaryKey(),
					user_id: schema.idRef('usr'),
				}),
			}),
		).toThrow('known prefixes: none')
	})

	it('accepts a reference to a reserved prefix, whose table lives in another library', () => {
		const tables = materializeSchema({
			delivery: schema.table({
				delivery_id: schema.id('dlv'),
				outbox_event_id: schema.idRef('obx').notNull(),
			}),
		})

		expect(getTableColumns(tables.delivery).outbox_event_id.getSQLType()).toBe(
			ID_SQL_TYPE,
		)
	})

	it('refuses a lone uuid key with no default, pointing at schema.id', () => {
		expect(() =>
			materializeSchema({
				order: schema.table({
					order_id: schema.uuid().primaryKey(),
				}),
			}),
		).toThrow(
			`[DatabaseModule] table "order" keys on "order_id", a uuid with no default — the repository no longer makes UUIDs: declare it as schema.id('<prefix>')`,
		)
	})

	it('accepts a uuid key the database fills, a natural text key and a composite key', () => {
		const tables = materializeSchema({
			membership_role: schema.table(
				{
					membership_id: schema.uuid().notNull(),
					role_id: schema.uuid().notNull(),
				},
				(table) => [
					schema.primaryKey({
						columns: [
							table.membership_id,
							table.role_id,
						],
					}),
				],
			),
			oauth_store_record: schema.table({
				key: schema.text().primaryKey(),
			}),
			order: schema.table({
				order_id: schema.uuid().primaryKey().defaultRandom(),
			}),
			sequence: schema.table({
				sequence_id: schema.uuid().primaryKey().default(sql`uuidv7()`),
			}),
		})

		expect(Object.keys(tables).sort()).toEqual([
			'membership_role',
			'oauth_store_record',
			'order',
			'sequence',
		])
	})
})

describe('what makes schema.id stop being the repository key', () => {
	it('refuses a default on the own id, which would write whatever it makes', () => {
		expect(() =>
			materializeSchema({
				a: schema.table({
					a_id: schema.id('aa').$defaultFn(() => 'aa_x'),
				}),
			}),
		).toThrow(
			'table "a" gives its id "a_id" a default — schema.id(\'aa\') is made by the repository on insert',
		)
		expect(() =>
			materializeSchema({
				a: schema.table({
					a_id: schema.id('aa').default(sql`gen_random_uuid()::text`),
				}),
			}),
		).toThrow('gives its id "a_id" a default')
	})

	it('refuses a second key column, and a composite key around schema.id', () => {
		expect(() =>
			materializeSchema({
				a: schema.table({
					a_id: schema.id('aa'),
					b_id: schema.id('bb'),
				}),
			}),
		).toThrow('schema.id is the whole key')
		expect(() =>
			materializeSchema({
				a: schema.table(
					{
						a_id: schema.id('aa'),
						name: schema.text().notNull(),
					},
					(table) => [
						schema.primaryKey({
							columns: [
								table.a_id,
								table.name,
							],
						}),
					],
				),
			}),
		).toThrow('schema.id is the whole key')
	})

	it('refuses an array of ids — Postgres cannot write text COLLATE "C"[], and a list of ids is a join table', () => {
		expect(() => schema.idRef('usr').array()).toThrow(
			'an array of "usr" ids is not a column',
		)
	})

	it('accepts a composite key of idRef columns — a join table', () => {
		expect(() =>
			materializeSchema({
				iam_permission: schema.table({
					permission_id: schema.id('prm'),
				}),
				iam_role: schema.table({
					role_id: schema.id('rol'),
				}),
				iam_role_permission: schema.table(
					{
						permission_id: schema.idRef('prm').notNull(),
						role_id: schema.idRef('rol').notNull(),
					},
					(table) => [
						schema.primaryKey({
							columns: [
								table.role_id,
								table.permission_id,
							],
						}),
					],
				),
			}),
		).not.toThrow()
	})
})
