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
	srt_member: schema.table({
		deleted_at: schema.timestamp(),
		member_id: schema.id('mem'),
		name: schema.text().notNull(),
		organization_id: schema.idRef('org'),
		school_id: schema.idRef('sch'),
		vault_id: schema.idRef('vlt'),
	}),
	srt_organization: schema.table({
		deleted_at: schema.timestamp(),
		name: schema.text().notNull(),
		organization_id: schema.id('org'),
	}),
	srt_school: schema.table({
		name: schema
			.i18nText([
				'pt-br',
				'en',
			])
			.notNull(),
		school_id: schema.id('sch'),
	}),
	// The other side of a to-one: the key is here, with no unique index.
	srt_subscription: schema.table({
		active: schema.boolean(),
		amount: schema.numeric(),
		deleted_at: schema.timestamp(),
		expires_at: schema.timestamp({
			withTimezone: true,
		}),
		member_id: schema.idRef('mem').notNull(),
		points: schema.bigint({
			mode: 'bigint',
		}),
		rate: schema.doublePrecision(),
		rating: schema.integer(),
		renews_on: schema.date(),
		starts_at: schema.timestamp({
			mode: 'string',
		}),
		steps: schema.bigint({
			mode: 'number',
		}),
		subscription_id: schema.id('sbn'),
	}),
	srt_vault: schema.table({
		code: schema.text().notNull(),
		organization_id: schema.text().notNull(),
		vault_id: schema.id('vlt'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		memberRelations: relations(tables.srt_member, ({ one }) => ({
			organization: one(tables.srt_organization, {
				fields: [
					tables.srt_member.organization_id,
				],
				references: [
					tables.srt_organization.organization_id,
				],
			}),
			school: one(tables.srt_school, {
				fields: [
					tables.srt_member.school_id,
				],
				references: [
					tables.srt_school.school_id,
				],
			}),
			subscription: one(tables.srt_subscription),
			vault: one(tables.srt_vault, {
				fields: [
					tables.srt_member.vault_id,
				],
				references: [
					tables.srt_vault.vault_id,
				],
			}),
		})),
		subscriptionRelations: relations(tables.srt_subscription, ({ one }) => ({
			member: one(tables.srt_member, {
				fields: [
					tables.srt_subscription.member_id,
				],
				references: [
					tables.srt_member.member_id,
				],
			}),
		})),
	}),
)

const tables = materializeSchema(databaseSchema(createSchemaBuilder()))

