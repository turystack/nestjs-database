import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'

import { schemaStatements } from '@/testing/schema-statements.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	sts_invoice: schema.table({
		invoice_id: schema.id('inv'),
	}),
	// Declared before the table it references.
	sts_line: schema.table(
		{
			created_at: schema
				.timestamp({
					withTimezone: true,
				})
				.notNull()
				.defaultNow(),
			invoice_id: schema.idRef('inv').notNull(),
			line_id: schema.id('lin'),
			options: schema.jsonb().notNull().default({
				gift: true,
			}),
			position: schema.integer().notNull().default(0),
			title: schema.text().notNull().default("it's"),
		},
		(table, all) => [
			schema
				.foreignKey({
					columns: [
						table.invoice_id,
					],
					foreignColumns: [
						all.sts_invoice.invoice_id,
					],
				})
				.onDelete('cascade'),
			schema
				.unique('sts_line_position_key')
				.on(table.invoice_id, table.position)
				.nullsNotDistinct(),
			schema.index('sts_line_created_at_index').on(table.created_at.desc()),
			schema.check('sts_line_position_check', sql`${table.position} >= 0`),
		],
	),
}))

let client: pg.Client

beforeAll(async () => {
	client = new pg.Client({
		connectionString: URL,
	})
	await client.connect()
	await client.query('drop table if exists sts_line, sts_invoice')
})

afterAll(async () => {
	await client?.query('drop table if exists sts_line, sts_invoice')
	await client?.end()
})

