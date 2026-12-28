import { type DynamicModule, Inject, Injectable, Module } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { AiService } from '@turystack/nestjs-ai'
import { ConfigService } from '@turystack/nestjs-config'

import type { TranslationRequest } from '@/i18n/i18n.event.js'
import { isLocale, normalizeLocale } from '@/i18n/i18n.locale.js'
import { I18nService } from '@/i18n/i18n.service.js'
import {
	MemoryTranslationCache,
	StoreTranslationCache,
} from '@/translation/translation.cache.js'
import { TranslationConfigError } from '@/translation/translation.errors.js'
import {
	type TranslationLimits,
	type TranslationRuntime,
	TranslationService,
} from '@/translation/translation.service.js'
import type {
	GlossaryEntry,
	TranslationCache,
	TranslationIdempotency,
	TranslationKeyValueStore,
	TranslationMetric,
} from '@/translation/translation.types.js'

/** Options of {@link TranslationModule.forRoot} — what the workers app configures. */
export type TranslationModuleOptions = {
	/**
	 * The role of `AiModule` (`@turystack/nestjs-ai`) that translates: its
	 * provider, model, effort, retries and daily ceiling are declared there.
	 * With `provider: 'none'` every request is acknowledged as `disabled`; with
	 * `'local'` each text comes back as `[<locale>] <text>`, free and offline.
	 */
	role: string
	/**
	 * The locales this worker translates into — the product's content locales.
	 * A row asking for another one fails (non-retryable, to the DLQ) instead
	 * of being half translated. Default: whatever the row's schema declares.
	 */
	locales?: readonly string[]
	/** Terms treated the same way every time: brands kept, fixed renderings. */
	glossary?: readonly GlossaryEntry[]
	/**
	 * The class of a key-value store shared by every worker — pass
	 * `CacheService` (`@turystack/nestjs-cache`). With it the cache is
	 * shared instead of per process.
	 */
	store?: abstract new (
		...args: never[]
	) => TranslationKeyValueStore
	/**
	 * A cache of your own, or `false` to turn it off. Default: over `store`
	 * when given, else this process's memory (LRU, 10 000 entries).
	 */
	cache?: TranslationCache | false
	/**
	 * The class of a provider that dedupes across instances — pass
	 * `IdempotencyService` (`@turystack/nestjs-idempotency`). Without it the
	 * dedupe is this process's memory: a redelivery to another instance reads
	 * the row again, and finds it translated unless both ran at once.
	 */
	idempotency?: abstract new (
		...args: never[]
	) => TranslationIdempotency
	limits?: TranslationLimits
	/** Every handled request: outcome, tokens, cache hits, duration — wire it to your metrics. */
	onMetric?: (metric: TranslationMetric) => void
}

/** Options as a plain object, or a factory that reads `ConfigService`. */
export type TranslationOptionsInput =
	| TranslationModuleOptions
	| ((config: ConfigService) => TranslationModuleOptions)

const TRANSLATION_RUNTIME = Symbol('TRANSLATION_RUNTIME')

const DAY_MILLISECONDS = 86_400_000

/** The dedupe used when no `idempotency` is configured: this process only. */
export class MemoryTranslationIdempotency implements TranslationIdempotency {
	private readonly _done = new Map<string, number>()
	private readonly _running = new Map<string, Promise<unknown>>()

	constructor(
		private readonly _limit = 10_000,
		private readonly _timeToLive = DAY_MILLISECONDS,
	) {}

	async run<T>(
		key: string,
		operation: () => Promise<T>,
	): Promise<T | undefined> {
		for (
			let running = this._running.get(key);
			running;
			running = this._running.get(key)
		) {
			try {
				await running
			} catch {
				// The run failed and recorded nothing: try again unless another waiter did.
			}
		}

		const at = this._done.get(key)

		if (at !== undefined && Date.now() - at <= this._timeToLive) {
			return undefined
		}

		const pending = operation()

		this._running.set(key, pending)

		try {
			const result = await pending

			this._done.delete(key)
			this._done.set(key, Date.now())

			while (this._done.size > this._limit) {
				this._done.delete(this._done.keys().next().value as string)
			}

			return result
		} finally {
			this._running.delete(key)
		}
	}
}

