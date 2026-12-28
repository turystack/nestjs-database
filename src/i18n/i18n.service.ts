import type { TableRegistrationInput } from '@/database.adapter.interface.js'

import type { I18nRuntime } from '@/i18n/i18n.runtime.js'
import type { I18nFieldHints } from '@/i18n/i18n.types.js'

/** One field of a row still missing translations, as the translator reads it. */
export type TranslationSourceField = {
	field: string
	/** The reference's language, once detected; `null` until then — the translator detects it. */
	sourceLocale: string | null
	/** The reference text, as typed. */
	text: string
	/**
	 * The locales the field still needs. Undetected, every locale it is kept
	 * in — one of them is the reference's own, which takes the reference.
	 */
	missing: string[]
	hints: I18nFieldHints
}

/** What one row needs translated, at the revision it was read at. */
export type TranslationSource = {
	table: string
	rowId: string
	revision: number
	fields: TranslationSourceField[]
}

/**
 * What the translator found, per field: the reference's detected locale and
 * the translations into the others — `{ name: { sourceLocale: 'es', texts: { en: '…', fr: '…' } } }`.
 * A text for `sourceLocale` itself is ignored: that locale takes the reference.
 */
export type TranslationValues = Record<
	string,
	{
		sourceLocale: string
		texts: Record<string, string>
	}
>

/**
 * One field written by a person in every locale it is kept in — platform
 * content a seed ships, never left to the translator:
 * `{ sourceLocale: 'pt-br', texts: { 'pt-br': 'Flexível', en: 'Flexible', … } }`.
 * `sourceLocale` is the reference: its text becomes `$ref`, and the field's
 * source locale. Typed over the product's locales, a missing one is a
 * compile error (`CuratedText<ContentLocale>`).
 */
export type CuratedText<TLocale extends string = string> = {
	sourceLocale: TLocale
	texts: Readonly<Record<TLocale, string>>
}

/** Per i18n field of one row, its curated texts: `{ name: { sourceLocale, texts } }`. */
export type CuratedTextValues = Record<string, CuratedText>

type Store = {
	writeCuratedTexts(
		table: string,
		rowId: string,
		values: CuratedTextValues,
	): Promise<boolean>
	applyTranslations(
		table: string,
		rowId: string,
		revision: number,
		values: TranslationValues,
	): Promise<boolean>
	requestTranslations(
		table: string,
		options?: {
			batch?: number
		},
	): Promise<number>
	translationSource(
		table: string,
		rowId: string,
	): Promise<TranslationSource | undefined>
}

/**
 * The i18n side of the database that is about rows, not domains: what a row
 * still needs translated, applying translations, and re-requesting them in
 * bulk. Infrastructure, like `DatabaseService` — the translation handler of
 * `@turystack/nestjs-database/translation` is its caller, a backfill job and
 * a seed (`writeCuratedTexts`) the others. A use-case never injects it: its
 * writes request translations by themselves.
 *
 * PostgreSQL only; its implementation loads with the engine, on first use,
 * so the package root never imports `drizzle-orm`.
 */
export class I18nService {
	private _store?: Promise<Store>

	constructor(
		private readonly _client: () => unknown,
		private readonly _tables: Record<string, unknown>,
		private readonly _registrations: Record<string, TableRegistrationInput>,
		private readonly _runtime: I18nRuntime,
	) {}

	/**
	 * The fields of a live row that miss a locale, with the source text and
	 * the domain's hints — `undefined` when the row is gone (deleted, soft
	 * deleted) or has nothing left to translate.
	 */
	async translationSource(
		table: string,
		rowId: string,
	): Promise<TranslationSource | undefined> {
		return (await this._resolve()).translationSource(table, rowId)
	}

	/**
	 * Merges translations into a row — only while its revision is still
	 * `revision`, and never over the source text: a translation of a text
	 * edited since is discarded, and the edit's own request brings the new
	 * one. Not an edit: neither `updated_by` nor the revision moves.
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
		return (await this._resolve()).applyTranslations(
			table,
			rowId,
			revision,
			values,
		)
	}

	/**
	 * Publishes a translation request for every live row of `table` that
	 * misses a locale — after a locale is added to the schema, after a column
	 * is converted, or to re-drive rows whose requests reached the dead-letter
	 * queue. Pages of `batch` rows (default 500) by primary key; after the
	 * commit when called inside a transaction.
	 *
	 * @returns how many requests were published.
	 */
	async requestTranslations(
		table: string,
		options?: {
			batch?: number
		},
	): Promise<number> {
		return (await this._resolve()).requestTranslations(table, options)
	}

	/**
	 * Writes texts a person curated in every locale — the platform content a
	 * seed ships — so nothing waits on the translator: each field becomes
	 * `{ "$ref": texts[sourceLocale], <locale>: text, … }` with `sourceLocale`
	 * as its source locale. The reference itself is written first, through the
	 * repository (an edit, audited and stamped): a row whose reference is not
	 * `texts[sourceLocale]` is left alone. Converges: a row already holding
	 * exactly these texts is not written; otherwise the revision goes up, so a machine
	 * translation in flight for the old texts is discarded. Every locale the
	 * field is kept in is required, and none other; the reference must be one
	 * of them. Not an edit — `updated_by` does not move — and it reaches a
	 * soft-deleted row too: the caller names the row.
	 *
	 * @returns whether the row changed; `false` when it already held them or
	 * is gone.
	 */
	async writeCuratedTexts(
		table: string,
		rowId: string,
		values: CuratedTextValues,
	): Promise<boolean> {
		return (await this._resolve()).writeCuratedTexts(table, rowId, values)
	}

	private _resolve(): Promise<Store> {
		this._store ??= import('@/i18n/i18n.store.js').then(
			({ PostgresI18nStore }) =>
				new PostgresI18nStore(
					this._client,
					this._tables,
					this._registrations,
					this._runtime,
				),
		)

		return this._store
	}
}
