import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { AiModule, AiService } from '@turystack/nestjs-ai'
import { scriptedAiProvider } from '@turystack/nestjs-ai/testing'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { type Column, is, type SQL } from 'drizzle-orm'
import {
	getTableConfig,
	IndexedColumn,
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
	defineDatabaseTables,
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { DatabaseService } from '@/database.service.js'
import { InjectRepository } from '@/inject-repository.js'
import { Transactional } from '@/transactional.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { readReference, runInLocale } from '@/i18n/i18n.locale.js'
import { contentLocales } from '@/i18n/i18n.repository.js'
import { I18nService } from '@/i18n/i18n.service.js'
import type { TableRepository } from '@/repository/table-repository.js'
import { MemoryTranslationCache } from '@/translation/translation.cache.js'
import { MemoryTranslationIdempotency } from '@/translation/translation.module.js'
import { TranslationService } from '@/translation/translation.service.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const LOCALES = [
	'pt-br',
	'en',
	'es',
	'fr',
	'de',
] as const

const schema = defineDatabaseSchema((s) => ({
	i18n_course: s.table({
		course_id: s.id('crs'),
		school_id: s.idRef('sch').notNull(),
		title: s.i18nText(LOCALES).notNull(),
	}),
	i18n_school: s.table({
		deleted_at: s.timestamp('deleted_at'),
		description: s.i18nText(LOCALES, {
			queryable: false,
		}),
		name: s
			.i18nText(LOCALES, {
				search: true,
			})
			.notNull(),
		organization_id: s.uuid('organization_id').notNull(),
		school_id: s.id('sch'),
		status: s
			.text('status', {
				enum: [
					'open',
					'closed',
				],
			})
			.notNull(),
		updated_by: s.text('updated_by'),
	}),
}))

const relations = defineDatabaseRelations(schema, (tables, { relations }) => ({
	courseRelations: relations(tables.i18n_course, ({ one }) => ({
		school: one(tables.i18n_school, {
			fields: [
				tables.i18n_course.school_id,
			],
			references: [
				tables.i18n_school.school_id,
			],
		}),
	})),
	schoolRelations: relations(tables.i18n_school, ({ many }) => ({
		courses: many(tables.i18n_course),
	})),
}))

class SchoolEntity {
	readonly id: string
	readonly name: string
	readonly description: string | null
	readonly status: string

	constructor(row: {
		description: string | null
		name: string
		school_id: string
		status: string
	}) {
		this.id = row.school_id
		this.name = row.name
		this.description = row.description
		this.status = row.status
	}
}

const tables = defineDatabaseTables(schema, {
	i18n_school: {
		entity: SchoolEntity,
		i18n: {
			name: {
				context: 'Name of a language school — a proper noun',
			},
		},
		softDelete: 'deleted_at',
	},
})

const ORG = '0190a0b0-0000-7000-8000-000000000001'
/** A fixed school id, its body `n` zero padded — stable across calls. */
const id = (n: number) => `sch_${String(n).padStart(24, '0')}`
/** A fixed course id, the same way. */
const courseId = (n: number) => `crs_${String(n).padStart(24, '0')}`

/**
 * The DDL the schema declares, rendered from drizzle's own table config —
 * so the generated columns, the check and the indexes Postgres runs are the
 * ones the schema builder produced, not a hand copy. (drizzle-kit renders the
 * same config in a project.)
 */
function ddlFor(table: PgTable): string[] {
	const dialect = new PgDialect()
	const render = (value: SQL) => dialect.sqlToQuery(value).sql
	const config = getTableConfig(table)
	const columns = config.columns.map((column) => {
		const parts = [
			`"${column.name}"`,
			column.getSQLType(),
		]
		const generated = (
			column as Column & {
				generated?: {
					as: SQL
				}
			}
		).generated

		if (generated) {
			parts.push(`GENERATED ALWAYS AS (${render(generated.as)}) STORED`)
		}

		if (column.primary) {
			parts.push('PRIMARY KEY')
		}

		if (column.notNull && !column.primary) {
			parts.push('NOT NULL')
		}

		if (column.default !== undefined) {
			parts.push(`DEFAULT ${JSON.stringify(column.default)}`)
		}

		return parts.join(' ')
	})
	const checks = config.checks.map(
		(check) => `CONSTRAINT "${check.name}" CHECK (${render(check.value)})`,
	)
	const indexes = config.indexes.map((index) => {
		const on = index.config.columns
			.map((entry) =>
				is(entry, IndexedColumn)
					? `"${entry.name}"${entry.indexConfig.opClass ? ` ${entry.indexConfig.opClass}` : ''}`
					: render(entry as SQL),
			)
			.join(', ')

		return `CREATE INDEX "${index.config.name}" ON "${config.name}" USING ${index.config.method ?? 'btree'} (${on})`
	})

	return [
		`CREATE TABLE "${config.name}" (${[
			...columns,
			...checks,
		].join(', ')})`,
		...indexes,
	]
}