/**
 * The translation worker's body, shipped undecorated like `EmailHandler`: a
 * `@Handler` here would register a lambda in every process that imports the
 * lib. The workers app declares the lambda in one line, choosing its queue:
 *
 * ```ts
 * // apps/workers/src/i18n/translate-content.handler.ts
 * @Handler('eventbridge-sqs', { event: TranslationRequested }, { queue: { maxReceive: 4 } })
 * class TranslateContentHandler extends TranslationHandler {}
 * ```
 */
@Injectable()
export abstract class TranslationHandler {
	constructor(
		@Inject(TranslationService)
		protected readonly translationService: TranslationService,
	) {}

	async execute(request: TranslationRequest): Promise<void> {
		await this.translationService.handle(request)
	}
}

@Module({})
export class TranslationModule {
	/**
	 * Registers `TranslationService` globally, in the workers app — beside
	 * `DatabaseModule`, whose `I18nService` it reads and writes rows with.
	 * The API never imports it: its writes only publish the request.
	 */
	static forRoot(options: TranslationOptionsInput): DynamicModule {
		return {
			exports: [
				TranslationService,
			],
			global: true,
			module: TranslationModule,
			providers: [
				{
					inject: [
						ModuleRef,
						AiService,
						{
							optional: true,
							token: ConfigService,
						},
					],
					provide: TRANSLATION_RUNTIME,
					useFactory: (
						ref: ModuleRef,
						aiService: AiService,
						config?: ConfigService,
					): TranslationRuntime => {
						const runtime = TranslationModule._runtime(
							TranslationModule._resolve(options, config),
							ref,
						)

						// Throws on a role nobody registered: at boot, not per record.
						aiService.role(runtime.role)

						return runtime
					},
				},
				{
					inject: [
						I18nService,
						AiService,
						TRANSLATION_RUNTIME,
					],
					provide: TranslationService,
					useFactory: (
						i18n: I18nService,
						aiService: AiService,
						runtime: TranslationRuntime,
					) => new TranslationService(i18n, aiService, runtime),
				},
			],
		}
	}

	private static _runtime(
		options: TranslationModuleOptions,
		ref: ModuleRef,
	): TranslationRuntime {
		const lookup = <T>(
			token: abstract new (...args: never[]) => T,
			what: string,
		) => {
			let found: T | undefined

			// Looked up on first use: its module may not be instantiated yet.
			return (): T => {
				if (found) {
					return found
				}

				try {
					found = ref.get(token as never, {
						strict: false,
					}) as T
				} catch {
					throw new Error(
						`[TranslationModule] ${what}: ${token.name} is not provided — register its module in this app`,
					)
				}

				return found
			}
		}
		const store = options.store && lookup(options.store, 'store')
		const cache =
			options.cache === false
				? undefined
				: (options.cache ??
					(store
						? new StoreTranslationCache(store)
						: new MemoryTranslationCache()))
		const sharedIdempotency =
			options.idempotency &&
			lookup(options.idempotency, 'idempotency (IdempotencyModule)')
		let memoryIdempotency: TranslationIdempotency | undefined

		return {
			...(cache && {
				cache,
			}),
			glossary: options.glossary ?? [],
			idempotency: () => {
				if (sharedIdempotency) {
					return sharedIdempotency()
				}

				memoryIdempotency ??= new MemoryTranslationIdempotency()

				return memoryIdempotency
			},
			limits: options.limits ?? {},
			...(options.locales && {
				locales: TranslationModule._locales(options.locales),
			}),
			...(options.onMetric && {
				onMetric: options.onMetric,
			}),
			role: options.role,
		}
	}

	private static _locales(locales: readonly string[]): readonly string[] {
		const normalized = locales.map((locale) => normalizeLocale(locale))
		const invalid = normalized.filter((locale) => !isLocale(locale))

		if (normalized.length === 0 || invalid.length > 0) {
			throw new TranslationConfigError(
				`locales must be locale tags (got ${JSON.stringify(locales)})`,
			)
		}

		return normalized
	}

	private static _resolve(
		options: TranslationOptionsInput,
		config?: ConfigService,
	): TranslationModuleOptions {
		if (typeof options !== 'function') {
			return options
		}

		if (!config) {
			throw new Error(
				'[TranslationModule] forRoot((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
			)
		}

		return options(config)
	}
}
