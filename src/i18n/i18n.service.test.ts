import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'
import { transactionStorage } from '@/transaction.context.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import type { I18nRuntime } from '@/i18n/i18n.runtime.js'
import { I18nService } from '@/i18n/i18n.service.js'

const LOCALES = [
	'pt-br',
	'en',
] as const

const tables = materializeSchema(
	defineDatabaseSchema((s) => ({
		plain: s.table({
			plain_id: s.id('lng'),
		}),
		school: s.table({
			deleted_at: s.timestamp('deleted_at'),
			name: s.i18nText(LOCALES).notNull(),
			school_id: s.id('sch'),
			tagline: s.i18nText(LOCALES),
		}),
	}))(createSchemaBuilder()),
)

const dialect = new PgDialect()

function fakeClient(answers: Record<string, unknown>[][]) {
	const queries: {
		params: unknown[]
		sql: string
	}[] = []

	return {
		client: {
			execute: vi.fn(async (query: SQL) => {
				queries.push(dialect.sqlToQuery(query))

				return {
					rows: answers.shift() ?? [],
				}
			}),
		},
		queries,
	}
}

function service(
	client: unknown,
	runtime: I18nRuntime = {
		publisher: async () => vi.fn<(request: unknown) => void>(),
	},
	registrations: Record<string, unknown> = {
		school: {
			i18n: {
				name: {
					context: 'A school name',
				},
			},
			softDelete: 'deleted_at',
		},
	},
) {
	return new I18nService(() => client, tables, registrations as never, runtime)
}

