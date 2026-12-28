import { type Column, is, SQL, sql } from 'drizzle-orm'

import type { I18nFieldMeta, I18nTableMeta } from '@/i18n/i18n.column.js'
import { I18N_REFERENCE_KEY } from '@/i18n/i18n.types.js'

type Row = Record<string, unknown>

/** Where a projected row or entity keeps which locale each i18n value came from. */
const I18N_INFO = Symbol.for('@turystack/nestjs-database/i18n-info')

/** Which locale one projected value is in, and the locale its reference text was detected in. */
export type ContentLocale = {
	/**
	 * The locale of the text returned: the reader's, when its translation
	 * exists; else the reference's detected locale — `null` until the
	 * translator detected it.
	 */
	locale: string | null
	/** The locale the reference text is written in, `null` until detected. */
	source_locale: string | null
	/** Whether the text returned is a machine translation of the reference. */
	translated: boolean
}

/**
 * Which locale each i18n field of a read row or entity came back in:
 * `{ name: { locale: 'fr', source_locale: 'pt-br', translated: true } }` —
 * snake_case, ready for a response's per-field meta. Empty for anything that
 * did not come from an i18n read.
 *
 * @example
 * ```ts
 * const school = await this.school.findByIdOrThrow(id, notFound)
 * contentLocales(school).name // { locale: 'fr', source_locale: 'pt-br', translated: true }
 * ```
 */
export function contentLocales(
	value: unknown,
): Readonly<Record<string, ContentLocale>> {
	if (typeof value !== 'object' || value === null) {
		return {}
	}

	return (
		(
			value as {
				[I18N_INFO]?: Record<string, ContentLocale>
			}
		)[I18N_INFO] ?? {}
	)
}

function setInfo(target: object, info: Record<string, ContentLocale>): void {
	Object.defineProperty(target, I18N_INFO, {
		configurable: true,
		enumerable: false,
		value: Object.freeze(info),
		writable: false,
	})
}

/** Copies a row's locale info onto the entity built from it. */
export function carryContentLocales(target: object, row: Row): void {
	const info = (
		row as {
			[I18N_INFO]?: Record<string, ContentLocale>
		}
	)[I18N_INFO]

	if (info) {
		setInfo(target, info)
	}
}

/**
 * Turns a stored row into what the repository hands out: each i18n field
 * becomes the reader's text — `locale`'s translation, else the reference
 * text — the same `coalesce` the generated columns hold. With no `locale`
 * (no reader locale, or `readReference`) it is the reference text, as typed.
 * Idempotent: a field already a string (or null) is left alone, and a row
 * read without the field (`columns`) is left without it.
 */
export function projectRow(
	row: Row,
	meta: I18nTableMeta,
	locale: string | undefined,
): Row {
	const info: Record<string, ContentLocale> = {
		...contentLocales(row),
	}
	let touched = false

	for (const field of Object.values(meta.fields)) {
		if (!(field.field in row)) {
			continue
		}

		const stored = row[field.field]

		if (stored === null || typeof stored !== 'object') {
			continue
		}

		const texts = stored as Record<string, unknown>
		const source = row[field.source]
		const sourceLocale = typeof source === 'string' ? source : null
		const translation =
			locale !== undefined &&
			locale !== sourceLocale &&
			typeof texts[locale] === 'string'

		row[field.field] = translation
			? texts[locale]
			: typeof texts[I18N_REFERENCE_KEY] === 'string'
				? texts[I18N_REFERENCE_KEY]
				: null
		info[field.field] = {
			locale: translation ? locale : sourceLocale,
			source_locale: sourceLocale,
			translated: translation,
		}
		touched = true
	}

	if (touched) {
		setInfo(row, info)
	}

	return row
}

/**
 * The generated column `field` is read through, for a sort, filter or search:
 * the one of `locale`, or the reference's when there is no locale (no request
 * locale, `readReference`) or one the field is not kept in — the same text a
 * read of the row shows.
 */
export function localizedName(
	meta: I18nTableMeta,
	field: string,
	locale: string | undefined,
	tableName: string,
): string {
	const declared = meta.fields[field]

	if (!declared) {
		return field
	}

	if (!declared.columns) {
		throw new Error(
			`[TableRepository] "${tableName}.${field}" is declared with queryable: false — it has no per-locale column to sort, filter or search by`,
		)
	}

	return (
		(locale === undefined ? undefined : declared.columns[locale]) ??
		(declared.reference as string)
	)
}

/**
 * The table's columns as a `where` / `orderBy` callback sees them: an i18n
 * field reads as its generated column in the operation's locale, so
 * `eq(fields.name, 'École')` compares the text the reader sees. Resolved on
 * access — a callback that never names an i18n field never needs a locale.
 */
export function localizeFields<TFields extends Record<string, unknown>>(
	fields: TFields,
	meta: I18nTableMeta | undefined,
	locale: () => string | undefined,
	tableName: string,
): TFields {
	if (!meta) {
		return fields
	}

	return new Proxy(fields, {
		get(target, property, receiver) {
			if (typeof property === 'string' && meta.fields[property]) {
				return Reflect.get(
					target,
					localizedName(meta, property, locale(), tableName),
					receiver,
				)
			}

			return Reflect.get(target, property, receiver)
		},
	})
}

/**
 * Refuses a write that names a column the repository keeps: a field's source
 * locale, its generated columns, the revision. Like `is_test`, refused rather
 * than dropped — a caller writing them believes they take effect.
 */