@Injectable()
class SchoolService {
	constructor(
		@InjectRepository('i18n_school' as never)
		readonly school: TableRepository,
		@InjectRepository('i18n_course' as never)
		readonly course: TableRepository,
	) {}

	@Transactional()
	async inTransaction<T>(work: () => Promise<T>): Promise<T> {
		return work()
	}
}

const publish = vi.fn()
let service: SchoolService
let school: TableRepository
let course: TableRepository
let i18n: I18nService
type Queryable = {
	query(text: string): Promise<{
		rows: Record<string, unknown>[]
	}>
}

let database: {
	$client: Queryable & {
		connect(): Promise<
			Queryable & {
				release(): void
			}
		>
	}
}

const fr = <T>(work: () => Promise<T>) => runInLocale('fr', work)
const de = <T>(work: () => Promise<T>) => runInLocale('de', work)
const en = <T>(work: () => Promise<T>) => runInLocale('en', work)

async function stored(schoolId: string) {
	const { rows } = await database.$client.query(
		`select name, name_source_locale, name_fr, name_en, i18n_revision from i18n_school where school_id = '${schoolId}'`,
	)

	return rows[0]
}

beforeAll(async () => {
	const { Client } = await import('pg')
	const client = new Client({
		connectionString: URL,
	})

	await client.connect()
	await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
	await client.query('DROP TABLE IF EXISTS i18n_course, i18n_school')

	const materialized = materializeSchema(schema(createSchemaBuilder()))

	for (const table of [
		materialized.i18n_school,
		materialized.i18n_course,
	]) {
		for (const statement of ddlFor(table as unknown as PgTable)) {
			await client.query(statement)
		}
	}

	await client.end()

	const moduleRef = await Test.createTestingModule({
		imports: [
			DatabaseModule.register(
				{
					adapter: 'postgresql',
					postgresql: {
						url: URL,
					},
					relationsResolver: relations,
					schemaResolver: schema,
				},
				{
					tables: tables as never,
				},
			),
		],
		providers: [
			SchoolService,
			{
				provide: PublisherService,
				useValue: {
					publish,
				},
			},
		],
	}).compile()

	service = moduleRef.get(SchoolService)
	school = service.school
	course = service.course
	i18n = moduleRef.get(I18nService)
	database = moduleRef.get(DatabaseService).raw as never
})

beforeEach(async () => {
	publish.mockReset()
	await database.$client.query('TRUNCATE i18n_course, i18n_school')
})

afterAll(async () => {
	await database.$client.query('DROP TABLE IF EXISTS i18n_course, i18n_school')
})

async function createSchool(
	n: number,
	name: string,
	extra: Record<string, unknown> = {},
) {
	return school.insert({
		name,
		organization_id: ORG,
		school_id: id(n),
		status: 'open',
		...extra,
	}) as Promise<SchoolEntity>
}

/** What the translator would apply: the detected locale and the other locales. */
function translateName(
	n: number,
	revision: number,
	sourceLocale: string,
	texts: Record<string, string>,
) {
	return i18n.applyTranslations('i18n_school', id(n), revision, {
		name: {
			sourceLocale,
			texts,
		},
	})
}

const ALL_BUT_FR = {
	de: 'Windschule',
	en: 'Wind School',
	es: 'Escuela del Viento',
	'pt-br': 'Escola do Vento',
}

