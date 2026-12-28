/** One term the translator must treat the same way every time. */
export type GlossaryEntry = {
	/** The term as it appears in the source text. */
	term: string
	/** Keep it exactly as written in every locale — a brand, a place, a product name. */
	keep?: boolean
	/** The fixed rendering per locale, when it is translated. */
	translations?: Readonly<Record<string, string>>
	/** What the term means, when the word alone is ambiguous. */
	note?: string
}

/** One text to translate, as the provider receives it. */
export type TranslationTaskField = {
	/** An opaque key the provider returns the translation under. */
	key: string
	/** The reference text, as typed. */
	text: string
	/** Its language when already detected; `null` asks the provider to detect it. */
	sourceLocale: string | null
	format: 'markdown' | 'plain'
	/** What the text is (the domain's hint), when it said. */
	context?: string
	/** The locales this field needs — the reference's own is filled from it, not translated. */
	targetLocales: readonly string[]
}

/** One provider call: every text of a row, each into the locales it misses. */
export type TranslationTask = {
	fields: readonly TranslationTaskField[]
	glossary: readonly GlossaryEntry[]
}

/** What the provider found for one text. */
export type TranslationResult = {
	/** The reference's language — one of the targets when it is one of them. */
	detectedLocale: string
	/** Every target but the detected one: `{ <locale>: text }`. */
	texts: Record<string, string>
}

/**
 * What a shared key-value store must offer to back the cache across
 * instances — the shape of `CacheService` (`@turystack/nestjs-cache`),
 * typed structurally so this package never imports it.
 */
export type TranslationKeyValueStore = {
	get<T = string>(key: string): Promise<T | null>
	set<T = string>(
		key: string,
		value: T,
		options?: {
			timeToLiveSeconds?: number
		},
	): Promise<boolean>
}

/** Remembers translations by `hash(source locale, target locale, text, …)`. */
export interface TranslationCache {
	get(key: string): Promise<string | undefined>
	set(key: string, text: string): Promise<void>
}

/**
 * What the handler needs from `IdempotencyService`
 * (`@turystack/nestjs-idempotency`), typed structurally like
 * `EmailIdempotency`: `run(key, operation, { mode: 'skip' })` runs once per
 * key and resolves to `undefined` for a repeat.
 */
export type TranslationIdempotency = {
	run<T>(
		key: string,
		operation: () => Promise<T>,
		options?: {
			mode?: 'replay' | 'skip'
			/** How long the in-flight guard holds — at least one call with its retries. */
			lockTimeToLiveMilliseconds?: number
		},
	): Promise<T | undefined>
}

/** How one request ended. */
export type TranslationOutcome =
	/** Translations applied. */
	| 'applied'
	/** Translation is turned off (the role's `provider: 'none'`): acknowledged, nothing read or called. */
	| 'disabled'
	/** Already handled — a redelivery. */
	| 'duplicate'
	/** The row is gone or has nothing left to translate. */
	| 'nothing_to_translate'
	/** The row moved to another revision; that revision's request translates it. */
	| 'stale'

/** One handled request, for metrics. */
export type TranslationMetric = {
	table: string
	rowId: string
	revision: number
	outcome: TranslationOutcome
	/** Field × locale pairs served from the cache. */
	cacheHits: number
	/** Field × locale pairs sent to the provider. */
	translated: number
	inputTokens: number
	outputTokens: number
	providerCalls: number
	durationMs: number
}
