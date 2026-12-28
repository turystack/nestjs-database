import type { InferInsertModel, InferSelectModel, SQL } from 'drizzle-orm'
import { getTableConfig, IndexedColumn, PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, expectTypeOf, it } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import {
	expandI18nColumns,
	i18nDeclarationOf,
	i18nMetaOf,
	i18nText,
	localizedColumn,
} from '@/i18n/i18n.column.js'
import type {
	CreateInput,
	I18nColumnKeys,
	PageFilter,
	SearchColumn,
	SortColumn,
	TableRegistration,
	UpdateInput,
} from '@/repository/table-repository.types.js'

const LOCALES = [
	'pt-br',
	'en',
	'fr',
] as const

const schema = defineDatabaseSchema((s) => ({
	school: s.table(
		{
			description: s.i18nText(LOCALES, {
				queryable: false,
			}),
			name: s
				.i18nText(LOCALES, {
					search: true,
				})
				.notNull(),
			school_id: s.id('sch'),
			slug: s.text('slug').notNull(),
		},
		(table) => [
			s.index('school_slug_idx').on(table.slug, table.name_fr),
		],
	),
	tag: s.table({
		label: s.text('label').notNull(),
		tag_id: s.id('tag'),
	}),
}))

const tables = materializeSchema(schema(createSchemaBuilder()))
const render = (value: SQL) => new PgDialect().sqlToQuery(value).sql

describe('i18nText', () => {
	it('declares a jsonb column carrying its locales and options', () => {
		const builder = i18nText(LOCALES)

		expect(i18nDeclarationOf(builder)).toEqual({
			locales: [
				'pt-br',
				'en',
				'fr',
			],
			queryable: true,
			search: false,
			sort: true,
		})
		expect(i18nDeclarationOf(builder.notNull())).toBeDefined()
		expect(i18nDeclarationOf(null)).toBeUndefined()
		expect(i18nDeclarationOf({})).toBeUndefined()
	})

	it('refuses no locale, a locale not in the stored spelling, or a repeated one', () => {
		expect(() => i18nText([] as never)).toThrow('at least one locale')
		expect(() =>
			i18nText([
				'pt-BR',
			]),
		).toThrow('"pt-BR" is not a locale')
		expect(() =>
			i18nText([
				'en',
				'en',
			]),
		).toThrow('repeats a locale')
	})

	it('refuses indexes on a field with no per-locale column', () => {
		expect(() =>
			i18nText(LOCALES, {
				queryable: false,
				search: true,
			}),
		).toThrow('queryable: false has no per-locale column')
	})
})

