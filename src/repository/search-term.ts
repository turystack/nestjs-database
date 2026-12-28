import type { SearchMode } from '@turystack/query-dsl'

/**
 * What a typed term becomes, kept apart from the SQL that uses it: it is pure,
 * and `/testing` reads a recorded search without loading Drizzle.
 */

/**
 * The accented letters a search reads as their base letter: Latin-1 and Latin
 * Extended-A, plus the Romanian `ș` and `ț` — every language of Europe
 * written in Latin letters.
 *
 * The range is a budget, not an oversight. The pattern lists the variants of
 * each letter, and `pg_trgm` gives up on an index when three letters in a row
 * have more than 256 spellings: with the whole of Unicode here no word would
 * read its trigram index.
 */
const ACCENTED_RANGES = [
	[
		0x00c0,
		0x017f,
	],
	[
		0x0218,
		0x021b,
	],
] as const

const ACCENTS = /[\u0300-\u036f]/g

const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|]/g

/** `ã` → `a`. A letter with no accent, or outside the ranges, is not here. */
const BASE_OF = new Map<string, string>()

/** `a` → `ÀÁÂ…àáâ…`, in both cases, keyed by the lower-case base. */
const VARIANTS_OF = new Map<string, string>()

for (const [first, last] of ACCENTED_RANGES) {
	for (let code = first; code <= last; code += 1) {
		const letter = String.fromCharCode(code)
		const base = letter.normalize('NFD').replace(ACCENTS, '')

		if (base !== letter) {
			const key = base.toLowerCase()

			BASE_OF.set(letter, key)
			VARIANTS_OF.set(key, `${VARIANTS_OF.get(key) ?? ''}${letter}`)
		}
	}
}

/** How much of a long term is tried first (see `searchPatterns`). */
const LEAD_LENGTH = 12

/** Each letter as itself and its accented variants, everything else literal. */
function lettersOf(characters: readonly string[]): string {
	return characters
		.map((character) => {
			const base = BASE_OF.get(character) ?? character
			const variants = VARIANTS_OF.get(base.toLowerCase())

			return variants
				? `[${base}${variants}]`
				: base.replace(REGEX_SYNTAX, '\\$&')
		})
		.join('')
}

/**
 * The term as Postgres regular expressions for `~*`, a row matching when it
 * matches every one: the whole term, and before it, when the term is long, its
 * first characters alone. Postgres rebuilds a pattern's state for each row,
 * so 53 characters cost six times an `ILIKE`; the short pattern discards the
 * rows that cannot match at the price of one.
 *
 * Only the term is rewritten. Removing the accents from the column instead
 * costs five times an `ILIKE` on every row, and needs an index of its own (see
 * DATABASE.md › Search).
 */
export function searchPatterns(term: string, mode: SearchMode): string[] {
	const characters = Array.from(term.normalize('NFC'))
	const start = mode === 'contains' ? '' : '^'
	const end = mode === 'exact' ? '$' : ''
	const whole = `${start}${lettersOf(characters)}${end}`

	return characters.length > LEAD_LENGTH
		? [
				`${start}${lettersOf(characters.slice(0, LEAD_LENGTH))}`,
				whole,
			]
		: [
				whole,
			]
}

/**
 * Where a search condition keeps what it was built from, for `readQuery`: the
 * SQL alone says it as a pattern no spec would want to spell out.
 */
export const SEARCH_RECORD = Symbol('turystack.search')