describe('i18n — the schema Postgres runs', () => {
	it('creates one btree and one trigram index per locale', async () => {
		const { rows } = await database.$client.query(
			`select indexname from pg_indexes where tablename = 'i18n_school' order by indexname`,
		)

		expect(rows.map((row) => row.indexname)).toEqual([
			'i18n_school_name_de_idx',
			'i18n_school_name_de_trgm_idx',
			'i18n_school_name_en_idx',
			'i18n_school_name_en_trgm_idx',
			'i18n_school_name_es_idx',
			'i18n_school_name_es_trgm_idx',
			'i18n_school_name_fr_idx',
			'i18n_school_name_fr_trgm_idx',
			'i18n_school_name_pt_br_idx',
			'i18n_school_name_pt_br_trgm_idx',
			'i18n_school_name_reference_idx',
			'i18n_school_name_reference_trgm_idx',
			'i18n_school_pkey',
		])
	})

	it('refuses a stored object without its reference, or a detected locale that is no tag', async () => {
		await expect(
			database.$client.query(
				`insert into i18n_school (school_id, organization_id, status, name) values ('${id(98)}', '${ORG}', 'open', '{"en":"x"}')`,
			),
		).rejects.toThrow('i18n_school_name_i18n_check')
		await expect(
			database.$client.query(
				`insert into i18n_school (school_id, organization_id, status, name, name_source_locale) values ('${id(99)}', '${ORG}', 'open', '{"$ref":"x"}', 'French')`,
			),
		).rejects.toThrow('i18n_school_name_i18n_check')
	})

	it('reads a sorted page and a search through the per-locale indexes, a reference-only row included', async () => {
		// Enough rows for the planner to weigh the indexes like on a real table.
		await database.$client.query(`
			insert into i18n_school (school_id, organization_id, status, name)
			select 'sch_' || lpad((100000 + n)::text, 24, '0'), '${ORG}', 'open', jsonb_build_object('$ref', 'École ' || md5(n::text))
			from generate_series(1, 20000) as n
		`)
		await database.$client.query('analyze i18n_school')

		const sorted = await database.$client.query(
			`explain select school_id from i18n_school order by name_fr, school_id limit 20`,
		)
		// Seq scan off: the point is that the index matches the expression
		// findPage writes (`name_fr::text ~* …`), not the planner's choice on
		// 20 000 rows (the benchmark measured it on 1 M: a bitmap trigram scan).
		const connection = await database.$client.connect()
		let searched: {
			rows: Record<string, unknown>[]
		}

		try {
			await connection.query('BEGIN')
			await connection.query('SET LOCAL enable_seqscan = off')
			searched = await connection.query(
				`explain select school_id from i18n_school where name_fr::text ~* '3f9a2'`,
			)
		} finally {
			await connection.query('ROLLBACK')
			connection.release()
		}

		const { rows } = await database.$client.query(
			`select count(*)::int as n from i18n_school where name_fr like 'École %' and name_source_locale is null`,
		)

		expect(JSON.stringify(sorted.rows)).toContain('i18n_school_name_fr_idx')
		expect(JSON.stringify(searched.rows)).toContain(
			'i18n_school_name_fr_trgm_idx',
		)
		expect(rows[0]?.n).toBe(20000)
	})
})