const databaseTables = defineDatabaseTables(databaseSchema, {
	srt_member: {
		softDelete: 'deleted_at',
	},
	srt_organization: {
		softDelete: 'deleted_at',
	},
	srt_subscription: {
		softDelete: 'deleted_at',
	},
	srt_vault: {
		readers: defineReaders(tables.srt_vault, {
			system: () => undefined,
			team: (fields, reader, { eq }) =>
				eq(fields.organization_id, reader.organization_id),
		}),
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
		@InjectRepository('srt_member') readonly srt_member: TableRepository,
		@InjectRepository('srt_organization')
		readonly srt_organization: TableRepository,
		@InjectRepository('srt_school') readonly srt_school: TableRepository,
		@InjectRepository('srt_subscription')
		readonly srt_subscription: TableRepository,
		@InjectRepository('srt_vault') readonly srt_vault: TableRepository,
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

type Data<TName extends Name> = Partial<
	Omit<Registry['schema'][TName]['$inferInsert'], 'is_test'>
>

const placeMember = (name: string, data: Data<'srt_member'> = {}) =>
	repositoryOf('srt_member').insert({
		name,
		...data,
	})

const placeOrganization = (name: string, data: Data<'srt_organization'> = {}) =>
	repositoryOf('srt_organization').insert({
		name,
		...data,
	})

type MemberPage = Parameters<
	RepositoryFor<Registry, Tables, 'srt_member'>['findPage']
>[0]
type Options = Omit<MemberPage, 'pagination' | 'relatedSort' | 'sort'>

/** Every name a member's list can be sorted by here. */
const findMembers = (
	pagination: MemberPage['pagination'],
	sort: readonly {
		direction: 'asc' | 'desc'
		field: string
	}[],
	options: Options = {},
) =>
	repositoryOf('srt_member').findPage({
		...options,
		pagination,
		relatedSort: {
			active: ({ subscription }) => subscription.active,
			amount: ({ subscription }) => subscription.amount,
			expires_at: ({ subscription }) => subscription.expires_at,
			organization_name: ({ organization }) => organization.name,
			points: ({ subscription }) => subscription.points,
			rate: ({ subscription }) => subscription.rate,
			rating: ({ subscription }) => subscription.rating,
			renews_on: ({ subscription }) => subscription.renews_on,
			school_name: ({ school }) => school.name,
			starts_at: ({ subscription }) => subscription.starts_at,
			steps: ({ subscription }) => subscription.steps,
			vault_code: ({ vault }) => vault.code,
		},
		sort: sort as never,
	})

const by = (field: string, direction: 'asc' | 'desc' = 'asc') => [
	{
		direction,
		field,
	},
]

/** The ids of every row, walked by cursor to the end and back again. */
async function walk(
	sort: Parameters<typeof findMembers>[1],
	options: Options = {},
	limit = 2,
) {
	const forward: string[][] = []
	const backward: string[][] = []
	let cursor: string | undefined
	let previous: string | undefined

	do {
		const { data, meta } = await findMembers(
			{
				limit,
				mode: 'cursor',
				...(cursor && {
					cursor: {
						direction: 'next',
						value: cursor,
					},
				}),
			},
			sort,
			options,
		)

		forward.push(data.map((member) => member.member_id))
		cursor = (
			meta as {
				next_cursor?: string
			}
		).next_cursor
		previous = (
			meta as {
				previous_cursor?: string
			}
		).previous_cursor
	} while (cursor)

	while (previous) {
		const { data, meta } = await findMembers(
			{
				cursor: {
					direction: 'previous',
					value: previous,
				},
				limit,
				mode: 'cursor',
			},
			sort,
			options,
		)

		backward.unshift(data.map((member) => member.member_id))
		previous = (
			meta as {
				previous_cursor?: string
			}
		).previous_cursor
	}

	return {
		backward,
		forward,
	}
}

/** The names of one page holding everything. */
const namesBy = async (
	sort: Parameters<typeof findMembers>[1],
	options: Options = {},
) => {
	const { data } = await findMembers(
		{
			limit: 50,
			mode: 'page',
			page: 1,
		},
		sort,
		options,
	)

	return data.map((member) => member.name)
}

describe('findPage sorted by a to-one relation, on a real server', () => {
	/** Eleven members: values that repeat, NULLs, and no subscription at all. */
	async function placeSubscriptions() {
		const instants = [
			'2026-03-01 10:00:00.000001+00',
			'2026-03-01 10:00:00.000002+00',
			'2026-03-01 10:00:00.000002+00',
			null,
			'2025-12-31 23:59:59.999999+00',
			'2026-03-01 10:00:00.000001+00',
			null,
			'infinity',
			'2026-03-01 10:00:00.000002+00',
		]

		for (const [index, instant] of [
			...instants,
			undefined,
			undefined,
		].entries()) {
			const member = await placeMember(`m${index}`)

			if (instant === undefined) {
				continue
			}

			const subscription = await repositoryOf('srt_subscription').insert({
				active: index % 3 === 0 ? null : index % 2 === 0,
				amount: index % 4 === 0 ? null : `${index % 3}.10`,
				member_id: member.member_id,
				points: index % 4 === 1 ? null : 9_007_199_254_740_993n - BigInt(index),
				rate: index % 4 === 2 ? null : (index % 3) / 3,
				rating: index % 4 === 3 ? null : index % 3,
				renews_on: index % 4 === 0 ? null : `2026-01-0${(index % 3) + 1}`,
				steps: index % 5 === 0 ? null : index % 3,
			})

			// Microseconds a `Date` would lose.
			await pool.query(
				'update srt_subscription set expires_at = $1, starts_at = $1::timestamptz at time zone $2 where subscription_id = $3',
				[
					instant,
					'UTC',
					subscription.subscription_id,
				],
			)
		}
	}

	it.each(
		[
			'active',
			'amount',
			'expires_at',
			'points',
			'rate',
			'rating',
			'renews_on',
			'starts_at',
			'steps',
		].flatMap((field) => [
			[
				field,
				'asc',
			] as const,
			[
				field,
				'desc',
			] as const,
		]),
	)(
		'answers a left join ordered by %s %s, in pages and by cursor, both ways',
		async (field, direction) => {
			await placeSubscriptions()

			const { rows } = await pool.query(
				`select m.member_id from srt_member m left join srt_subscription s using (member_id) order by s.${field} ${direction} nulls last, m.member_id`,
			)
			const expected = rows.map((row) => row.member_id)
			const pages = await Promise.all(
				[
					1,
					2,
					3,
				].map((page) =>
					findMembers(
						{
							limit: 4,
							mode: 'page',
							page,
						},
						by(field, direction),
					),
				),
			)
			const { backward, forward } = await walk(by(field, direction))

			expect(expected).toHaveLength(11)
			expect(
				pages.flatMap(({ data }) => data.map((member) => member.member_id)),
			).toEqual(expected)
			expect(pages[0]?.meta).toMatchObject({
				total_items: 11,
				total_pages: 3,
			})
			expect(forward.flat()).toEqual(expected)
			// Back from the last page: every page but that one, as it was.
			expect(backward).toEqual(forward.slice(0, -1))
		},
	)

	it('ties and mixes with columns of the table, with where, filter and with', async () => {
		const [acme, zeta] = [
			await placeOrganization('Acme'),
			await placeOrganization('Zeta'),
		]

		for (const [name, organization_id] of [
			[
				'bia',
				zeta.organization_id,
			],
			[
				'ana',
				zeta.organization_id,
			],
			[
				'caio',
				acme.organization_id,
			],
			[
				'davi',
				null,
			],
			[
				'eva',
				acme.organization_id,
			],
		] as const) {
			await placeMember(name, {
				organization_id,
			})
		}

		const sort = [
			...by('organization_name', 'desc'),
			...by('name'),
		]

		await expect(namesBy(sort)).resolves.toEqual([
			'ana',
			'bia',
			'caio',
			'eva',
			'davi',
		])

		const scoped = await findMembers(
			{
				limit: 2,
				mode: 'page',
				page: 1,
			},
			sort,
			{
				filter: {
					name: {
						operator: 'not_in',
						values: [
							'ana',
						],
					},
				},
				where: (fields, { related, isNotNull, and }) =>
					and(isNotNull(fields.organization_id), related.organization.some()),
				with: {
					organization: true,
				},
			} as Options,
		)

		expect(
			(
				scoped.data as unknown as {
					name: string
					organization: {
						name: string
					}
				}[]
			).map((member) => [
				member.name,
				member.organization.name,
			]),
		).toEqual([
			[
				'bia',
				'Zeta',
			],
			[
				'caio',
				'Acme',
			],
		])
		expect(scoped.meta).toMatchObject({
			total_items: 3,
		})
		// The value read for the cursor is not part of the row.
		const cursorPage = await findMembers(
			{
				limit: 1,
				mode: 'cursor',
			},
			sort,
		)

		expect(Object.keys(cursorPage.data[0] as object).sort()).toEqual([
			'deleted_at',
			'is_test',
			'member_id',
			'name',
			'organization_id',
			'school_id',
			'vault_id',
		])
	})

	it('keeps one row per member where the other side holds several, the first by key', async () => {
		const [ana, bia] = [
			await placeMember('ana'),
			await placeMember('bia'),
		]
		const subscribe = (member_id: typeof ana.member_id, rating: number) =>
			repositoryOf('srt_subscription').insert({
				member_id,
				rating,
			})

		const placed = [
			await subscribe(ana.member_id, 1),
			await subscribe(ana.member_id, 9),
			await subscribe(ana.member_id, 5),
		]

		await subscribe(bia.member_id, 6)

		const first = placed.sort((left, right) =>
			left.subscription_id < right.subscription_id ? -1 : 1,
		)[0]

		await expect(namesBy(by('rating'))).resolves.toEqual(
			Number(first?.rating) < 6
				? [
						'ana',
						'bia',
					]
				: [
						'bia',
						'ana',
					],
		)
		expect((await walk(by('rating'), {}, 1)).forward).toHaveLength(2)
	})

	it('sorts by NULL, and keeps, the row whose related row was removed', async () => {
		const [acme, zeta] = [
			await placeOrganization('Acme'),
			await placeOrganization('Zeta'),
		]

		await placeMember('ana', {
			organization_id: acme.organization_id,
		})
		await placeMember('bia', {
			organization_id: zeta.organization_id,
		})
		await repositoryOf('srt_organization').softDeleteById(acme.organization_id)

		await expect(namesBy(by('organization_name'))).resolves.toEqual([
			'bia',
			'ana',
		])
		await expect(
			namesBy(by('organization_name'), {
				withDeleted: true,
			}),
		).resolves.toEqual([
			'ana',
			'bia',
		])
	})

	it('sorts by NULL, and keeps, the row whose related row is a test one', async () => {
		const [acme, zeta] = [
			await placeOrganization('Acme'),
			await placeOrganization('Zeta'),
		]

		await placeMember('ana', {
			organization_id: acme.organization_id,
		})
		await placeMember('bia', {
			organization_id: zeta.organization_id,
		})
		await pool.query(
			'update srt_organization set is_test = true where organization_id = $1',
			[
				acme.organization_id,
			],
		)

		await expect(namesBy(by('organization_name'))).resolves.toEqual([
			'bia',
			'ana',
		])
		await expect(
			runInTest(() => namesBy(by('organization_name'))),
		).resolves.toEqual([
			'ana',
			'bia',
		])
	})

	it('sorts by NULL what the reader cannot see, in the page and in its cursor', async () => {
		const vaults = await repositoryOf('srt_vault').insertMany(
			[
				{
					code: 'a-secret-of-b',
					organization_id: 'org_b',
				},
				{
					code: 'm',
					organization_id: 'org_a',
				},
				{
					code: 'z',
					organization_id: 'org_a',
				},
			],
			{
				unscoped: true,
			},
		)

		for (const vault of vaults) {
			await placeMember(vault.code, {
				vault_id: vault.vault_id,
			})
		}

		const reader = {
			kind: 'team',
			organization_id: 'org_a',
		} as const

		await expect(
			namesBy(by('vault_code'), {
				reader,
			}),
		).resolves.toEqual([
			'm',
			'z',
			'a-secret-of-b',
		])
		await expect(
			namesBy(by('vault_code'), {
				reader: {
					kind: 'system',
				},
			}),
		).resolves.toEqual([
			'a-secret-of-b',
			'm',
			'z',
		])

		const { forward } = await walk(
			by('vault_code'),
			{
				reader,
			},
			1,
		)

		expect(forward).toHaveLength(3)

		const { meta } = await findMembers(
			{
				limit: 1,
				mode: 'cursor',
			},
			by('vault_code', 'desc'),
			{
				reader,
				where: {
					name: 'a-secret-of-b',
				},
			},
		)

		expect(meta).toMatchObject({
			has_more: false,
		})

		// Refused before a statement, as a `with` that reaches the table is.
		await expect(namesBy(by('vault_code'))).rejects.toThrow(
			/relatedSort by vault on "srt_member" reaches "srt_vault", which declares readers, and the call has no reader/,
		)
		await expect(
			namesBy(by('vault_code'), {
				reader: {
					kind: 'operator',
				},
			}),
		).rejects.toThrow(/not "operator"/)
	})

	it('reads an i18n field in the locale of the reader, whose cursor another locale refuses', async () => {
		const school = repositoryOf('srt_school')
		const place = async (portuguese: string, english: string) => {
			const { school_id } = await runInLocale('pt-br', () =>
				school.insert({
					name: portuguese,
				}),
			)

			await pool.query(
				`update srt_school set name = name || jsonb_build_object('en', $1::text) where school_id = $2`,
				[
					english,
					school_id,
				],
			)
			await placeMember(portuguese, {
				school_id,
			})
		}

		await place('Alfa', 'Zulu')
		await place('Zeta', 'Alpha')

		await expect(
			runInLocale('pt-br', () => namesBy(by('school_name'))),
		).resolves.toEqual([
			'Alfa',
			'Zeta',
		])
		await expect(
			runInLocale('en', () => namesBy(by('school_name'))),
		).resolves.toEqual([
			'Zeta',
			'Alfa',
		])

		const { meta } = await runInLocale('en', () =>
			findMembers(
				{
					limit: 1,
					mode: 'cursor',
				},
				by('school_name'),
			),
		)

		await expect(
			runInLocale('pt-br', () =>
				findMembers(
					{
						cursor: {
							direction: 'next',
							value: (
								meta as {
									next_cursor: string
								}
							).next_cursor,
						},
						limit: 1,
						mode: 'cursor',
					},
					by('school_name'),
				),
			),
		).rejects.toMatchObject({
			code: 'database.cursor_sort_mismatch',
		})
	})

	it('walks by reference where the related value is too long for a cursor', async () => {
		for (const letter of [
			'c',
			'a',
			'b',
		]) {
			const { organization_id } = await placeOrganization(letter.repeat(5000))

			await placeMember(letter, {
				organization_id,
			})
		}

		await placeMember('none')

		const expected = await namesBy(by('organization_name'))
		const { backward, forward } = await walk(by('organization_name'), {}, 1)

		expect(expected).toEqual([
			'a',
			'b',
			'c',
			'none',
		])
		expect(forward).toHaveLength(4)
		expect(backward).toEqual(forward.slice(0, -1))
	})

	it('refuses a cursor whose value the related column cannot hold', async () => {
		const forged = Buffer.from(
			JSON.stringify({
				signature: 'subscription.rating:asc,member_id:asc',
				table: 'srt_member',
				values: [
					'five',
					'mem_0000000000000000000000AB',
				],
				version: 1,
			}),
		).toString('base64url')

		await expect(
			findMembers(
				{
					cursor: {
						direction: 'next',
						value: forged,
					},
					limit: 1,
					mode: 'cursor',
				},
				by('rating'),
			),
		).rejects.toMatchObject({
			code: 'database.invalid_cursor',
		})
	})
})
