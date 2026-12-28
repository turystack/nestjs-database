import { createHash } from 'node:crypto'

import { sql } from 'drizzle-orm'
import * as pgCore from 'drizzle-orm/pg-core'

import { isLocale } from '@/i18n/i18n.locale.js'
import {
	I18N_FIELD,
	I18N_REFERENCE_KEY,
	I18N_REFERENCE_SUFFIX,
	I18N_REVISION_COLUMN,
	I18N_SOURCE_SUFFIX,
	type I18nFieldDeclaration,
	type I18nTextBuilder,
	type I18nTextOptions,
} from '@/i18n/i18n.types.js'

/** One i18n field of a materialized table, as the repository reads it. */
export type I18nFieldMeta = {
	/** The field's key — the `jsonb` column `{ locale: text }`. */
	field: string
	/** The key of the column holding the author's locale. */
	source: string
	/** Every locale the field is kept in, the source's included. */
	locales: readonly string[]
	/** Generated column key per locale; absent when the field is not queryable. */
	columns?: Readonly<Record<string, string>>
	/** Generated column holding the reference; absent when the field is not queryable. */
	reference?: string
	nullable: boolean
}

/** Every i18n field of a materialized table, and its revision column. */
export type I18nTableMeta = {
	fields: Readonly<Record<string, I18nFieldMeta>>
	revision: string
}

/** Where `materializeSchema` leaves a table's {@link I18nTableMeta}. */
const I18N_TABLE = Symbol.for('@turystack/nestjs-database/i18n-table')

/** A table's i18n fields, or `undefined` when it has none. */
export function i18nMetaOf(table: unknown): I18nTableMeta | undefined {
	if (typeof table !== 'object' || table === null) {
		return undefined
	}

	return (
		table as {
			[I18N_TABLE]?: I18nTableMeta
		}
	)[I18N_TABLE]
}

/** Attaches the meta to the drizzle table it describes, out of every enumeration. */
export function attachI18nMeta(table: object, meta: I18nTableMeta): void {
	Object.defineProperty(table, I18N_TABLE, {
		configurable: false,
		enumerable: false,
		value: meta,
		writable: false,
	})
}

/** `pt-br` → `pt_br`, the suffix of a locale's generated column. */
export function localeKey(locale: string): string {
	return locale.replaceAll('-', '_')
}

/** The generated column of `field` in `locale`. */
export function localizedColumn(field: string, locale: string): string {
	return `${field}_${localeKey(locale)}`
}

/** A schema key is written raw into generated SQL, so only snake case passes. */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/

/** Postgres truncates identifiers past 63 bytes; two long names would collide silently. */
const MAX_IDENTIFIER = 63

function identifierFor(name: string): string {
	if (name.length <= MAX_IDENTIFIER) {
		return name
	}

	const digest = createHash('sha256').update(name).digest('hex').slice(0, 8)

	return `${name.slice(0, MAX_IDENTIFIER - 9)}_${digest}`
}

const quote = (name: string) => `"${name}"`

/**
 * A text field kept in every locale of `locales`, for the schema builder:
 * `name: schema.i18nText(LOCALES).notNull()`.
 *
 * Stored as `jsonb` — the reference text as typed under `"$ref"`, each
 * translation under its locale — beside `<field>_source_locale` (the
 * reference's language, detected by the translator; `null` until then), with
 * a generated column per locale holding
 * `coalesce(<field>->>'<locale>', <field>->>'$ref')` and a btree on it — so a
 * list sorted, filtered or searched in the reader's locale reads an indexed
 * column, the reference standing in until the translation lands (see
 * DATABASE.md › i18n). The table gets `i18n_revision`, bumped whenever a
 * reference text changes.
 *
 * There is no default locale and the writer declares none: the reference is
 * whatever was typed, the translator detects its language and fills every
 * other locale.
 *
 * @param locales every locale the product serves, lower case (`pt-br`, not `pt-BR`).
 */
export function i18nText<
	const TLocales extends readonly [
		string,
		...string[],
	],
	const TOptions extends I18nTextOptions = {},
>(
	locales: TLocales,
	options?: TOptions,
): I18nTextBuilder<
	TLocales[number],
	TOptions extends {
		queryable: false
	}
		? false
		: true
> {
	const list = [
		...(locales as readonly string[]),
	]

	if (list.length === 0) {
		throw new Error('[i18nText] needs at least one locale')
	}

	for (const locale of list) {
		if (!isLocale(locale)) {
			throw new Error(
				`[i18nText] "${locale}" is not a locale in the form this package stores — lower case, "-" between subtags: pt-br, en, zh-hant`,
			)
		}
	}

	if (new Set(list).size !== list.length) {
		throw new Error(`[i18nText] repeats a locale: ${list.join(', ')}`)
	}

	const queryable = options?.queryable ?? true

	if (!queryable && (options?.search || options?.sort)) {
		throw new Error(
			'[i18nText] queryable: false has no per-locale column to index — drop search and sort, or make it queryable',
		)
	}

	const declaration: I18nFieldDeclaration = {
		locales: Object.freeze(list),
		queryable,
		search: options?.search ?? false,
		sort: queryable && (options?.sort ?? true),
	}
	const builder = pgCore.jsonb().$type<string>()

	Object.defineProperty(builder, I18N_FIELD, {
		enumerable: false,
		value: declaration,
	})

	return builder as never
}

/** The declaration on a builder, when `i18nText` made it. */
export function i18nDeclarationOf(
	builder: unknown,
): I18nFieldDeclaration | undefined {
	if (typeof builder !== 'object' || builder === null) {
		return undefined
	}

	return (
		builder as {
			[I18N_FIELD]?: I18nFieldDeclaration
		}
	)[I18N_FIELD]
}