describe('i18n — writes', () => {
	it('stores an insert as the reference, with no locale needed, and requests its translation', async () => {
		const created = await createSchool(1, 'École du Vent')

		expect(created.name).toBe('École du Vent')
		expect(contentLocales(created)).toEqual({
			name: {
				locale: null,
				source_locale: null,
				translated: false,
			},
		})
		expect(await stored(id(1))).toEqual({
			i18n_revision: 0,
			name: {
				$ref: 'École du Vent',
			},
			name_en: 'École du Vent',
			name_fr: 'École du Vent',
			name_source_locale: null,
		})
		expect(publish).toHaveBeenCalledTimes(1)
		expect(publish.mock.calls[0]?.[1]).toEqual({
			revision: 0,
			row_id: id(1),
			table: 'i18n_school',
		})
	})

	it("ignores the writer's locale: the reference is what was typed", async () => {
		await de(() => createSchool(2, 'École'))

		expect((await stored(id(2)))?.name_source_locale).toBeNull()
	})

	it('publishes only after the commit, and never for a rollback', async () => {
		await service.inTransaction(async () => {
			await createSchool(3, 'École A')
			expect(publish).not.toHaveBeenCalled()
		})
		expect(publish).toHaveBeenCalledTimes(1)

		publish.mockReset()

		await expect(
			service.inTransaction(async () => {
				await createSchool(4, 'École B')
				throw new Error('rolled back')
			}),
		).rejects.toThrow('rolled back')
		expect(publish).not.toHaveBeenCalled()
		expect(await stored(id(4))).toBeUndefined()
	})

	it('keeps the translations when the same reference is saved again, and drops them when it changes', async () => {
		await createSchool(5, 'École du Vent')
		expect(await translateName(5, 0, 'fr', ALL_BUT_FR)).toBe(true)
		publish.mockReset()

		await school.updateById(id(5), {
			name: 'École du Vent',
		})
		expect(await stored(id(5))).toMatchObject({
			i18n_revision: 0,
			name: {
				$ref: 'École du Vent',
				en: 'Wind School',
				fr: 'École du Vent',
			},
			name_source_locale: 'fr',
		})
		expect(publish).not.toHaveBeenCalled()

		const updated = (await school.updateById(id(5), {
			name: 'Kiteschule Nord',
		})) as SchoolEntity

		expect(updated.name).toBe('Kiteschule Nord')
		expect(await stored(id(5))).toEqual({
			i18n_revision: 1,
			name: {
				$ref: 'Kiteschule Nord',
			},
			name_en: 'Kiteschule Nord',
			name_fr: 'Kiteschule Nord',
			name_source_locale: null,
		})
		expect(publish.mock.calls[0]?.[1]).toEqual({
			revision: 1,
			row_id: id(5),
			table: 'i18n_school',
		})
	})

	it('asks again, at the same revision, when a save finds the translation still missing', async () => {
		await createSchool(6, 'Escola')
		publish.mockReset()

		await school.updateById(id(6), {
			name: 'Escola',
			status: 'closed',
		})

		expect(publish.mock.calls[0]?.[1]).toMatchObject({
			revision: 0,
		})
	})

	it('writes a nullable field as null and back', async () => {
		await createSchool(7, 'École', {
			description: null,
		})
		const withText = (await school.updateById(id(7), {
			description: 'Une école',
		})) as SchoolEntity
		const cleared = (await school.updateById(id(7), {
			description: null,
		})) as SchoolEntity
		const { rows } = await database.$client.query(
			`select description, description_source_locale, i18n_revision from i18n_school where school_id = '${id(7)}'`,
		)

		expect(withText.description).toBe('Une école')
		expect(cleared.description).toBeNull()
		expect(rows[0]).toEqual({
			description: null,
			description_source_locale: null,
			i18n_revision: 2,
		})
	})

	it('upserts under the same rule: same reference keeps, another replaces', async () => {
		await createSchool(8, 'École')
		await translateName(8, 0, 'fr', {
			en: 'School',
		})

		await school.upsert({
			data: {
				name: 'École',
				organization_id: ORG,
				school_id: id(8),
				status: 'open',
			},
			target: [
				'school_id',
			],
		})
		expect((await stored(id(8)))?.name).toEqual({
			$ref: 'École',
			en: 'School',
			fr: 'École',
		})

		await school.upsertMany({
			data: [
				{
					name: 'École Nouvelle',
					organization_id: ORG,
					school_id: id(8),
					status: 'open',
				},
				{
					name: 'Autre',
					organization_id: ORG,
					school_id: id(9),
					status: 'open',
				},
			],
			target: [
				'school_id',
			],
		})
		expect(await stored(id(8))).toMatchObject({
			i18n_revision: 1,
			name: {
				$ref: 'École Nouvelle',
			},
			name_source_locale: null,
		})
		expect(await stored(id(9))).toMatchObject({
			i18n_revision: 0,
			name: {
				$ref: 'Autre',
			},
		})
	})

	it('requests the translation on the refetching writes too (with)', async () => {
		const inserted = (await school.insert(
			{
				name: 'Avec',
				organization_id: ORG,
				school_id: id(13),
				status: 'open',
			},
			{
				with: {
					courses: true,
				},
			},
		)) as SchoolEntity & {
			courses: unknown[]
		}
		const updated = (await school.updateById(
			id(13),
			{
				name: 'With',
			},
			{
				with: {
					courses: true,
				},
			},
		)) as SchoolEntity
		const upserted = (await school.upsert({
			data: {
				name: 'Con',
				organization_id: ORG,
				school_id: id(13),
				status: 'open',
			},
			target: [
				'school_id',
			],
			with: {
				courses: true,
			},
		})) as SchoolEntity

		expect(inserted.courses).toEqual([])
		expect(updated.name).toBe('With')
		expect(upserted.name).toBe('Con')
		expect(publish.mock.calls.map((call) => call[1].revision)).toEqual([
			0,
			1,
			2,
		])
	})

	it('refuses an upsert targeting an i18n field', async () => {
		await expect(
			school.upsert({
				data: {
					name: 'x',
					organization_id: ORG,
					school_id: id(10),
					status: 'open',
				},
				target: [
					'name',
				],
			}),
		).rejects.toThrow('cannot target the i18n field "name"')
	})

	it('inserts many and updates many, requesting one translation per row, returning only what was asked', async () => {
		const inserted = await school.insertMany(
			[
				{
					name: 'Un',
					organization_id: ORG,
					school_id: id(11),
					status: 'open',
				},
				{
					name: 'Deux',
					organization_id: ORG,
					school_id: id(12),
					status: 'open',
				},
			],
			{
				returning: {
					name: true,
				},
			},
		)

		expect(inserted).toEqual([
			{
				name: 'Un',
			},
			{
				name: 'Deux',
			},
		])
		expect(publish).toHaveBeenCalledTimes(2)
		publish.mockReset()

		const updated = await school.updateMany({
			data: {
				name: 'Same',
			},
			returning: {
				school_id: true,
			},
			where: (fields: Record<string, Column>, { inArray }: never) =>
				(inArray as (column: Column, values: string[]) => SQL)(
					fields.school_id as Column,
					[
						id(11),
						id(12),
					],
				),
		})

		expect(updated).toHaveLength(2)
		expect(Object.keys(updated[0] as object)).toEqual([
			'school_id',
		])
		expect(publish.mock.calls.map((call) => call[1].revision)).toEqual([
			1,
			1,
		])
	})

	it('refuses a write naming a column the repository keeps', async () => {
		await expect(
			school.insert({
				name: 'x',
				name_source_locale: 'en',
				organization_id: ORG,
				school_id: id(14),
				status: 'open',
			}),
		).rejects.toThrow('which the repository keeps for the i18n field "name"')
		expect(await stored(id(14))).toBeUndefined()
	})
})