export function refuseManagedI18nKeys(
	data: Row,
	meta: I18nTableMeta,
	tableName: string,
): void {
	for (const field of Object.values(meta.fields)) {
		const managed = [
			field.source,
			...Object.values(field.columns ?? {}),
		]

		for (const key of managed) {
			if (data[key] !== undefined) {
				throw new Error(
					`[TableRepository] "${tableName}" was given ${key}, which the repository keeps for the i18n field "${field.field}" — write "${field.field}" in the owner's locale instead`,
				)
			}
		}
	}

	if (data[meta.revision] !== undefined) {
		throw new Error(
			`[TableRepository] "${tableName}" was given ${meta.revision}, which the repository bumps when a source text changes — no caller writes it`,
		)
	}
}

/** Whether a write names any i18n field. */
export function writesI18n(
	data: Row,
	meta: I18nTableMeta | undefined,
): boolean {
	return (
		meta !== undefined &&
		Object.keys(meta.fields).some((field) => data[field] !== undefined)
	)
}

function assertText(
	field: I18nFieldMeta,
	value: unknown,
	tableName: string,
): void {
	if (value === null && field.nullable) {
		return
	}

	if (typeof value !== 'string') {
		throw new Error(
			`[TableRepository] "${tableName}.${field.field}" takes the reference text${field.nullable ? ' or null' : ''}, got ${value === null ? 'null' : typeof value}`,
		)
	}
}

/**
 * An insert's row as stored: each i18n field's text becomes the reference
 * `{ "$ref": text }`, its source locale unknown (`null`) until the translator
 * detects it. No locale is involved: whoever types, and in whatever language,
 * the text is kept as typed and read back as typed until it is translated.
 */
export function i18nInsertData(
	data: Row,
	meta: I18nTableMeta,
	tableName: string,
): Row {
	refuseManagedI18nKeys(data, meta, tableName)

	const written: Row = {
		...data,
	}

	for (const field of Object.values(meta.fields)) {
		const value = data[field.field]

		if (value === undefined) {
			continue
		}

		assertText(field, value, tableName)
		written[field.field] =
			value === null
				? null
				: {
						[I18N_REFERENCE_KEY]: value,
					}
		written[field.source] = null
	}

	return written
}

/**
 * Marks an i18n field of an `upsertMany` default set: each conflicting row
 * takes its own new value from `excluded`, under the same unchanged-or-replace
 * rule as a bound value.
 */
export const EXCLUDED_I18N = Symbol.for(
	'@turystack/nestjs-database/i18n-excluded',
)

/**
 * An update's set as stored. Per i18n field, in one statement and against the
 * row as it is:
 *
 * - the same reference text changes nothing — the translations and the
 *   detected locale stay;
 * - anything else replaces the field with the new reference
 *   `{ "$ref": text }`, dropping every translation of the old one, and clears
 *   the source locale until it is detected again;
 * - `i18n_revision` goes up by one when any field changed.
 *
 * A translation in flight for the old revision then finds the revision moved
 * and is discarded (`applyTranslations`).
 */
export function i18nUpdateSet(
	set: Row,
	meta: I18nTableMeta,
	columns: Record<string, unknown>,
	tableName: string,
): Row {
	refuseManagedI18nKeys(set, meta, tableName)

	const written: Row = {
		...set,
	}
	const changes: SQL[] = []

	for (const field of Object.values(meta.fields)) {
		const value = set[field.field]

		if (value === undefined) {
			continue
		}

		const current = columns[field.field] as Column
		const currentSource = columns[field.source] as Column
		let json: SQL
		let text: SQL

		if (value === EXCLUDED_I18N) {
			json = sql.raw(`excluded."${current.name}"`)
			text = sql`(${json}->>${I18N_REFERENCE_KEY}::text)`
		} else if (is(value, SQL)) {
			throw new Error(
				`[TableRepository] "${tableName}.${field.field}" takes the reference text, not SQL`,
			)
		} else {
			assertText(field, value, tableName)

			json =
				value === null
					? sql`NULL::jsonb`
					: sql`jsonb_build_object(${I18N_REFERENCE_KEY}::text, ${value}::text)`
			text = value === null ? sql`NULL::text` : sql`${value}::text`
		}

		// A null field is unchanged by a null; a present one by the same reference.
		const unchanged = sql`((${current}->>${I18N_REFERENCE_KEY}::text) IS NOT DISTINCT FROM ${text})`

		written[field.field] =
			sql`CASE WHEN ${unchanged} THEN ${current} ELSE ${json} END`
		written[field.source] =
			sql`CASE WHEN ${unchanged} THEN ${currentSource} ELSE NULL END`
		changes.push(sql`NOT ${unchanged}`)
	}

	if (changes.length > 0) {
		const revision = columns[meta.revision] as Column

		written[meta.revision] =
			sql`${revision} + CASE WHEN ${sql.join(changes, sql` OR `)} THEN 1 ELSE 0 END`
	}

	return written
}

/**
 * Whether a stored row still lacks a translation: some non-null i18n field has
 * no detected source locale yet, or misses one of its locales. What decides
 * that a write requests one.
 */
export function needsTranslation(row: Row, meta: I18nTableMeta): boolean {
	return Object.values(meta.fields).some((field) => {
		const stored = row[field.field]

		if (stored === null || typeof stored !== 'object') {
			return false
		}

		return (
			typeof row[field.source] !== 'string' ||
			field.locales.some(
				(locale) =>
					typeof (stored as Record<string, unknown>)[locale] !== 'string',
			)
		)
	})
}

/** The columns a write must read back to decide on a translation request. */
export function i18nReturningKeys(
	meta: I18nTableMeta,
	primaryKey: string,
): string[] {
	return [
		primaryKey,
		meta.revision,
		...Object.values(meta.fields).flatMap((field) => [
			field.field,
			field.source,
		]),
	]
}
