import type {
	$Type,
	ColumnBuilderBase,
	HasDefault,
	HasGenerated,
	NotNull,
} from 'drizzle-orm'
import type {
	PgIntegerBuilderInitial,
	PgJsonbBuilderInitial,
	PgTextBuilderInitial,
} from 'drizzle-orm/pg-core'

/**
 * The key an i18n column's builder carries its declaration under. A real
 * symbol at runtime (`materializeSchema` reads it to expand the column), and
 * the brand the types below find the column by.
 */
export const I18N_FIELD: unique symbol = Symbol.for(
	'@turystack/nestjs-database/i18n-field',
)

/** The column every table with an i18n field gets: bumped when a source text changes. */
export const I18N_REVISION_COLUMN = 'i18n_revision'

/**
 * The key the reference text sits under in a field's `jsonb` — the text as
 * typed, in a language nobody declared. Not a locale (a locale never starts
 * with `$`), so it can sit beside them: `{ "$ref": "École", "en": "School" }`.
 */
export const I18N_REFERENCE_KEY = '$ref'

/** Suffix of the generated column holding the reference, what a query with no locale reads. */
export const I18N_REFERENCE_SUFFIX = '_reference'

/** Suffix of the column holding the locale the translator detected the reference in. */
export const I18N_SOURCE_SUFFIX = '_source_locale'

/** How one i18n field is stored and queried. */
export type I18nTextOptions = {
	/**
	 * Generated per-locale columns (`name_fr`, …), so the field can be sorted,
	 * filtered and searched in the reader's locale. Default `true`. A long text
	 * that is only ever read — a description, terms — passes `false`: no column
	 * and no index per locale, the value is projected on read only.
	 */
	queryable?: boolean
	/** A trigram GIN index per locale, for `findPage` search. Default `false` — five GIN indexes cost every write. Needs `pg_trgm`. */
	search?: boolean
	/** A btree `(<field>_<locale>, <pk>)` per locale, for sort and keyset pages. Default `true` when queryable. */
	sort?: boolean
}

/**
 * What the domain says about one i18n field, for its translator — registered
 * in `defineDatabaseTables` (`i18n: { name: { context: '…' } }`): the schema
 * owns how the text is stored, the domain owns what it means.
 */
export type I18nFieldHints = {
	/** What the text is, in a sentence: "Name of a language school — a proper noun, usually kept". */
	context?: string
	/** `markdown` keeps its syntax intact; `plain` (default) is prose. */
	format?: 'markdown' | 'plain'
}

/** What `materializeSchema` reads off a builder made by `schema.i18nText`. */
export type I18nFieldDeclaration = {
	locales: readonly string[]
	queryable: boolean
	search: boolean
	sort: boolean
}

/**
 * The locale a source column holds, branded so the write types can leave the
 * column out: the translator fills it with the reference's detected language,
 * never a caller. A read still sees a plain string (or `null`, until detected).
 */
export type I18nSourceLocale = string & {
	readonly __i18nSourceLocale: true
}

/**
 * The builder `schema.i18nText(locales)` returns: a `jsonb` column whose TS
 * type is the projected text — a read hands back the reader's string, a write
 * takes the author's string. `query()` and `raw` see what is stored, the
 * `{ locale: text }` object.
 */
export type I18nTextBuilder<
	TLocale extends string,
	TQueryable extends boolean,
> = $Type<PgJsonbBuilderInitial<''>, string> & {
	readonly [I18N_FIELD]: {
		locales: TLocale
		queryable: TQueryable
	}
}

type AnyI18nBuilder = {
	readonly [I18N_FIELD]: {
		locales: string
		queryable: boolean
	}
}

/** `pt-br` → `pt_br`: the suffix of the generated column for a locale. */
export type LocaleKey<TLocale extends string> =
	TLocale extends `${infer THead}-${infer TTail}`
		? `${THead}_${LocaleKey<TTail>}`
		: TLocale

/** The keys of a column map declared with `schema.i18nText`. */
export type I18nFieldKeys<TColumns> = {
	[K in keyof TColumns]: TColumns[K] extends AnyI18nBuilder ? K : never
}[keyof TColumns] &
	string

type LocalesOf<TBuilder> = TBuilder extends {
	readonly [I18N_FIELD]: {
		locales: infer TLocale extends string
	}
}
	? TLocale
	: never

type QueryableKeys<TColumns> = {
	[K in I18nFieldKeys<TColumns>]: TColumns[K] extends {
		readonly [I18N_FIELD]: {
			queryable: false
		}
	}
		? never
		: K
}[I18nFieldKeys<TColumns>]

type TextBuilder = PgTextBuilderInitial<
	'',
	[
		string,
		...string[],
	]
>

type SourceBuilder = $Type<TextBuilder, I18nSourceLocale>

type GeneratedBuilder = HasGenerated<
	TextBuilder,
	{
		type: 'always'
	}
>

type RevisionBuilder = HasDefault<NotNull<PgIntegerBuilderInitial<''>>>

type GeneratedName<TColumns> = {
	[K in QueryableKeys<TColumns>]: `${K}_${LocaleKey<LocalesOf<TColumns[K]>>}`
}[QueryableKeys<TColumns>]

/**
 * The columns the schema builder adds for a table's i18n fields, as builder
 * types — so the row, the constraint callback and drizzle-kit all see them:
 *
 * - `<field>_source_locale` — the reference's detected locale, `null` until
 *   the translator detected it;
 * - `<field>_<locale>` per configured locale (queryable fields) — generated
 *   `coalesce(<field>->>'<locale>', <field>->>'$ref')`;
 * - `i18n_revision` — once per table, when it has any i18n field.
 */
export type I18nCompanionColumns<TColumns> = [
	I18nFieldKeys<TColumns>,
] extends [
	never,
]
	? {}
	: {
			[K in I18nFieldKeys<TColumns> as `${K}${typeof I18N_SOURCE_SUFFIX}`]: SourceBuilder
		} & {
			[K in GeneratedName<TColumns>]: GeneratedBuilder
		} & {
			[K in QueryableKeys<TColumns> as `${K}${typeof I18N_REFERENCE_SUFFIX}`]: GeneratedBuilder
		} & {
			[I18N_REVISION_COLUMN]: RevisionBuilder
		}

/** Any builder map — the constraint the companions are computed over. */
export type AnyColumns = Record<string, ColumnBuilderBase>