type BuilderConfig = {
	config: {
		name: string
		notNull: boolean
		primaryKey: boolean
	}
}

type ExtraColumns = Record<
	string,
	pgCore.ExtraConfigColumn & {
		op: (opClass: string) => unknown
	}
>

/** What a table with i18n fields adds to its declaration. */
export type I18nExpansion = {
	columns: Record<string, unknown>
	constraints: (columns: never) => pgCore.PgTableExtraConfigValue[]
	meta: I18nTableMeta
}

/**
 * Expands a table's i18n fields into their companion columns, indexes and
 * check, and the meta the repository reads. `undefined` for a table with no
 * i18n field, which is then built exactly as before.
 *
 * A declaration naming a column the expansion adds is refused, not merged —
 * the same rule as `is_test`: two places spelling one column drift.
 */
export function expandI18nColumns(
	tableName: string,
	columns: Record<string, unknown>,
): I18nExpansion | undefined {
	const declared = Object.entries(columns).flatMap(([key, builder]) => {
		const declaration = i18nDeclarationOf(builder)

		return declaration
			? [
					{
						builder: builder as BuilderConfig,
						declaration,
						key,
					},
				]
			: []
	})

	if (declared.length === 0) {
		return undefined
	}

	const added: Record<string, unknown> = {}
	const fields: Record<string, I18nFieldMeta> = {}
	const claim = (key: string, builder: unknown) => {
		if (Object.hasOwn(columns, key) || Object.hasOwn(added, key)) {
			throw new Error(
				`[DatabaseModule] table "${tableName}" declares "${key}", which the schema builder adds for its i18n fields — delete the declaration`,
			)
		}

		added[key] = builder
	}
	const primaryKey = Object.entries(columns).find(
		([, builder]) => (builder as BuilderConfig).config?.primaryKey,
	)?.[0]

	for (const { builder, declaration, key } of declared) {
		const name = builder.config.name || key

		if (!IDENTIFIER.test(name)) {
			throw new Error(
				`[DatabaseModule] i18n field "${tableName}.${name}" must be a snake_case name — it is written into the generated columns' SQL`,
			)
		}

		const source = `${key}${I18N_SOURCE_SUFFIX}`
		// Null until the translator detects the reference's language.
		claim(source, pgCore.text())

		let localized: Record<string, string> | undefined
		let reference: string | undefined

		if (declaration.queryable) {
			localized = {}
			reference = `${key}${I18N_REFERENCE_SUFFIX}`

			// What a query reads with no locale (or one the field is not kept
			// in): the reference, indexed like every locale.
			claim(
				reference,
				pgCore
					.text()
					.generatedAlwaysAs(
						sql.raw(`${quote(name)}->>'${I18N_REFERENCE_KEY}'`),
					),
			)

			for (const locale of declaration.locales) {
				const column = localizedColumn(key, locale)

				claim(
					column,
					pgCore
						.text()
						.generatedAlwaysAs(
							sql.raw(
								`coalesce(${quote(name)}->>'${locale}', ${quote(name)}->>'${I18N_REFERENCE_KEY}')`,
							),
						),
				)
				localized[locale] = column
			}
		}

		fields[key] = {
			...(localized && {
				columns: Object.freeze(localized),
				reference,
			}),
			field: key,
			locales: declaration.locales,
			nullable: !builder.config.notNull,
			source,
		}
	}

	claim(I18N_REVISION_COLUMN, pgCore.integer().notNull().default(0))

	const constraints = (self: never): pgCore.PgTableExtraConfigValue[] => {
		const built = self as ExtraColumns
		const result: pgCore.PgTableExtraConfigValue[] = []

		for (const { builder, declaration, key } of declared) {
			const name = builder.config.name || key
			const meta = fields[key] as I18nFieldMeta

			// A present field always holds its reference; a detected locale is a
			// locale tag (possibly one the product does not serve — the reference
			// is kept, every served locale translated).
			result.push(
				pgCore.check(
					identifierFor(`${tableName}_${key}_i18n_check`),
					sql.raw(
						`CASE WHEN ${quote(name)} IS NULL THEN ${quote(meta.source)} IS NULL ELSE jsonb_typeof(${quote(name)}) = 'object' AND ${quote(name)} ? '${I18N_REFERENCE_KEY}' AND (${quote(meta.source)} IS NULL OR ${quote(meta.source)} ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$') END`,
					),
				),
			)

			for (const [locale, column] of [
				...Object.entries(meta.columns ?? {}),
				...(meta.reference
					? [
							[
								'reference',
								meta.reference,
							] as const,
						]
					: []),
			]) {
				const target = built[column] as pgCore.ExtraConfigColumn

				if (declaration.sort) {
					const keyColumn = primaryKey ? built[primaryKey] : undefined

					result.push(
						pgCore
							.index(
								identifierFor(`${tableName}_${key}_${localeKey(locale)}_idx`),
							)
							.on(
								target,
								...(keyColumn
									? [
											keyColumn,
										]
									: []),
							),
					)
				}

				if (declaration.search) {
					result.push(
						pgCore
							.index(
								identifierFor(
									`${tableName}_${key}_${localeKey(locale)}_trgm_idx`,
								),
							)
							.using(
								'gin',
								(built[column] as ExtraColumns[string]).op(
									'gin_trgm_ops',
								) as pgCore.ExtraConfigColumn,
							),
					)
				}
			}
		}

		return result
	}

	return {
		columns: added,
		constraints,
		meta: {
			fields: Object.freeze(fields),
			revision: I18N_REVISION_COLUMN,
		},
	}
}
