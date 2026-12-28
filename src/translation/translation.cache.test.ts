import { describe, expect, it } from 'vitest'

import {
	MemoryTranslationCache,
	StoreTranslationCache,
	translationCacheKey,
} from '@/translation/translation.cache.js'
import type { TranslationKeyValueStore } from '@/translation/translation.types.js'

describe('translationCacheKey', () => {
	const base = {
		format: 'plain',
		glossary: [],
		model: 'm',
		targetLocale: 'en',
		text: 'École',
	}

	it('is stable for the same input and changes with anything that changes the answer', () => {
		const key = translationCacheKey(base)

		expect(translationCacheKey(base)).toBe(key)
		expect(key).toMatch(/^[0-9a-f]{64}$/)

		for (const change of [
			{
				text: 'Ecole',
			},
			{
				targetLocale: 'de',
			},
			{
				model: 'other',
			},
			{
				context: 'a name',
			},
			{
				format: 'markdown',
			},
			{
				glossary: [
					{
						keep: true,
						term: 'X',
					},
				],
			},
		]) {
			expect(
				translationCacheKey({
					...base,
					...change,
				}),
			).not.toBe(key)
		}
	})
})

describe('MemoryTranslationCache', () => {
	it('keeps the most recently used entries within its limit', async () => {
		const cache = new MemoryTranslationCache(2)

		await cache.set('a', '1')
		await cache.set('b', '2')
		expect(await cache.get('a')).toBe('1')
		await cache.set('c', '3')

		expect(await cache.get('b')).toBeUndefined()
		expect(await cache.get('a')).toBe('1')
		expect(await cache.get('c')).toBe('3')
		expect(await new MemoryTranslationCache().get('x')).toBeUndefined()
	})
})

/** An in-memory stand-in for `CacheService`. */
function fakeStore() {
	const values = new Map<string, unknown>()
	const ttl = new Map<string, number | undefined>()
	const store: TranslationKeyValueStore = {
		async get<T>(key: string) {
			return (values.get(key) as T | undefined) ?? null
		},
		async set(key, value, options) {
			values.set(key, value)
			ttl.set(key, options?.timeToLiveSeconds)

			return true
		},
	}

	return {
		store,
		ttl,
		values,
	}
}

describe('StoreTranslationCache', () => {
	it('reads and writes the shared store under its prefix, with a time to live', async () => {
		const { store, ttl, values } = fakeStore()
		const cache = new StoreTranslationCache(() => store)

		expect(await cache.get('k')).toBeUndefined()
		await cache.set('k', 'School')
		expect(await cache.get('k')).toBe('School')
		expect(values.get('translation:cache:k')).toBe('School')
		expect(ttl.get('translation:cache:k')).toBe(2_592_000)
	})
})
