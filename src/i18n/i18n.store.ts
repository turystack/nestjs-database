import {
	and,
	eq,
	getTableColumns,
	isNull,
	type SQL,
	sql,
	type Table,
} from 'drizzle-orm'

import type { TableRegistrationInput } from '@/database.adapter.interface.js'
import { getCurrentTransaction } from '@/transaction.context.js'

import { type I18nTableMeta, i18nMetaOf } from '@/i18n/i18n.column.js'
import type { TranslationRequest } from '@/i18n/i18n.event.js'
import { isLocale } from '@/i18n/i18n.locale.js'
import { needsTranslation } from '@/i18n/i18n.repository.js'
import { type I18nRuntime, publishAfterCommit } from '@/i18n/i18n.runtime.js'
import type {
	CuratedTextValues,
	TranslationSource,
	TranslationSourceField,
	TranslationValues,
} from '@/i18n/i18n.service.js'
import { I18N_REFERENCE_KEY } from '@/i18n/i18n.types.js'
import { markCondition } from '@/repository/test-mark.js'

type Row = Record<string, unknown>

/** The slice of the drizzle client this service drives. */
type Client = {
	execute: (query: SQL) => Promise<{
		rows: Row[]
	}>
}

type Target = {
	key: string
	meta: I18nTableMeta
	primaryKey: string
	registration: TableRegistrationInput | undefined
	table: Table
}

/**
 * `I18nService` on PostgreSQL — loaded with the engine, never by the package
 * root, which stays free of `drizzle-orm`.
 */
export class PostgresI18nStore {
	constructor(
		private readonly _client: () => unknown,
		private readonly _tables: Record<string, unknown>,
		private readonly _registrations: Record<string, TableRegistrationInput>,
		private readonly _runtime: I18nRuntime,
	) {}

	/**
	 * The fields of a live row that miss a locale, with the source text and
	 * the domain's hints — or `undefined` when the row is gone (deleted, soft
	 * deleted) or has nothing left to translate.
	 */
	async translationSource(
		table: string,
		rowId: string,
	): Promise<TranslationSource | undefined> {
		const target = this._target(table)
		const columns = getTableColumns(target.table)
		const live = target.registration?.softDelete
			? isNull(columns[target.registration.softDelete] as never)
			: undefined
		const reachable = markCondition(columns, 'read')
		const [row] = (
			await this._database().execute(
				sql`select * from ${target.table} where ${and(
					eq(columns[target.primaryKey] as never, rowId),
					live,
					reachable,
				)} limit 1`,
			)
		).rows

		if (!row || !needsTranslation(this._byKey(target, row), target.meta)) {
			return undefined
		}

		const stored = this._byKey(target, row)
		const fields: TranslationSourceField[] = []

		for (const field of Object.values(target.meta.fields)) {
			const texts = stored[field.field] as Record<string, unknown> | null
			const reference = texts?.[I18N_REFERENCE_KEY]
			const detected = stored[field.source]
			const sourceLocale = typeof detected === 'string' ? detected : null

			if (!texts || typeof reference !== 'string') {
				continue
			}

			// Undetected, every locale is open: the translator says which one the
			// reference is in, and that one takes the reference as it is.
			const missing = field.locales.filter(
				(locale) => sourceLocale === null || typeof texts[locale] !== 'string',
			)

			if (missing.length > 0) {
				fields.push({
					field: field.field,
					hints: target.registration?.i18n?.[field.field] ?? {},
					missing,
					sourceLocale,
					text: reference,
				})
			}
		}

		return {
			fields,
			revision: Number(stored[target.meta.revision]),
			rowId,
			table,
		}
	}