describe('i18n — reads', () => {
	beforeEach(async () => {
		await createSchool(20, 'Zéphyr')
		await createSchool(21, 'Alizé')
		await createSchool(22, 'Mistral')
		await translateName(20, 0, 'fr', {
			en: 'Breeze',
		})
		await course.insert({
			course_id: courseId(30),
			school_id: id(20),
			title: 'Initiation',
		})
		await i18n.applyTranslations('i18n_course', courseId(30), 0, {
			title: {
				sourceLocale: 'fr',
				texts: {
					en: 'Beginners',
				},
			},
		})
	})

	it("projects into the reader's locale, the reference standing in until it is translated", async () => {
		const breeze = (await en(() => school.findById(id(20)))) as SchoolEntity
		const alize = (await en(() => school.findById(id(21)))) as SchoolEntity
		const own = (await fr(() => school.findById(id(20)))) as SchoolEntity

		expect(breeze.name).toBe('Breeze')
		expect(contentLocales(breeze).name).toEqual({
			locale: 'en',
			source_locale: 'fr',
			translated: true,
		})
		expect(alize.name).toBe('Alizé')
		expect(contentLocales(alize).name).toEqual({
			locale: null,
			source_locale: null,
			translated: false,
		})
		expect(own.name).toBe('Zéphyr')
		expect(contentLocales(own).name?.translated).toBe(false)
	})

	it('reads the reference when the operation has no locale, and inside readReference', async () => {
		const plain = (await school.findById(id(20))) as SchoolEntity
		const edit = (await en(() =>
			readReference(() => school.findById(id(20))),
		)) as SchoolEntity

		expect(plain.name).toBe('Zéphyr')
		expect(edit.name).toBe('Zéphyr')
		const byReference = await en(() =>
			readReference(() =>
				school.findPage({
					pagination: {
						limit: 1,
						mode: 'page',
						page: 1,
					},
					sort: [
						{
							direction: 'desc',
							field: 'name',
						},
					],
				}),
			),
		)

		expect(byReference.data.map((row) => (row as SchoolEntity).name)).toEqual([
			'Zéphyr',
		])
	})

	it('projects related rows by their own table', async () => {
		const found = (await en(() =>
			school.findById(id(20), {
				with: {
					courses: true,
				},
			}),
		)) as SchoolEntity & {
			courses: {
				title: string
			}[]
		}
		const back = (await en(() =>
			course.findById(courseId(30), {
				with: {
					school: true,
				},
			}),
		)) as {
			school: SchoolEntity
		}

		expect(found.courses[0]?.title).toBe('Beginners')
		expect(back.school.name).toBe('Breeze')
	})

	it('reads a column selection with its source, and hands back only what was asked', async () => {
		const row = await en(() =>
			school.findById(id(21), {
				columns: {
					name: true,
				},
			}),
		)

		expect(row).toEqual({
			name: 'Alizé',
		})
	})

	it("sorts, filters and searches a page in the reader's locale, untranslated rows by their reference", async () => {
		const page = await en(() =>
			school.findPage({
				pagination: {
					limit: 2,
					mode: 'cursor',
				},
				sort: [
					{
						direction: 'asc',
						field: 'name',
					},
				],
				where: {
					organization_id: ORG,
				},
			}),
		)

		expect(page.data.map((row) => (row as SchoolEntity).name)).toEqual([
			'Alizé',
			'Breeze',
		])

		const next = await en(() =>
			school.findPage({
				pagination: {
					cursor: {
						direction: 'next',
						value: page.meta.next_cursor as string,
					},
					limit: 2,
					mode: 'cursor',
				},
				sort: [
					{
						direction: 'asc',
						field: 'name',
					},
				],
			}),
		)

		expect(next.data.map((row) => (row as SchoolEntity).name)).toEqual([
			'Mistral',
		])

		// The order differs per locale, so a cursor does not cross locales.
		await expect(
			fr(() =>
				school.findPage({
					pagination: {
						cursor: {
							direction: 'next',
							value: page.meta.next_cursor as string,
						},
						limit: 2,
						mode: 'cursor',
					},
					sort: [
						{
							direction: 'asc',
							field: 'name',
						},
					],
				}),
			),
		).rejects.toMatchObject({
			code: 'database.cursor_sort_mismatch',
		})

		const filtered = await en(() =>
			school.findPage({
				filter: {
					name: {
						operator: 'in',
						values: [
							'Breeze',
							'Mistral',
						],
					},
				},
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
			}),
		)
		const searched = await fr(() =>
			school.findPage({
				pagination: {
					limit: 10,
					mode: 'page',
					page: 1,
				},
				search: {
					fields: [
						'name',
					],
					mode: 'contains',
					term: 'zé',
				},
			}),
		)

		expect(filtered.data.map((row) => (row as SchoolEntity).id).sort()).toEqual(
			[
				id(20),
				id(22),
			],
		)
		expect(searched.meta.total_items).toBe(2)

		const counts = await en(() =>
			school.countBy({
				by: 'status',
				search: {
					fields: [
						'name',
					],
					mode: 'starts_with',
					term: 'b',
				},
			}),
		)

		expect(counts).toEqual({
			by: {
				closed: 0,
				open: 1,
			},
			total: 1,
		})
	})

	it('reads a where or orderBy callback naming an i18n field in the locale', async () => {
		const found = await en(() =>
			school.findMany({
				orderBy: (fields: Record<string, Column>, { desc }: never) => [
					(desc as (column: Column) => SQL)(fields.name as Column),
				],
				where: (fields: Record<string, Column>, { eq }: never) =>
					(eq as (column: Column, value: string) => SQL)(
						fields.name as Column,
						'Breeze',
					),
			}),
		)

		expect(found.map((row) => (row as SchoolEntity).id)).toEqual([
			id(20),
		])
	})

	it('sorts and searches by the reference with no locale, or in a locale the field is not kept in', async () => {
		const page = (await school.findPage({
			pagination: {
				limit: 3,
				mode: 'page',
				page: 1,
			},
			sort: [
				{
					direction: 'asc',
					field: 'name',
				},
			],
		})) as {
			data: SchoolEntity[]
		}
		const italian = (await runInLocale('it', () =>
			school.findPage({
				pagination: {
					limit: 3,
					mode: 'page',
					page: 1,
				},
				search: {
					fields: [
						'name',
					],
					mode: 'exact',
					term: 'zéphyr',
				},
			}),
		)) as {
			data: SchoolEntity[]
		}

		expect(page.data.map((row) => row.name)).toEqual([
			'Alizé',
			'Mistral',
			'Zéphyr',
		])
		expect(italian.data.map((row) => row.id)).toEqual([
			id(20),
		])
	})

	it('refuses to sort by a field kept without per-locale columns', async () => {
		await expect(
			en(() =>
				school.findPage({
					pagination: {
						limit: 1,
						mode: 'page',
						page: 1,
					},
					sort: [
						{
							direction: 'asc',
							field: 'description',
						},
					],
				}),
			),
		).rejects.toThrow('queryable: false')
	})
})

