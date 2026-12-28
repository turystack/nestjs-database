import { getTableColumns, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'
import { afterCommitStorage } from '@/transaction.context.js'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
import { type I18nTableMeta, i18nMetaOf } from '@/i18n/i18n.column.js'
import {
	carryContentLocales,
	contentLocales,
	EXCLUDED_I18N,
	i18nInsertData,
	i18nReturningKeys,
	i18nUpdateSet,
	localizedName,
	localizeFields,
	needsTranslation,
	projectRow,
	refuseManagedI18nKeys,
	writesI18n,
} from '@/i18n/i18n.repository.js'
import { createI18nRuntime, publishAfterCommit } from '@/i18n/i18n.runtime.js'
import { TableRepository } from '@/repository/table-repository.js'

const LOCALES = [
	'pt-br',
	'en',
	'fr',
] as const

const tables = materializeSchema(
	defineDatabaseSchema((s) => ({
		school: s.table({
			description: s.i18nText(LOCALES, {
				queryable: false,
			}),
			name: s.i18nText(LOCALES).notNull(),
			school_id: s.id('sch'),
		}),
	}))(createSchemaBuilder()),
)
const meta = i18nMetaOf(tables.school) as I18nTableMeta
const columns = getTableColumns(tables.school) as Record<string, unknown>
const render = (value: unknown) => new PgDialect().sqlToQuery(value as SQL)

describe('projectRow', () => {
	it("returns the reader's translation and says where it came from", () => {
		const row = projectRow(
			{
				name: {
					$ref: 'École',
					en: 'School',
					fr: 'École',
				},
				name_source_locale: 'fr',
			},
			meta,
			'en',
		)

		expect(row.name).toBe('School')
		expect(contentLocales(row)).toEqual({
			name: {
				locale: 'en',
				source_locale: 'fr',
				translated: true,
			},
		})
	})

	it('reads the reference in its own locale, with no locale, and before detection', () => {
		const detected = projectRow(
			{
				name: {
					$ref: 'École',
					en: 'School',
					fr: 'École',
				},
				name_source_locale: 'fr',
			},
			meta,
			'fr',
		)
		const undetected = projectRow(
			{
				name: {
					$ref: 'Escola',
				},
				name_source_locale: null,
			},
			meta,
			'en',
		)

		expect(detected.name).toBe('École')
		expect(contentLocales(detected).name).toEqual({
			locale: 'fr',
			source_locale: 'fr',
			translated: false,
		})
		expect(undetected.name).toBe('Escola')
		expect(contentLocales(undetected).name).toEqual({
			locale: null,
			source_locale: null,
			translated: false,
		})
		expect(
			projectRow(
				{
					name: {
						$ref: 'École',
						en: 'School',
					},
				},
				meta,
				undefined,
			).name,
		).toBe('École')
		expect(
			projectRow(
				{
					name: {},
				},
				meta,
				'en',
			).name,
		).toBeNull()
	})

	it('leaves nulls, absent fields and already projected rows alone', () => {
		const row = {
			description: null,
			name: 'already',
		}

		expect(projectRow(row, meta, 'en')).toEqual(row)
		expect(contentLocales(row)).toEqual({})
	})

	it('carries the info onto an entity, and reads none off a non-object', () => {
		const row = projectRow(
			{
				name: {
					$ref: 'x',
					en: 'y',
				},
				name_source_locale: 'fr',
			},
			meta,
			'en',
		)
		const entity = {}

		carryContentLocales(entity, row)
		carryContentLocales({}, {})

		expect(contentLocales(entity).name?.locale).toBe('en')
		expect(contentLocales(null)).toEqual({})
		expect(JSON.stringify(entity)).toBe('{}')
	})
})

describe('localizedName / localizeFields', () => {
	it('maps an i18n field to its column in the locale and leaves others', () => {
		expect(localizedName(meta, 'name', 'pt-br', 'school')).toBe('name_pt_br')
		expect(localizedName(meta, 'school_id', 'pt-br', 'school')).toBe(
			'school_id',
		)
	})

	it('reads the reference column with no locale or one the field is not kept in, and refuses a field with no columns', () => {
		expect(localizedName(meta, 'name', undefined, 'school')).toBe(
			'name_reference',
		)
		expect(localizedName(meta, 'name', 'de', 'school')).toBe('name_reference')
		expect(() => localizedName(meta, 'description', 'en', 'school')).toThrow(
			'queryable: false',
		)
	})

	it('resolves a field on access only', () => {
		const none = () => undefined
		const french = () => 'fr'
		const fields = localizeFields(columns, meta, none, 'school')

		expect(fields.school_id).toBe(columns.school_id)
		expect(fields.name).toBe(columns.name_reference)
		expect(localizeFields(columns, meta, french, 'school').name).toBe(
			columns.name_fr,
		)
		expect(localizeFields(columns, undefined, french, 'school')).toBe(columns)
		expect(
			(
				localizeFields(columns, meta, french, 'school') as Record<
					symbol,
					unknown
				>
			)[Symbol.iterator],
		).toBeUndefined()
	})
})

describe('writes', () => {
	it('stores an insert as the reference, its locale unknown', () => {
		expect(
			i18nInsertData(
				{
					description: null,
					name: 'École',
					school_id: 'k',
				},
				meta,
				'school',
			),
		).toEqual({
			description: null,
			description_source_locale: null,
			name: {
				$ref: 'École',
			},
			name_source_locale: null,
			school_id: 'k',
		})
	})

	it('refuses a non-text, or null on a required field', () => {
		expect(() =>
			i18nInsertData(
				{
					name: 3,
				},
				meta,
				'school',
			),
		).toThrow('takes the reference text, got number')
		expect(() =>
			i18nInsertData(
				{
					name: null,
				},
				meta,
				'school',
			),
		).toThrow('got null')
	})

	it('refuses the columns the repository keeps', () => {
		for (const key of [
			'name_source_locale',
			'name_fr',
			'i18n_revision',
		]) {
			expect(() =>
				refuseManagedI18nKeys(
					{
						[key]: 'x',
					},
					meta,
					'school',
				),
			).toThrow(key)
		}
	})

	it('writes an update as unchanged-or-replace, clearing the detected locale and bumping the revision on a change', () => {
		const set = i18nUpdateSet(
			{
				description: null,
				name: 'École',
				school_id: 'k',
			},
			meta,
			columns,
			'school',
		)
		const name = render(set.name)

		expect(set.school_id).toBe('k')
		expect(name.sql).toBe(
			`CASE WHEN (("school"."name"->>$1::text) IS NOT DISTINCT FROM $2::text) THEN "school"."name" ELSE jsonb_build_object($3::text, $4::text) END`,
		)
		expect(name.params).toEqual([
			'$ref',
			'École',
			'$ref',
			'École',
		])
		expect(render(set.description).sql).toContain('ELSE NULL::jsonb END')
		expect(render(set.name_source_locale).sql).toBe(
			`CASE WHEN (("school"."name"->>$1::text) IS NOT DISTINCT FROM $2::text) THEN "school"."name_source_locale" ELSE NULL END`,
		)
		expect(render(set.i18n_revision).sql).toMatch(
			/^"school"\."i18n_revision" \+ CASE WHEN NOT .* OR NOT .* THEN 1 ELSE 0 END$/,
		)
	})

	it("reads an upsertMany row's own value from excluded", () => {
		const set = i18nUpdateSet(
			{
				name: EXCLUDED_I18N,
			},
			meta,
			columns,
			'school',
		)

		expect(render(set.name).sql).toBe(
			`CASE WHEN (("school"."name"->>$1::text) IS NOT DISTINCT FROM (excluded."name"->>$2::text)) THEN "school"."name" ELSE excluded."name" END`,
		)
	})

	it('refuses SQL for an i18n field and leaves a set without one untouched', () => {
		expect(() =>
			i18nUpdateSet(
				{
					name: sql`'x'`,
				},
				meta,
				columns,
				'school',
			),
		).toThrow('takes the reference text, not SQL')
		expect(
			i18nUpdateSet(
				{
					school_id: 'k',
				},
				meta,
				columns,
				'school',
			),
		).toEqual({
			school_id: 'k',
		})
	})

	it('knows whether a write names an i18n field', () => {
		expect(
			writesI18n(
				{
					name: 'x',
				},
				meta,
			),
		).toBe(true)
		expect(
			writesI18n(
				{
					name: undefined,
				},
				meta,
			),
		).toBe(false)
		expect(
			writesI18n(
				{
					name: 'x',
				},
				undefined,
			),
		).toBe(false)
	})

	it('decides a translation is needed until the locale is detected and every locale is kept', () => {
		expect(
			needsTranslation(
				{
					name: {
						$ref: 'x',
					},
					name_source_locale: null,
				},
				meta,
			),
		).toBe(true)
		expect(
			needsTranslation(
				{
					name: {
						$ref: 'x',
						en: 'x',
						fr: 'x',
					},
					name_source_locale: 'fr',
				},
				meta,
			),
		).toBe(true)
		expect(
			needsTranslation(
				{
					description: null,
					name: {
						$ref: 'x',
						en: 'x',
						fr: 'x',
						'pt-br': 'x',
					},
					name_source_locale: 'fr',
				},
				meta,
			),
		).toBe(false)
		expect(i18nReturningKeys(meta, 'school_id')).toEqual([
			'school_id',
			'i18n_revision',
			'description',
			'description_source_locale',
			'name',
			'name_source_locale',
		])
	})
})

describe('runtime', () => {
	it('publishes now outside a transaction, after the commit inside one', () => {
		const publish = vi.fn()
		const request = {
			revision: 1,
			row_id: 'k',
			table: 'school',
		}

		publishAfterCommit(publish, [])
		expect(publish).not.toHaveBeenCalled()

		publishAfterCommit(publish, [
			request,
		])
		expect(publish).toHaveBeenCalledWith(request)

		const hooks: (() => void)[] = []

		publish.mockReset()
		afterCommitStorage.run(hooks as never, () =>
			publishAfterCommit(publish, [
				request,
			]),
		)
		expect(publish).not.toHaveBeenCalled()
		hooks[0]?.()
		expect(publish).toHaveBeenCalledTimes(1)
	})

	it("resolves the app's PublisherService once, and says what to register when it is missing", async () => {
		const missing = createI18nRuntime(() => undefined)

		await expect(missing.publisher()).rejects.toThrow(
			'which this app does not provide',
		)

		const publisher = {
			publish: vi.fn(),
		}
		const lookup = vi.fn(() => publisher)
		const runtime = createI18nRuntime(lookup)
		const publish = await runtime.publisher()

		publish({
			revision: 0,
			row_id: 'k',
			table: 'school',
		})

		expect(await runtime.publisher()).toBe(publish)
		expect(lookup).toHaveBeenCalledTimes(1)
		expect(publisher.publish).toHaveBeenCalledWith(
			expect.objectContaining({
				name: 'i18n.translation_requested',
			}),
			{
				revision: 0,
				row_id: 'k',
				table: 'school',
			},
		)
	})
})

describe('TableRepository with i18n fields', () => {
	it('refuses translator hints for a field that is not i18n', () => {
		expect(
			() =>
				new TableRepository(() => ({}), 'school', tables.school, {
					i18n: {
						school_id: {},
					},
				}),
		).toThrow('registers i18n hints for "school_id"')
	})

	it('refuses an i18n write when built without a translation runtime', async () => {
		await expect(
			new TableRepository(() => ({}), 'school', tables.school).insert({
				name: 'x',
			}),
		).rejects.toThrow('with no translation runtime')
	})
})