describe('materializeSchema with i18n fields', () => {
	it('adds the source, the generated column per locale and the revision', () => {
		const config = getTableConfig(tables.school)
		const columns = Object.fromEntries(
			config.columns.map((column) => [
				column.name,
				column,
			]),
		)

		expect(Object.keys(columns).sort()).toEqual([
			'description',
			'description_source_locale',
			'i18n_revision',
			'is_test',
			'name',
			'name_en',
			'name_fr',
			'name_pt_br',
			'name_reference',
			'name_source_locale',
			'school_id',
			'slug',
		])
		expect(columns.name?.getSQLType()).toBe('jsonb')
		// Null until the translator detects the reference's language.
		expect(columns.name_source_locale?.notNull).toBe(false)
		expect(columns.description_source_locale?.notNull).toBe(false)
		expect(columns.i18n_revision?.default).toBe(0)
		expect(
			render(
				(
					columns.name_fr as unknown as {
						generated: {
							as: SQL
						}
					}
				).generated.as,
			),
		).toBe(`coalesce("name"->>'fr', "name"->>'$ref')`)
		expect(
			render(
				(
					columns.name_reference as unknown as {
						generated: {
							as: SQL
						}
					}
				).generated.as,
			),
		).toBe(`"name"->>'$ref'`)
	})

	it('indexes each locale — btree with the key, trigram when searchable — and checks the stored object', () => {
		const config = getTableConfig(tables.school)
		const indexes = config.indexes.map((index) => ({
			columns: index.config.columns.map((column) =>
				column instanceof IndexedColumn
					? `${column.name}${column.indexConfig.opClass ? ` ${column.indexConfig.opClass}` : ''}`
					: 'sql',
			),
			method: index.config.method,
			name: index.config.name,
		}))

		expect(indexes).toContainEqual({
			columns: [
				'name_pt_br',
				'school_id',
			],
			method: 'btree',
			name: 'school_name_pt_br_idx',
		})
		expect(indexes).toContainEqual({
			columns: [
				'name_fr gin_trgm_ops',
			],
			method: 'gin',
			name: 'school_name_fr_trgm_idx',
		})
		expect(indexes).toContainEqual({
			columns: [
				'name_reference',
				'school_id',
			],
			method: 'btree',
			name: 'school_name_reference_idx',
		})
		// The declared constraint callback still runs, and sees the companions.
		expect(indexes).toContainEqual({
			columns: [
				'slug',
				'name_fr',
			],
			method: 'btree',
			name: 'school_slug_idx',
		})
		expect(
			indexes.filter((index) => index.name?.startsWith('school_description')),
		).toEqual([])
		expect(config.checks.map((check) => check.name).sort()).toEqual([
			'school_description_i18n_check',
			'school_name_i18n_check',
		])
		expect(
			render(
				config.checks.find((check) => check.name === 'school_name_i18n_check')!
					.value,
			),
		).toBe(
			`CASE WHEN "name" IS NULL THEN "name_source_locale" IS NULL ELSE jsonb_typeof("name") = 'object' AND "name" ? '$ref' AND ("name_source_locale" IS NULL OR "name_source_locale" ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$') END`,
		)
	})

	it('leaves the meta the repository reads on the table, and none on a plain one', () => {
		expect(i18nMetaOf(tables.school)).toEqual({
			fields: {
				description: {
					field: 'description',
					locales: [
						'pt-br',
						'en',
						'fr',
					],
					nullable: true,
					source: 'description_source_locale',
				},
				name: {
					columns: {
						en: 'name_en',
						fr: 'name_fr',
						'pt-br': 'name_pt_br',
					},
					field: 'name',
					locales: [
						'pt-br',
						'en',
						'fr',
					],
					nullable: false,
					reference: 'name_reference',
					source: 'name_source_locale',
				},
			},
			revision: 'i18n_revision',
		})
		expect(i18nMetaOf(tables.tag)).toBeUndefined()
		expect(i18nMetaOf(undefined)).toBeUndefined()
		expect(Object.keys(tables.school)).not.toContain('i18nMeta')
	})

	it('refuses a declaration of a column the expansion adds', () => {
		expect(() =>
			materializeSchema(
				defineDatabaseSchema((s) => ({
					school: s.table({
						name: s.i18nText(LOCALES),
						name_fr: s.text() as never,
						school_id: s.id('sch'),
					}),
				}))(createSchemaBuilder()),
			),
		).toThrow('declares "name_fr", which the schema builder adds')
	})

	it('refuses a field name it cannot write into generated SQL', () => {
		expect(() =>
			expandI18nColumns('school', {
				'Bad Name': i18nText(LOCALES),
			}),
		).toThrow('must be a snake_case name')
	})

	it('shortens an index name past 63 characters with a digest', () => {
		const expansion = expandI18nColumns(
			'a_table_name_long_enough_to_push_index_names_past_the_limit',
			{
				id: createSchemaBuilder().id('lng'),
				name: i18nText(LOCALES),
			},
		)
		const table = materializeSchema(
			defineDatabaseSchema((s) => ({
				a_table_name_long_enough_to_push_index_names_past_the_limit: s.table({
					id: s.id('lng'),
					name: s.i18nText(LOCALES),
				}),
			}))(createSchemaBuilder()),
		).a_table_name_long_enough_to_push_index_names_past_the_limit

		expect(expansion).toBeDefined()
		for (const index of getTableConfig(table).indexes) {
			expect(index.config.name?.length).toBeLessThanOrEqual(63)
		}
	})

	it('names the generated column of a locale', () => {
		expect(localizedColumn('name', 'pt-br')).toBe('name_pt_br')
	})

	it('types the row as projected text and keeps the managed columns out of writes', () => {
		type School = typeof tables.school
		type Row = InferSelectModel<School>

		expectTypeOf<Row['name']>().toEqualTypeOf<string>()
		expectTypeOf<Row['description']>().toEqualTypeOf<string | null>()
		expectTypeOf<Row['name_source_locale']>().toExtend<string | null>()
		expectTypeOf<Row['i18n_revision']>().toEqualTypeOf<number>()
		expectTypeOf<Row['name_fr']>().toEqualTypeOf<string | null>()
		expectTypeOf<InferInsertModel<School>>().not.toHaveProperty('name_fr')
		expectTypeOf<CreateInput<School>>().not.toHaveProperty('name_source_locale')
		expectTypeOf<CreateInput<School>>().not.toHaveProperty('i18n_revision')
		expectTypeOf<CreateInput<School>['name']>().toEqualTypeOf<string>()
		expectTypeOf<UpdateInput<School>>().not.toHaveProperty('name_source_locale')
		expectTypeOf<I18nColumnKeys<School>>().toEqualTypeOf<
			'description' | 'name'
		>()
		expectTypeOf<'name'>().toExtend<SortColumn<School>>()
		expectTypeOf<'name'>().toExtend<SearchColumn<School>>()
		expectTypeOf<{
			name: {
				operator: 'in'
				values: string[]
			}
		}>().toExtend<PageFilter<School>>()
		expectTypeOf<{
			i18n: {
				name: {
					context: string
				}
			}
		}>().toExtend<TableRegistration<School>>()
		expectTypeOf<{
			i18n: {
				slug: {
					context: string
				}
			}
		}>().not.toExtend<TableRegistration<School>>()
	})
})