describe('i18n — applyTranslations and the translator side', () => {
	it('applies only at the revision it was asked for; the detected locale takes the reference as typed', async () => {
		await createSchool(40, 'Plage')

		expect(
			await translateName(40, 3, 'fr', {
				en: 'Beach',
			}),
		).toBe(false)
		expect(
			await translateName(40, 0, 'fr', {
				en: 'Beach',
				fr: 'HACKED',
			}),
		).toBe(true)
		expect(await stored(id(40))).toMatchObject({
			name: {
				$ref: 'Plage',
				en: 'Beach',
				fr: 'Plage',
			},
			name_source_locale: 'fr',
		})
		expect(await i18n.applyTranslations('i18n_school', id(40), 0, {})).toBe(
			true,
		)
	})

	it('keeps a language the product does not serve as the reference only, and fills every served locale', async () => {
		await createSchool(41, 'Spiaggia')
		await translateName(41, 0, 'it', {
			...ALL_BUT_FR,
			fr: 'Plage',
		})

		expect(await stored(id(41))).toMatchObject({
			name: {
				$ref: 'Spiaggia',
				fr: 'Plage',
			},
			name_source_locale: 'it',
		})
		expect(await i18n.translationSource('i18n_school', id(41))).toBeUndefined()
	})

	it('refuses a table without i18n fields, naming those that have them', async () => {
		await expect(i18n.translationSource('nope', id(1))).rejects.toThrow(
			'known: i18n_course, i18n_school',
		)
	})

	it('reads what a row still misses, with the hints, and nothing for a removed one', async () => {
		await createSchool(42, 'Plage', {
			description: 'Belle plage',
		})
		await i18n.applyTranslations('i18n_school', id(42), 0, {
			description: {
				sourceLocale: 'fr',
				texts: {
					de: 'a',
					en: 'b',
					es: 'c',
					'pt-br': 'd',
				},
			},
		})

		expect(await i18n.translationSource('i18n_school', id(42))).toEqual({
			fields: [
				{
					field: 'name',
					hints: {
						context: 'Name of a language school — a proper noun',
					},
					missing: [
						'pt-br',
						'en',
						'es',
						'fr',
						'de',
					],
					sourceLocale: null,
					text: 'Plage',
				},
			],
			revision: 0,
			rowId: id(42),
			table: 'i18n_school',
		})

		await school.softDeleteById(id(42))
		expect(await i18n.translationSource('i18n_school', id(42))).toBeUndefined()
		expect(await i18n.translationSource('i18n_school', id(43))).toBeUndefined()
	})

	it('re-requests every row still missing a locale, page by page', async () => {
		await createSchool(50, 'A')
		await createSchool(51, 'B')
		await createSchool(52, 'C')
		await translateName(51, 0, 'fr', ALL_BUT_FR)
		publish.mockReset()

		expect(
			await i18n.requestTranslations('i18n_school', {
				batch: 1,
			}),
		).toBe(2)
		expect(publish.mock.calls.map((call) => call[1].row_id)).toEqual([
			id(50),
			id(52),
		])
	})
})