describe('I18nService', () => {
	it('reads what a live row still misses, by column name, with the hints', async () => {
		const { client, queries } = fakeClient([
			[
				{
					deleted_at: null,
					i18n_revision: 4,
					name: {
						$ref: 'Escola',
					},
					name_source_locale: null,
					school_id: 'k',
					tagline: {
						$ref: 'x',
						en: 'x',
					},
					tagline_source_locale: 'en',
				},
			],
		])

		expect(await service(client).translationSource('school', 'k')).toEqual({
			fields: [
				{
					field: 'name',
					hints: {
						context: 'A school name',
					},
					missing: [
						'pt-br',
						'en',
					],
					sourceLocale: null,
					text: 'Escola',
				},
				{
					field: 'tagline',
					hints: {},
					missing: [
						'pt-br',
					],
					sourceLocale: 'en',
					text: 'x',
				},
			],
			revision: 4,
			rowId: 'k',
			table: 'school',
		})
		expect(queries[0]?.sql).toContain('"school"."deleted_at" is null')
		expect(queries[0]?.sql).toContain('"school"."is_test" = $2')
		expect(queries[0]?.params).toEqual([
			'k',
			false,
		])
	})

	it('skips a field with no reference, and reads a row without registration', async () => {
		const { client, queries } = fakeClient([
			[
				{
					i18n_revision: 0,
					name: {
						en: 'x',
					},
					name_source_locale: null,
					tagline: null,
					tagline_source_locale: null,
				},
			],
		])

		expect(
			await service(client, undefined, {}).translationSource('school', 'k'),
		).toEqual({
			fields: [],
			revision: 0,
			rowId: 'k',
			table: 'school',
		})
		expect(queries[0]?.sql).not.toContain('deleted_at')
	})

	it('answers undefined for a missing or complete row', async () => {
		const missing = fakeClient([
			[],
		])
		const complete = fakeClient([
			[
				{
					name: {
						$ref: 'a',
						en: 'a',
						'pt-br': 'b',
					},
					name_source_locale: 'en',
					tagline: null,
				},
			],
		])

		expect(
			await service(missing.client).translationSource('school', 'k'),
		).toBeUndefined()
		expect(
			await service(complete.client).translationSource('school', 'k'),
		).toBeUndefined()
	})

	it('applies the translations and the detected locale at the revision, the detected locale taking the reference', async () => {
		const { client, queries } = fakeClient([
			[
				{
					applied: 1,
				},
			],
			[],
		])
		const i18n = service(client)

		expect(
			await i18n.applyTranslations('school', 'k', 2, {
				name: {
					sourceLocale: 'pt-br',
					texts: {
						en: 'School',
						'pt-br': 'IGNORED',
					},
				},
			}),
		).toBe(true)
		expect(
			await i18n.applyTranslations('school', 'k', 3, {
				tagline: {
					sourceLocale: 'it',
					texts: {
						en: 'x',
						'pt-br': 'y',
					},
				},
			}),
		).toBe(false)
		expect(await i18n.applyTranslations('school', 'k', 3, {})).toBe(true)
		expect(queries[0]?.sql).toBe(
			'update "school" set "name" = CASE WHEN "school"."name" IS NULL THEN NULL ELSE "school"."name" || $1::jsonb || jsonb_build_object($2::text, "school"."name"->>$3::text) END, "name_source_locale" = CASE WHEN "school"."name" IS NULL THEN NULL ELSE $4::text END where ("school"."school_id" = $5 and "school"."i18n_revision" = $6 and "school"."is_test" = $7) returning 1 as applied',
		)
		expect(queries[0]?.params).toEqual([
			'{"en":"School"}',
			'pt-br',
			'$ref',
			'pt-br',
			'k',
			2,
			false,
		])
		// A language the product does not serve keeps the reference only.
		expect(queries[1]?.sql).not.toContain('jsonb_build_object')
		expect(queries[1]?.params).toContain('it')
	})

	it('refuses a detected locale that is not a locale tag, an unkept locale or a non-text', async () => {
		const i18n = service(fakeClient([]).client)

		await expect(
			i18n.applyTranslations('school', 'k', 0, {
				name: {
					sourceLocale: 'Portuguese',
					texts: {},
				},
			}),
		).rejects.toThrow('is not a locale tag')
		await expect(
			i18n.applyTranslations('school', 'k', 0, {
				name: {
					sourceLocale: 'en',
					texts: {
						de: 'x',
					},
				},
			}),
		).rejects.toThrow('not "de"')
		await expect(
			i18n.applyTranslations('school', 'k', 0, {
				name: {
					sourceLocale: 'en',
					texts: {
						'pt-br': 3 as never,
					},
				},
			}),
		).rejects.toThrow('a translation is text')
		await expect(
			i18n.applyTranslations('school', 'k', 0, {
				school_id: {
					sourceLocale: 'en',
					texts: {},
				},
			}),
		).rejects.toThrow('not an i18n field')
	})

	it('re-requests every row missing a locale, page by page, on the transaction in flight', async () => {
		const publish = vi.fn()
		const { client, queries } = fakeClient([
			[
				{
					revision: 1,
					row_id: 'a',
				},
				{
					revision: 0,
					row_id: 'b',
				},
			],
			[
				{
					revision: 0,
					row_id: 'c',
				},
			],
		])
		const i18n = service(
			{},
			{
				publisher: async () => publish,
			},
		)

		const total = await transactionStorage.run(client as never, () =>
			i18n.requestTranslations('school', {
				batch: 2,
			}),
		)

		expect(total).toBe(3)
		expect(publish.mock.calls.map((call) => call[0])).toEqual([
			{
				revision: 1,
				row_id: 'a',
				table: 'school',
			},
			{
				revision: 0,
				row_id: 'b',
				table: 'school',
			},
			{
				revision: 0,
				row_id: 'c',
				table: 'school',
			},
		])
		expect(queries[0]?.sql).toContain(
			'"school"."name_source_locale" IS NULL OR NOT',
		)
		expect(queries[0]?.params).toContain('{pt-br,en}')
		expect(queries[1]?.params).toContain('b')
		expect(
			await service(
				fakeClient([
					[],
				]).client,
				undefined,
				{},
			).requestTranslations('school'),
		).toBe(0)
	})

	it('refuses a table with no i18n field', async () => {
		await expect(service({}).translationSource('plain', 'k')).rejects.toThrow(
			'"plain" is not a table with i18n fields — known: school',
		)
	})

	it('writes curated texts with their source locale, only on a row holding that reference and differing, bumping the revision', async () => {
		const { client, queries } = fakeClient([
			[
				{
					written: 1,
				},
			],
			[],
		])
		const i18n = service(client)
		const curated = {
			name: {
				sourceLocale: 'pt-br',
				texts: {
					en: 'School',
					'pt-br': 'Escola',
				},
			},
		}

		expect(await i18n.writeCuratedTexts('school', 'k', curated)).toBe(true)
		expect(await i18n.writeCuratedTexts('school', 'k', curated)).toBe(false)
		expect(queries[0]?.sql).toBe(
			'update "school" set "name" = $1::jsonb, "name_source_locale" = $2::text, "i18n_revision" = "school"."i18n_revision" + 1 where ("school"."school_id" = $3 and ("school"."name"->>$4::text) = $5::text and ("school"."name" IS DISTINCT FROM $6::jsonb OR "school"."name_source_locale" IS DISTINCT FROM $7::text) and "school"."is_test" = $8) returning 1 as written',
		)
		expect(JSON.parse(String(queries[0]?.params[0]))).toEqual({
			$ref: 'Escola',
			en: 'School',
			'pt-br': 'Escola',
		})
		expect(queries[0]?.params.slice(1)).toEqual([
			'pt-br',
			'k',
			'$ref',
			'Escola',
			queries[0]?.params[0],
			'pt-br',
			false,
		])
		expect(
			await service(fakeClient([]).client).writeCuratedTexts('school', 'k', {}),
		).toBe(false)
	})

	it('refuses curated texts missing a kept locale, naming one it does not keep, or a reference outside them', async () => {
		const i18n = service(fakeClient([]).client)

		await expect(
			i18n.writeCuratedTexts('school', 'k', {
				name: {
					sourceLocale: 'pt-br',
					texts: {
						en: '  ',
						'pt-br': 'Escola',
					},
				},
			}),
		).rejects.toThrow(
			'"school.name" got no curated text for en — curated content comes in every locale the field is kept in',
		)
		await expect(
			i18n.writeCuratedTexts('school', 'k', {
				name: {
					sourceLocale: 'pt-br',
					texts: {
						de: 'Schule',
						en: 'School',
						'pt-br': 'Escola',
					},
				},
			}),
		).rejects.toThrow('"school.name" is kept in pt-br, en, not "de"')
		await expect(
			i18n.writeCuratedTexts('school', 'k', {
				name: {
					sourceLocale: 'fr',
					texts: {
						en: 'School',
						'pt-br': 'Escola',
					},
				},
			}),
		).rejects.toThrow('curated texts name their reference among them')
		await expect(
			i18n.writeCuratedTexts('school', 'k', {
				school_id: {
					sourceLocale: 'en',
					texts: {},
				},
			}),
		).rejects.toThrow('not an i18n field')
	})
})