	/**
	 * Writes a row's translations and the reference's detected locale — only
	 * while its revision is still `revision`, and never over the reference: the
	 * detected locale takes the reference text exactly as typed, whatever the
	 * translator returned for it. A translation of a text edited since is
	 * discarded; the edit's own request brings the new one. Not an edit:
	 * neither `updated_by` nor the revision moves.
	 *
	 * @returns whether the row took them; `false` when the revision moved or
	 * the row is gone.
	 */
	async applyTranslations(
		table: string,
		rowId: string,
		revision: number,
		values: TranslationValues,
	): Promise<boolean> {
		const target = this._target(table)
		const columns = getTableColumns(target.table)
		const assignments: SQL[] = []

		for (const [field, value] of Object.entries(values)) {
			const declared = target.meta.fields[field]

			if (!declared) {
				throw new Error(
					`[I18nService] "${table}.${field}" is not an i18n field`,
				)
			}

			if (!isLocale(value.sourceLocale)) {
				throw new Error(
					`[I18nService] "${table}.${field}" got "${value.sourceLocale}" as its detected locale, which is not a locale tag`,
				)
			}

			for (const [locale, text] of Object.entries(value.texts)) {
				if (!declared.locales.includes(locale)) {
					throw new Error(
						`[I18nService] "${table}.${field}" is kept in ${declared.locales.join(', ')}, not "${locale}"`,
					)
				}

				if (typeof text !== 'string') {
					throw new Error(
						`[I18nService] "${table}.${field}" got a ${typeof text} for "${locale}" — a translation is text`,
					)
				}
			}

			const { [value.sourceLocale]: _reference, ...translations } = value.texts
			const column = columns[field] as never
			const name = (
				columns[field] as {
					name: string
				}
			).name
			const sourceName = (
				columns[declared.source] as {
					name: string
				}
			).name
			// The detected locale reads the reference itself, so its wording is
			// the one typed — a locale the product does not serve keeps it under
			// the reference only.
			const reference = declared.locales.includes(value.sourceLocale)
				? sql` || jsonb_build_object(${value.sourceLocale}::text, ${column}->>${I18N_REFERENCE_KEY}::text)`
				: sql``

			assignments.push(
				sql`${sql.identifier(name)} = CASE WHEN ${column} IS NULL THEN NULL ELSE ${column} || ${JSON.stringify(translations)}::jsonb${reference} END`,
				sql`${sql.identifier(sourceName)} = CASE WHEN ${column} IS NULL THEN NULL ELSE ${value.sourceLocale}::text END`,
			)
		}

		if (assignments.length === 0) {
			return true
		}

		const { rows } = await this._database().execute(
			sql`update ${target.table} set ${sql.join(assignments, sql`, `)} where ${and(
				eq(columns[target.primaryKey] as never, rowId),
				eq(columns[target.meta.revision] as never, revision),
				markCondition(columns, 'write'),
			)} returning 1 as applied`,
		)

		return rows.length > 0
	}

	/**
	 * Writes curated texts in every locale, with their reference and source
	 * locale, only where the row already holds that reference and not exactly
	 * these texts — and then
	 * bumps the revision, so a translation in flight for the old texts is
	 * discarded (`applyTranslations` checks it).
	 *
	 * @returns whether the row changed.
	 */
	async writeCuratedTexts(
		table: string,
		rowId: string,
		values: CuratedTextValues,
	): Promise<boolean> {
		const target = this._target(table)
		const columns = getTableColumns(target.table)
		const assignments: SQL[] = []
		const changes: SQL[] = []
		const references: SQL[] = []

		for (const [field, value] of Object.entries(values)) {
			const declared = target.meta.fields[field]

			if (!declared) {
				throw new Error(
					`[I18nService] "${table}.${field}" is not an i18n field`,
				)
			}

			const kept = declared.locales.join(', ')

			if (!declared.locales.includes(value.sourceLocale)) {
				throw new Error(
					`[I18nService] "${table}.${field}" is kept in ${kept}, not "${value.sourceLocale}" — curated texts name their reference among them`,
				)
			}

			const texts = value.texts as Record<string, unknown>
			const unkept = Object.keys(texts).filter(
				(locale) => !declared.locales.includes(locale),
			)

			if (unkept.length > 0) {
				throw new Error(
					`[I18nService] "${table}.${field}" is kept in ${kept}, not "${unkept.join('", "')}"`,
				)
			}

			const missing = declared.locales.filter((locale) => {
				const text = texts[locale]

				return typeof text !== 'string' || text.trim() === ''
			})

			if (missing.length > 0) {
				throw new Error(
					`[I18nService] "${table}.${field}" got no curated text for ${missing.join(', ')} — curated content comes in every locale the field is kept in`,
				)
			}

			const stored = Object.fromEntries([
				[
					I18N_REFERENCE_KEY,
					texts[value.sourceLocale],
				],
				...declared.locales.map((locale) => [
					locale,
					texts[locale],
				]),
			])
			const column = columns[field] as never
			const source = columns[declared.source] as never
			const name = (
				columns[field] as {
					name: string
				}
			).name
			const sourceName = (
				columns[declared.source] as {
					name: string
				}
			).name
			const json = sql`${JSON.stringify(stored)}::jsonb`
			const locale = sql`${value.sourceLocale}::text`

			assignments.push(
				sql`${sql.identifier(name)} = ${json}`,
				sql`${sql.identifier(sourceName)} = ${locale}`,
			)
			changes.push(
				sql`${column} IS DISTINCT FROM ${json}`,
				sql`${source} IS DISTINCT FROM ${locale}`,
			)
			// The reference itself is an edit, written through the repository
			// (audited, stamped): a row holding another one is left alone.
			references.push(
				sql`(${column}->>${I18N_REFERENCE_KEY}::text) = ${texts[value.sourceLocale] as string}::text`,
			)
		}

		if (assignments.length === 0) {
			return false
		}

		const revision = columns[target.meta.revision] as never
		const revisionName = (
			columns[target.meta.revision] as {
				name: string
			}
		).name
		const { rows } = await this._database().execute(
			sql`update ${target.table} set ${sql.join(
				[
					...assignments,
					sql`${sql.identifier(revisionName)} = ${revision} + 1`,
				],
				sql`, `,
			)} where ${and(
				eq(columns[target.primaryKey] as never, rowId),
				...references,
				sql`(${sql.join(changes, sql` OR `)})`,
				markCondition(columns, 'write'),
			)} returning 1 as written`,
		)

		return rows.length > 0
	}

