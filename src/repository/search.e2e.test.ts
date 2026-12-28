import { Injectable } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import type { SearchMode } from '@turystack/query-dsl'
import { getTableColumns, type SQL, type SQLWrapper, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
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
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { InjectRepository } from '@/inject-repository.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { runInLocale } from '@/i18n/i18n.locale.js'
import { I18N_EXTENSION_SQL } from '@/i18n/i18n.migration.js'
import { matchesTerm, searchCondition } from '@/repository/find-page.js'
import type { TableRepository } from '@/repository/table-repository.js'
import { schemaStatements } from '@/testing/schema-statements.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	sch_person: schema.table({
		badge: schema.integer().notNull(),
		external_id: schema.uuid().notNull(),
		name: schema.text(),
		nickname: schema.text(),
		person_id: schema.id('per'),
		status: schema
			.text({
				enum: [
					'active',
					'blocked',
				],
			})
			.notNull(),
		title: schema
			.i18nText(
				[
					'pt-br',
					'en',
				],
				{
					search: true,
					// Leaves the trigram index alone on the column, for the plan below.
					sort: false,
				},
			)
			.notNull(),
	}),
}))

const databaseRelations = defineDatabaseRelations(databaseSchema, () => ({}))

const { sch_person: person } = materializeSchema(
	databaseSchema(createSchemaBuilder()),
)

@Injectable()
class Service {
	constructor(
		@InjectRepository('sch_person') readonly sch_person: TableRepository,
	) {}
}

let app: TestingModule
let pool: pg.Pool
let repository: TableRepository

const drop = () => pool.query('drop table if exists sch_person cascade')

