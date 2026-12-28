import {
	I18N_REFERENCE_KEY,
	I18N_REVISION_COLUMN,
	I18N_SOURCE_SUFFIX,
} from '@/i18n/i18n.types.js'

/**
 * The extension a field declared with `search: true` needs: its trigram GIN
 * indexes use `gin_trgm_ops`. drizzle-kit does not create extensions, so the
 * first migration that adds such an index starts with this line.
 */
export const I18N_EXTENSION_SQL = 'CREATE EXTENSION IF NOT EXISTS pg_trgm;'

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/

const quote = (name: string) => {
	if (!IDENTIFIER.test(name)) {
		throw new Error(
			`[i18nConvertColumnSql] "${name}" is not a snake_case identifier`,
		)
	}

	return `"${name}"`
}

/**
 * The statements that turn an existing `text` column with rows into an i18n
 * field — what drizzle-kit cannot write, since a `text` → `jsonb` change needs
 * a `USING`. Each existing text becomes its row's reference, its language
 * unknown until the translator detects it.
 *
 * Generate the migration with drizzle-kit as usual, then replace its
 * `ALTER COLUMN "<column>" SET DATA TYPE jsonb` with these statements and keep
 * the rest of it (the generated columns, the indexes, the check). Then run
 * `I18nService.requestTranslations(table)` once, to translate the rows that
 * came in.
 *
 * @example
 * ```ts
 * i18nConvertColumnSql({ table: 'school', column: 'name' })
 * ```
 */
export function i18nConvertColumnSql(input: {
	column: string
	table: string
	/** Whether the table already has `i18n_revision` (a second field converted later). Default false. */
	hasRevision?: boolean
}): string[] {
	const table = quote(input.table)
	const column = quote(input.column)
	const source = quote(`${input.column}${I18N_SOURCE_SUFFIX}`)
	const statements = [
		`ALTER TABLE ${table} ADD COLUMN ${source} text;`,
		`ALTER TABLE ${table} ALTER COLUMN ${column} SET DATA TYPE jsonb USING CASE WHEN ${column} IS NULL THEN NULL ELSE jsonb_build_object('${I18N_REFERENCE_KEY}', ${column}) END;`,
	]

	if (!input.hasRevision) {
		statements.push(
			`ALTER TABLE ${table} ADD COLUMN "${I18N_REVISION_COLUMN}" integer DEFAULT 0 NOT NULL;`,
		)
	}

	return statements
}