	/**
	 * Publishes a translation request for every live row of `table` that
	 * misses a locale — after a locale is added to the schema, or to re-drive
	 * rows whose requests went to the dead-letter queue. In pages of `batch`
	 * rows by primary key; after the commit when called in a transaction.
	 *
	 * @returns how many requests were published.
	 */
	async requestTranslations(
		table: string,
		options: {
			batch?: number
		} = {},
	): Promise<number> {
		const target = this._target(table)
		const publish = await this._runtime.publisher()
		const columns = getTableColumns(target.table)
		const key = columns[target.primaryKey] as never
		const batch = options.batch ?? 500
		const live = target.registration?.softDelete
			? isNull(columns[target.registration.softDelete] as never)
			: undefined
		const reachable = markCondition(columns, 'read')
		const missing = sql.join(
			Object.values(target.meta.fields).map((field) => {
				const locales = `{${field.locales.join(',')}}`

				return sql`(${columns[field.field] as never} IS NOT NULL AND (${columns[field.source] as never} IS NULL OR NOT (${columns[field.field] as never} ?& ${locales}::text[])))`
			}),
			sql` OR `,
		)
		let after: unknown
		let total = 0

		for (;;) {
			const { rows } = await this._database().execute(
				sql`select ${key} as row_id, ${columns[target.meta.revision] as never} as revision from ${target.table} where ${and(
					sql`(${missing})`,
					live,
					reachable,
					after === undefined ? undefined : sql`${key} > ${after}`,
				)} order by ${key} limit ${batch}`,
			)
			const requests: TranslationRequest[] = rows.map((row) => ({
				revision: Number(row.revision),
				row_id: String(row.row_id),
				table,
			}))

			publishAfterCommit(publish, requests)
			total += requests.length

			if (rows.length < batch) {
				return total
			}

			after = rows[rows.length - 1]?.row_id
		}
	}

	private _database(): Client {
		return (getCurrentTransaction() ?? this._client()) as Client
	}

	/** A raw row keyed by column name, read back by schema key. */
	private _byKey(target: Target, row: Row): Row {
		const columns = getTableColumns(target.table) as Record<
			string,
			{
				name: string
			}
		>

		return Object.fromEntries(
			Object.entries(columns).map(([key, column]) => [
				key,
				row[column.name],
			]),
		)
	}

	private _target(table: string): Target {
		const found = this._tables[table] as Table | undefined
		const meta = i18nMetaOf(found)

		if (!found || !meta) {
			throw new Error(
				`[I18nService] "${table}" is not a table with i18n fields — known: ${Object.entries(
					this._tables,
				)
					.filter(([, value]) => i18nMetaOf(value))
					.map(([name]) => name)
					.join(', ')}`,
			)
		}

		const primaryKey = Object.entries(getTableColumns(found)).find(
			([, column]) =>
				(
					column as {
						primary: boolean
					}
				).primary,
		)?.[0]

		if (!primaryKey) {
			throw new Error(`[I18nService] "${table}" has no primary key`)
		}

		return {
			key: table,
			meta,
			primaryKey,
			registration: this._registrations[table],
			table: found,
		}
	}
}
