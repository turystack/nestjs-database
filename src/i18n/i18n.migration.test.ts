import { describe, expect, it } from 'vitest'

import {
	I18N_EXTENSION_SQL,
	i18nConvertColumnSql,
} from '@/i18n/i18n.migration.js'

describe('i18n migration helpers', () => {
	it('creates the trigram extension idempotently', () => {
		expect(I18N_EXTENSION_SQL).toBe('CREATE EXTENSION IF NOT EXISTS pg_trgm;')
	})

	it('turns each existing text into its reference, its language left to the translator', () => {
		expect(
			i18nConvertColumnSql({
				column: 'name',
				table: 'school',
			}),
		).toEqual([
			'ALTER TABLE "school" ADD COLUMN "name_source_locale" text;',
			`ALTER TABLE "school" ALTER COLUMN "name" SET DATA TYPE jsonb USING CASE WHEN "name" IS NULL THEN NULL ELSE jsonb_build_object('$ref', "name") END;`,
			'ALTER TABLE "school" ADD COLUMN "i18n_revision" integer DEFAULT 0 NOT NULL;',
		])
	})

	it('adds no revision a second time', () => {
		expect(
			i18nConvertColumnSql({
				column: 'description',
				hasRevision: true,
				table: 'school',
			}),
		).toHaveLength(2)
	})

	it('refuses an identifier it would have to escape', () => {
		expect(() =>
			i18nConvertColumnSql({
				column: 'Name"',
				table: 'school',
			}),
		).toThrow('is not a snake_case identifier')
	})
})
