import { describe, expect, it } from 'vitest'

import { searchPatterns } from '@/repository/search-term.js'

const searchPattern = (
	term: string,
	mode: 'contains' | 'exact' | 'starts_with',
) => searchPatterns(term, mode).at(-1) as string

/** What the patterns match, read by the JavaScript engine. */
const matches = (
	term: string,
	text: string,
	mode: 'contains' | 'exact' | 'starts_with' = 'contains',
) =>
	searchPatterns(term, mode).every((pattern) =>
		new RegExp(pattern, 'iu').test(text),
	)

describe('searchPattern', () => {
	it('lists the accented variants of a letter, in both cases', () => {
		expect(searchPattern('ñ', 'contains')).toBe('[nÑñŃńŅņŇň]')
		expect(searchPattern('N', 'contains')).toBe('[NÑñŃńŅņŇň]')
	})

	it('reads the same whether the term carries accents, or how they are encoded', () => {
		const plain = searchPattern('joao', 'contains')

		expect(searchPattern('joão', 'contains')).toBe(plain)
		expect(searchPattern('joão'.normalize('NFD'), 'contains')).toBe(plain)
	})

	it('matches accents on either side', () => {
		expect(matches('joao goncalves', 'João Gonçalves')).toBe(true)
		expect(matches('João Gonçalves', 'joao goncalves')).toBe(true)
		expect(matches('joao', 'Joana')).toBe(false)
	})

	it('anchors by mode', () => {
		expect(searchPattern('5', 'contains')).toBe('5')
		expect(searchPattern('5', 'starts_with')).toBe('^5')
		expect(searchPattern('5', 'exact')).toBe('^5$')
	})

	it('puts the first 12 characters before a longer term, anchored only at the start', () => {
		expect(searchPatterns('123456789012', 'exact')).toEqual([
			'^123456789012$',
		])
		expect(searchPatterns('1234567890123', 'exact')).toEqual([
			'^123456789012',
			'^1234567890123$',
		])
		expect(searchPatterns('1234567890123', 'contains')).toEqual([
			'123456789012',
			'1234567890123',
		])
		expect(
			matches('associacao de navegacao', 'A Associação de Navegação'),
		).toBe(true)
		expect(matches('associacao de navegacao', 'Associação de Esportes')).toBe(
			false,
		)
	})

	it.each([
		...'\\^$.*+?()[]{}|',
	])('escapes %j, which a pattern would read', (character) => {
		expect(searchPattern(character, 'contains')).toBe(`\\${character}`)
	})

	it.each([
		'%',
		'_',
		'-',
		'ß',
		'ø',
		'ễ',
		'й',
		'が',
		'한',
		'🏄🏽',
	])('leaves %j as it is', (character) => {
		expect(searchPattern(character, 'contains')).toBe(character)
	})

	it('keeps three letters in a row under the 256 spellings pg_trgm reads, for common words', () => {
		// The lower-case half: what an index entry holds.
		const spellings = (letter: string) =>
			[
				...searchPattern(letter, 'contains').replace(/[[\]]/g, ''),
			].filter((variant) => variant === variant.toLowerCase()).length

		for (const word of [
			'prancha',
			'coracao',
			'nunez',
			'seguranca',
		]) {
			const windows = [
				...word,
			]
				.slice(2)
				.map(
					(_letter, index) =>
						spellings(word[index] as string) *
						spellings(word[index + 1] as string) *
						spellings(word[index + 2] as string),
				)

			expect(Math.min(...windows)).toBeLessThanOrEqual(256)
		}
	})
})