describe('i18n — the translation worker against the database', () => {
	/** A model that detects Spanish and translates as "<text> (<locale>)". */
	async function worker() {
		const provider = scriptedAiProvider([
			({ user }) => {
				const { texts } = JSON.parse(
					user.slice('<input>'.length, -'</input>'.length),
				) as {
					texts: {
						key: string
						target_locales: string[]
						text: string
					}[]
				}

				return {
					texts: texts.map((entry) => ({
						detected_locale: 'es',
						key: entry.key,
						translations: entry.target_locales
							.filter((locale) => locale !== 'es')
							.map((locale) => ({
								locale,
								text: `${entry.text} (${locale})`,
							})),
					})),
				}
			},
		])
		const moduleRef = await Test.createTestingModule({
			imports: [
				AiModule.register({
					roles: {
						translator: {
							provider,
						},
					},
				}),
			],
		}).compile()
		const idempotency = new MemoryTranslationIdempotency()

		return {
			provider,
			service: new TranslationService(i18n, moduleRef.get(AiService), {
				cache: new MemoryTranslationCache(),
				glossary: [],
				idempotency: () => idempotency,
				limits: {},
				role: 'translator',
			}),
		}
	}

	it('detects the reference, fills every locale, then reads in each', async () => {
		await createSchool(70, 'Viento del Sur')

		const request = publish.mock.calls[0]?.[1]
		const { provider, service: translation } = await worker()

		expect(await translation.handle(request)).toBe('applied')
		expect(await translation.handle(request)).toBe('duplicate')
		expect(provider.requests).toHaveLength(1)
		expect(await stored(id(70))).toMatchObject({
			name: {
				$ref: 'Viento del Sur',
				de: 'Viento del Sur (de)',
				en: 'Viento del Sur (en)',
				es: 'Viento del Sur',
				fr: 'Viento del Sur (fr)',
				'pt-br': 'Viento del Sur (pt-br)',
			},
			name_source_locale: 'es',
		})

		const portuguese = (await runInLocale('pt-br', () =>
			school.findById(id(70)),
		)) as SchoolEntity

		expect(portuguese.name).toBe('Viento del Sur (pt-br)')
		expect(contentLocales(portuguese).name).toEqual({
			locale: 'pt-br',
			source_locale: 'es',
			translated: true,
		})
	})

	it('drops the request of a text edited since: the edit brings its own', async () => {
		await createSchool(71, 'Antes')

		const old = publish.mock.calls[0]?.[1]

		await school.updateById(id(71), {
			name: 'Después',
		})

		const fresh = publish.mock.calls[1]?.[1]
		const { service: translation } = await worker()

		expect(await translation.handle(old)).toBe('stale')
		expect(await translation.handle(fresh)).toBe('applied')
		expect((await stored(id(71)))?.name).toMatchObject({
			$ref: 'Después',
			en: 'Después (en)',
			es: 'Después',
		})
	})
})

