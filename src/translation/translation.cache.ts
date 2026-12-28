import { createHash } from 'node:crypto'

import type {
	GlossaryEntry,
	TranslationCache,
	TranslationKeyValueStore,
} from '@/translation/translation.types.js'

/**
 * The cache key of one translation: a SHA-256 over everything that changes
 * the answer — the text, the target locale, its format and context, the model
 * and the glossary. Never the row: the same sentence in two rows is paid once.
 * The text's language is not part of it — the text decides it.
 */
export function translationCacheKey(input: {
	context?: string
	format: string
	glossary: readonly GlossaryEntry[]
	model: string
	targetLocale: string
	text: string
}): string {
	return createHash('sha256')
		.update(
			JSON.stringify([
				input.model,
				input.targetLocale,
				input.format,
				input.context ?? '',
				input.glossary,
				input.text,
			]),
		)
		.digest('hex')
}

/**
 * The default cache: this process's memory, least recently used out first.
 * A warm worker reuses it; a stage that wants one cache across instances
 * passes its own `TranslationCache` (Redis, DynamoDB).
 */
export class MemoryTranslationCache implements TranslationCache {
	private readonly _entries = new Map<string, string>()

	constructor(private readonly _limit = 10_000) {}

	async get(key: string): Promise<string | undefined> {
		const text = this._entries.get(key)

		if (text !== undefined) {
			this._entries.delete(key)
			this._entries.set(key, text)
		}

		return text
	}

	async set(key: string, text: string): Promise<void> {
		this._entries.delete(key)
		this._entries.set(key, text)

		while (this._entries.size > this._limit) {
			this._entries.delete(this._entries.keys().next().value as string)
		}
	}
}

/** Default lifetime of a shared cached translation: 30 days. */
const SHARED_CACHE_TIME_TO_LIVE_SECONDS = 2_592_000

/**
 * The cache shared by every worker, over a key-value store —
 * `CacheService` of `@turystack/nestjs-cache` (Redis). The store is looked up
 * on first use, so its module may boot after this one.
 */
export class StoreTranslationCache implements TranslationCache {
	constructor(
		private readonly _store: () => TranslationKeyValueStore,
		private readonly _timeToLiveSeconds = SHARED_CACHE_TIME_TO_LIVE_SECONDS,
		private readonly _prefix = 'translation:cache',
	) {}

	async get(key: string): Promise<string | undefined> {
		return (
			(await this._store().get<string>(`${this._prefix}:${key}`)) ?? undefined
		)
	}

	async set(key: string, text: string): Promise<void> {
		await this._store().set(`${this._prefix}:${key}`, text, {
			timeToLiveSeconds: this._timeToLiveSeconds,
		})
	}
}