beforeAll(async () => {
	pool = new pg.Pool({
		connectionString: URL,
	})
	await drop()
	await pool.query(I18N_EXTENSION_SQL)

	for (const statement of schemaStatements(databaseSchema)) {
		await pool.query(statement)
	}

	app = await Test.createTestingModule({
		imports: [
			DatabaseModule.register({
				adapter: 'postgresql',
				postgresql: {
					url: URL,
				},
				relationsResolver: databaseRelations,
				schemaResolver: databaseSchema,
			}),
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
	repository = app.get(Service).sch_person
})

beforeEach(async () => {
	await pool.query('truncate sch_person')
})

afterAll(async () => {
	await app?.close()
	await drop()
	await pool?.end()
})

let badge = 0

/** One person per name, titled as named unless said otherwise. */
async function place(
	...people: (
		| string
		| {
				name: string | null
				nickname?: string
				title?: string
		  }
	)[]
) {
	for (const given of people) {
		const data =
			typeof given === 'string'
				? {
						name: given,
					}
				: given
		badge += 1

		await repository.insert({
			badge,
			external_id: `0b0e7a52-6f0e-4c1e-9d6b-${String(badge).padStart(12, '0')}`,
			status: 'active',
			title: data.name ?? 'untitled',
			...data,
		})
	}
}

/** What `findPage` finds, held to what `countBy` counts for the same search. */
async function search(
	term: string,
	mode: SearchMode = 'contains',
	fields = [
		'name',
	],
): Promise<(string | null)[]> {
	const options = {
		search: {
			fields,
			mode,
			term,
		},
	}
	const page = await repository.findPage({
		...options,
		pagination: {
			limit: 100,
			mode: 'page',
			page: 1,
		},
	})
	const counts = await repository.countBy({
		...options,
		by: 'status',
	})

	expect(page.meta).toMatchObject({
		total_items: page.data.length,
	})
	expect(counts.total).toBe(page.data.length)

	return (
		page.data as {
			name: string | null
		}[]
	)
		.map((row) => row.name)
		.sort()
}

/** The names a hand-written condition selects, in the order asked. */
async function selected(condition: SQL | undefined, order?: SQL) {
	const rows = await drizzle({
		client: pool,
	})
		.select({
			name: person.name,
		})
		.from(person)
		.where(condition)
		.orderBy(order ?? sql`${person.name}`)

	return rows.map((row) => row.name)
}

describe('search ignores accents and case', () => {
	it.each([
		'joao goncalves',
		'João Gonçalves',
		'JOÃO GONÇALVES',
		'JOAO GONCALVES',
		'Joao Gonçalves',
		'João Gonçalves'.normalize('NFD'),
	])('finds accented and plain rows by %j', async (term) => {
		await place(
			'João Gonçalves',
			'joao goncalves',
			'JOÃO GONÇALVES',
			'João Gomes',
		)

		const found = [
			'JOÃO GONÇALVES',
			'João Gonçalves',
			'joao goncalves',
		].sort()

		expect(await search(term)).toEqual(found)
		expect(await search(term, 'exact')).toEqual(found)
		expect(await search(term, 'starts_with')).toEqual(found)
	})

	it.each([
		[
			'conceicao',
			'Conceição',
		],
		[
			'MUNOZ',
			'Muñoz',
		],
		[
			'muller',
			'Müller',
		],
		[
			'ELEVE',
			'élève',
		],
		[
			'iris',
			'Íris',
		],
		[
			'novak sima',
			'Novák Šíma',
		],
		[
			'lodz',
			'Łódź'.replace('Ł', 'L'),
		],
		[
			'stefanescu',
			'Ștefănescu',
		],
	])(
		'finds with %j the row %j, and the other way round',
		async (plain, accented) => {
			await place(accented, plain)

			const both = [
				accented,
				plain,
			].sort()

			expect(await search(plain)).toEqual(both)
			expect(await search(accented)).toEqual(both)
		},
	)

	it('leaves a letter that carries no accent as it is', async () => {
		await place('Straße', 'Strasse', 'Søren', 'Soren', 'Nguyễn')

		expect(await search('straße')).toEqual([
			'Straße',
		])
		expect(await search('strasse')).toEqual([
			'Strasse',
		])
		expect(await search('SØREN')).toEqual([
			'Søren',
		])
		// Outside the ranges a letter still finds itself.
		expect(await search('nguyễn')).toEqual([
			'Nguyễn',
		])
	})

	it('finds an emoji, alone and beside accents', async () => {
		await place('Pão 🏄🏽 de Açúcar', 'Pão de Açúcar')

		expect(await search('🏄🏽')).toEqual([
			'Pão 🏄🏽 de Açúcar',
		])
		expect(await search('pao 🏄🏽 de acucar')).toEqual([
			'Pão 🏄🏽 de Açúcar',
		])
	})
})

describe('search takes the term literally', () => {
	it.each([
		'%',
		'_',
		'\\',
		'.',
		'*',
		'(',
		'[a-z]',
		'^',
		'$',
		'|',
		'***',
		'(?i)',
		'\\d',
	])('finds %j only where it is written', async (term) => {
		await place('abc 123', `é${term}ü`)

		expect(await search(term)).toEqual([
			`é${term}ü`,
		])
		expect(await search(`e${term}u`, 'exact')).toEqual([
			`é${term}ü`,
		])
		expect(await search(`E${term}`, 'starts_with')).toEqual([
			`é${term}ü`,
		])
	})

	it('holds a long term to all of it', async () => {
		await place(
			'Associação de Navegação',
			'Associação de Navegadores',
			'A Associação de Navegação do Ceará',
		)

		expect(await search('associacao de navegacao')).toEqual([
			'A Associação de Navegação do Ceará',
			'Associação de Navegação',
		])
		expect(await search('associacao de navegacao', 'starts_with')).toEqual([
			'Associação de Navegação',
		])
		expect(await search('associacao de navega', 'exact')).toEqual([])
	})

	it('anchors by mode', async () => {
		await place('Ana', 'Ana Íris', 'Juliana', 'Ana\nÍris')

		expect(await search('ána', 'exact')).toEqual([
			'Ana',
		])
		expect(await search('ána', 'starts_with')).toEqual(
			[
				'Ana',
				'Ana Íris',
				'Ana\nÍris',
			].sort(),
		)
		expect(await search('iris', 'starts_with')).toEqual([])
		expect(await search('ána')).toHaveLength(4)
	})
})

describe('search across columns', () => {
	it('skips a null column without losing the row', async () => {
		await place(
			{
				name: null,
				nickname: 'Zé',
			},
			{
				name: 'José',
			},
		)

		const both = [
			'name',
			'nickname',
		]

		expect(await search('ze', 'contains', both)).toEqual([
			null,
		])
		expect(await search('jose', 'contains', both)).toEqual([
			'José',
		])
		expect(await search('ze', 'contains')).toEqual([])
	})

	it("reads an i18n field in the reader's locale, and by its reference", async () => {
		await place({
			name: 'school',
			title: 'Navegação à Vela',
		})
		await pool.query(
			`update sch_person set title = title || '{"en": "Résumé"}'`,
		)
		const inEnglish = (term: string) =>
			runInLocale('en', () =>
				search(term, 'contains', [
					'title',
				]),
			)

		expect(
			await search('navegacao a vela', 'exact', [
				'title',
			]),
		).toEqual([
			'school',
		])
		expect(await inEnglish('resume')).toEqual([
			'school',
		])
		expect(await inEnglish('navegacao')).toEqual([])
	})

	it('reads a column that is not text as text', async () => {
		await place('José')
		const [row] = (
			await pool.query('select badge, external_id, person_id from sch_person')
		).rows
		const columns = getTableColumns(person)
		const by = (field: keyof typeof columns, term: string) =>
			selected(
				searchCondition(columns, {
					fields: [
						field,
					],
					mode: 'exact',
					term,
				}),
			)

		expect(await by('badge', String(row.badge))).toEqual([
			'José',
		])
		expect(await by('external_id', row.external_id.toUpperCase())).toEqual([
			'José',
		])
		expect(await by('person_id', row.person_id)).toEqual([
			'José',
		])
	})
})

describe('matchesTerm in a hand-written query', () => {
	it('conditions any SQL that reads as text', async () => {
		await place(
			{
				name: 'João',
				nickname: 'Índio',
			},
			'Pedro',
		)

		expect(
			await selected(
				matchesTerm(
					sql`(${person.name} || ' ' || ${person.nickname})`,
					'joao indio',
					'exact',
				),
			),
		).toEqual([
			'João',
		])
	})

	it('orders by closeness', async () => {
		await place('Maria Anã', 'Ana Íris', 'Aná')
		const rank = (value: SQLWrapper) =>
			sql`case when ${matchesTerm(value, 'ana', 'exact')} then 0 when ${matchesTerm(value, 'ana', 'starts_with')} then 1 else 2 end`

		expect(
			await selected(matchesTerm(person.name, 'ana'), rank(person.name)),
		).toEqual([
			'Aná',
			'Ana Íris',
			'Maria Anã',
		])
	})
})

describe('search through a trigram index', () => {
	it('reads the plain index of an i18n field, whatever the term’s letters', async () => {
		await pool.query(`
			insert into sch_person (person_id, badge, external_id, status, title)
			select 'per_' || lpad(n::text, 24, '0'), n, gen_random_uuid(), 'active', jsonb_build_object('$ref', md5(n::text))
			from generate_series(1, 20000) as n
		`)
		await place('Prancha', 'Coração', 'Nuñez', 'Segurança')
		await pool.query('analyze sch_person')
		const database = drizzle({
			client: pool,
		})

		for (const [term, name] of [
			[
				'prancha',
				'Prancha',
			],
			[
				'coracao',
				'Coração',
			],
			[
				'nunez',
				'Nuñez',
			],
			[
				'seguranca',
				'Segurança',
			],
		] as const) {
			const condition = matchesTerm(sql.identifier('title_pt_br'), term)
			// Seq scan off: on 20 000 rows the planner may prefer it. What is
			// proved is that the index narrows — read whole, it would hand back
			// every row for the recheck to discard.
			const plan = await database.transaction(async (transaction) => {
				await transaction.execute(sql`set local enable_seqscan = off`)

				return transaction.execute(
					sql`explain (analyze, format json) select 1 from sch_person where ${condition}`,
				)
			})
			const [scan] = JSON.parse(JSON.stringify(plan.rows[0]))['QUERY PLAN'][0]
				.Plan.Plans

			expect(scan['Index Name']).toBe('sch_person_title_pt_br_trgm_idx')
			expect(scan['Actual Rows']).toBeLessThan(1000)
			expect(await selected(condition)).toEqual([
				name,
			])
		}
	})
})