describe('i18n — a PublisherService from a second installed copy', () => {
	it('is found by its class name when the class identity differs', async () => {
		const published = vi.fn()

		// Another copy of @turystack/nestjs-events: same name, another class.
		class PublisherService {
			publish = published
		}

		const moduleRef = await Test.createTestingModule({
			imports: [
				DatabaseModule.register(
					{
						adapter: 'postgresql',
						postgresql: {
							url: URL,
						},
						schemaResolver: schema,
					},
					{
						tables: tables as never,
					},
				),
			],
			providers: [
				SchoolService,
				PublisherService,
			],
		}).compile()

		await moduleRef.get(SchoolService).school.insert({
			name: 'Copie',
			organization_id: ORG,
			school_id: id(62),
			status: 'open',
		})

		expect(published).toHaveBeenCalledTimes(1)
		await moduleRef.close()
	})
})

describe('i18n — without a publisher', () => {
	it('refuses the i18n write before it reaches the database', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				DatabaseModule.register(
					{
						adapter: 'postgresql',
						postgresql: {
							url: URL,
						},
						schemaResolver: schema,
					},
					{
						tables: tables as never,
					},
				),
			],
			providers: [
				SchoolService,
			],
		}).compile()
		const bare = moduleRef.get(SchoolService).school

		await expect(
			bare.insert({
				name: 'x',
				organization_id: ORG,
				school_id: id(60),
				status: 'open',
			}),
		).rejects.toThrow('which this app does not provide')
		expect(await stored(id(60))).toBeUndefined()

		// A write that names no i18n field needs no publisher.
		await createSchool(61, 'École')
		await expect(
			bare.updateById(id(61), {
				status: 'closed',
			}),
		).resolves.toBeDefined()

		await moduleRef.close()
	})
})