describe('schemaStatements, on Postgres', () => {
	it('creates the tables with the rules their schema declares', async () => {
		for (const statement of schemaStatements(databaseSchema)) {
			await client.query(statement)
		}
		const insert = (invoice: string, position: number) =>
			client.query(
				'insert into sts_line (line_id, invoice_id, position) values ($1, $2, $3) returning *',
				[
					`lin_${invoice}_${position}`,
					invoice,
					position,
				],
			)

		await client.query("insert into sts_invoice (invoice_id) values ('inv_1')")

		expect((await insert('inv_1', 1)).rows[0]).toMatchObject({
			created_at: expect.any(Date),
			is_test: false,
			options: {
				gift: true,
			},
			title: "it's",
		})
		await expect(insert('inv_2', 1)).rejects.toMatchObject({
			code: '23503',
		})
		await expect(insert('inv_1', -1)).rejects.toMatchObject({
			constraint: 'sts_line_position_check',
		})
		await client.query("update sts_line set line_id = 'lin_other'")
		await expect(insert('inv_1', 1)).rejects.toMatchObject({
			constraint: 'sts_line_position_key',
		})
		await client.query('delete from sts_invoice')
		expect((await client.query('select 1 from sts_line')).rowCount).toBe(0)
	})

	it('writes a default as its column does, and a gin index without an order', async () => {
		const REMIND_AT = new Date('2026-12-21T12:00:00.000Z')
		const defaults = defineDatabaseSchema((schema) => ({
			sts_default: schema.table(
				{
					active: schema.boolean().default(true),
					default_id: schema.id('dfl'),
					label: schema.text().default(null as never),
					remind_at: schema
						.timestamp({
							withTimezone: true,
						})
						.default(REMIND_AT),
					state: schema.jsonb().default('open'),
					tags: schema.text().array().default([
						"it's",
						'b',
					]),
				},
				(table) => [
					schema.index('sts_default_tags_index').using('gin', table.tags),
				],
			),
		}))

		await client.query('drop table if exists sts_default')
		for (const statement of schemaStatements(defaults)) {
			await client.query(statement)
		}
		const { rows } = await client.query(
			"insert into sts_default (default_id) values ('dfl_1') returning *",
		)
		await client.query('drop table sts_default')

		expect(rows[0]).toMatchObject({
			active: true,
			label: null,
			remind_at: REMIND_AT,
			state: 'open',
			tags: [
				"it's",
				'b',
			],
		})
	})

	it('throws on what it would have to leave out', () => {
		const partial = defineDatabaseSchema((schema) => ({
			sts_partial: schema.table(
				{
					name: schema.text(),
					partial_id: schema.id('par'),
				},
				(table) => [
					schema
						.index('sts_partial_index')
						.on(table.name)
						.where(sql`${table.name} is not null`),
				],
			),
		}))

		expect(() => schemaStatements(partial)).toThrow(
			'has an index this renderer does not write',
		)

		const refused = (
			table: (
				schema: Parameters<typeof databaseSchema>[0],
			) => ReturnType<Parameters<typeof databaseSchema>[0]['table']>,
		) =>
			expect(() =>
				schemaStatements((schema: Parameters<typeof databaseSchema>[0]) => ({
					sts_refused: table(schema),
				})),
			)

		refused((schema) =>
			schema.table({
				refused_id: schema.id('ref'),
				ticket: schema.integer().generatedAlwaysAsIdentity(),
			}),
		).toThrow('sts_refused.ticket is an identity column')
		refused((schema) =>
			schema.table(
				{
					invoice_id: schema.text().notNull(),
					line_id: schema.text().notNull(),
				},
				(table) => [
					schema.primaryKey({
						columns: [
							table.invoice_id,
							table.line_id,
						],
					}),
					schema.pgPolicy('sts_refused_policy'),
				],
			),
		).toThrow('sts_refused declares a composite primary key, policies')
		refused((schema) =>
			schema.table(
				{
					name: schema.text(),
					refused_id: schema.id('ref'),
				},
				(table) => [
					schema.index('sts_refused_index').on(sql`lower(${table.name})`),
				],
			),
		).toThrow('sts_refused_index indexes an expression')
		refused((schema) =>
			schema.table({
				name: schema.text().default(sql`concat(${'bound'})`),
				refused_id: schema.id('ref'),
			}),
		).toThrow('an expression with bound values (concat($1)) is not written')
	})

	it('writes generated columns, column constraints and the options of an index', async () => {
		const options = defineDatabaseSchema((schema) => ({
			sts_child: schema.table(
				{
					child_id: schema.id('chd'),
					parent_code: schema.text(),
				},
				(table, all) => [
					schema
						.foreignKey({
							columns: [
								table.parent_code,
							],
							foreignColumns: [
								all.sts_parent.code,
							],
						})
						.onUpdate('cascade'),
				],
			),
			sts_parent: schema.table(
				{
					code: schema.text().unique('sts_parent_code_key', {
						nulls: 'not distinct',
					}),
					email: schema.text().unique(),
					kind: schema.text().generatedAlwaysAs('parent'),
					loud: schema.text().generatedAlwaysAs(sql`upper(title)`),
					parent_id: schema.id('par'),
					quiet: schema.text().generatedAlwaysAs(() => sql`lower(title)`),
					title: schema.text().notNull(),
				},
				(table) => [
					schema
						.uniqueIndex('sts_parent_title_index')
						.onOnly(table.title.asc().nullsFirst().op('text_pattern_ops'))
						.concurrently()
						.with({
							fillfactor: 70,
						}),
				],
			),
		}))

		await client.query('drop table if exists sts_child, sts_parent')
		for (const statement of schemaStatements(options)) {
			await client.query(statement)
		}

		const parent = await client.query(
			"insert into sts_parent (parent_id, code, title) values ('par_1', 'one', 'Bike') returning kind, loud, quiet",
		)
		await client.query(
			"insert into sts_child (child_id, parent_code) values ('chd_1', 'one')",
		)
		await client.query("update sts_parent set code = 'two'")
		const child = await client.query('select parent_code from sts_child')
		const indexes = await client.query(
			"select indexname, indexdef from pg_indexes where tablename = 'sts_parent'",
		)
		await client.query('drop table sts_child, sts_parent')

		expect(parent.rows).toEqual([
			{
				kind: 'parent',
				loud: 'BIKE',
				quiet: 'bike',
			},
		])
		expect(child.rows).toEqual([
			{
				parent_code: 'two',
			},
		])

		const definitionOf = (name: string) =>
			indexes.rows.find((row) => row.indexname === name)?.indexdef

		expect(definitionOf('sts_parent_code_key')).toContain('NULLS NOT DISTINCT')
		expect(definitionOf('sts_parent_title_index')).toMatch(
			/CREATE UNIQUE INDEX .*\(title text_pattern_ops NULLS FIRST\) WITH \(fillfactor='70'\)/u,
		)
		expect(schemaStatements(options)).toContainEqual(
			expect.stringContaining('INDEX CONCURRENTLY'),
		)
	})
})
