/**
 * The LLM half of content i18n: the handler of `i18n.translation_requested`,
 * the prompt, the cache and the metrics. The call itself — provider, model,
 * retries, circuit, daily ceiling — is `@turystack/nestjs-ai`'s, an optional
 * peer this entry point alone needs.
 *
 * Loaded only by the workers. The API never does: its writes only publish the
 * request.
 *
 * @example
 * ```ts
 * // apps/workers/src/database-translation/translate-content.handler.ts
 * AiModule.register((config) => ({
 *   apiKeys: { anthropic: config.get('ANTHROPIC_API_KEY') },
 *   roles: {
 *     translator: {
 *       provider: config.get('TRANSLATION_PROVIDER'),
 *       model: config.get('TRANSLATION_MODEL'),
 *     },
 *   },
 * })),
 * TranslationModule.forRoot({
 *   role: 'translator',
 *   locales: CONTENT_LOCALES,
 *   glossary: [{ term: 'Acme Booking', keep: true }],
 * })
 *
 * @Handler('eventbridge-sqs', { event: TranslationRequested }, { queue: { maxReceive: 4 } })
 * class TranslateContentHandler extends TranslationHandler {}
 * ```
 */

export {
	TRANSLATION_REQUESTED,
	type TranslationRequest,
	TranslationRequested,
	translationRequestSchema,
} from '@/i18n/i18n.event.js'
export {
	MemoryTranslationCache,
	StoreTranslationCache,
} from '@/translation/translation.cache.js'
export {
	TranslationConfigError,
	TranslationError,
	TranslationLimitError,
} from '@/translation/translation.errors.js'
export {
	MemoryTranslationIdempotency,
	TranslationHandler,
	TranslationModule,
	type TranslationModuleOptions,
	type TranslationOptionsInput,
} from '@/translation/translation.module.js'
export {
	type TranslationLimits,
	TranslationService,
} from '@/translation/translation.service.js'
export type {
	GlossaryEntry,
	TranslationCache,
	TranslationIdempotency,
	TranslationKeyValueStore,
	TranslationMetric,
	TranslationOutcome,
} from '@/translation/translation.types.js'
