import { afterEach, describe, expect, it } from 'vitest'

import {
	currentLocale,
	isLocale,
	normalizeLocale,
	queryLocale,
	readLocale,
	readReference,
	registerLocaleReader,
	runInLocale,
} from '@/i18n/i18n.locale.js'

afterEach(() => {
	registerLocaleReader(undefined)
})

describe('normalizeLocale / isLocale', () => {
	it('folds case, separators and spaces into the stored spelling', () => {
		expect(normalizeLocale(' pt_BR ')).toBe('pt-br')
	})

	it('accepts only the stored spelling', () => {
		expect(isLocale('pt-br')).toBe(true)
		expect(isLocale('zh-hant')).toBe(true)
		expect(isLocale('pt-BR')).toBe(false)
		expect(isLocale("fr'; drop")).toBe(false)
		expect(isLocale(3)).toBe(false)
	})
})

describe('currentLocale', () => {
	it('is undefined with no reader and no explicit locale', () => {
		expect(currentLocale()).toBeUndefined()
	})

	it('reads the registered reader, normalized', () => {
		registerLocaleReader(() => 'pt-BR')

		expect(currentLocale()).toBe('pt-br')
	})

	it('ignores what the reader answers when it is not a locale, or nothing', () => {
		registerLocaleReader(() => 'not a locale!')
		expect(currentLocale()).toBeUndefined()

		registerLocaleReader(() => undefined)
		expect(currentLocale()).toBeUndefined()
	})

	it('prefers runInLocale over the reader, the innermost winning', () => {
		registerLocaleReader(() => 'en')

		runInLocale('FR', () => {
			expect(currentLocale()).toBe('fr')

			runInLocale('de', () => {
				expect(currentLocale()).toBe('de')
			})
		})
		expect(currentLocale()).toBe('en')
	})

	it('refuses runInLocale with something that is not a locale', () => {
		expect(() => runInLocale('x y', () => undefined)).toThrow(
			'is not a locale tag',
		)
	})
})

describe('readReference', () => {
	it('reads and queries with no locale — the reference — inside it', () => {
		registerLocaleReader(() => 'en')

		expect(readLocale()).toBe('en')
		expect(queryLocale()).toBe('en')

		readReference(() => {
			expect(readLocale()).toBeUndefined()
			expect(queryLocale()).toBeUndefined()
		})
	})
})
