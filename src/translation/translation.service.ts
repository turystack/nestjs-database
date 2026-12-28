import type { AiRole, AiService } from '@turystack/nestjs-ai'

import type { TranslationRequest } from '@/i18n/i18n.event.js'
import type {
	I18nService,
	TranslationSourceField,
	TranslationValues,
} from '@/i18n/i18n.service.js'
import { translationCacheKey } from '@/translation/translation.cache.js'
import {
	TranslationConfigError,
	TranslationLimitError,
} from '@/translation/translation.errors.js'
import { localTranslation } from '@/translation/translation.local.js'
import {
	TRANSLATION_SYSTEM_PROMPT,
	translationAnswerSchema,
	translationInput,
} from '@/translation/translation.prompt.js'
import type {
	GlossaryEntry,
	TranslationCache,
	TranslationIdempotency,
	TranslationMetric,
	TranslationOutcome,
	TranslationTask,
	TranslationTaskField,
} from '@/translation/translation.types.js'

/** Ceilings checked before any provider call. */
export type TranslationLimits = {
	/** Source characters one request may send, every field and locale counted. Default 20 000. */
	maxCharactersPerRequest?: number
}

/** What the service runs with, resolved by `TranslationModule`. */
export type TranslationRuntime = {
	cache?: TranslationCache
	glossary: readonly GlossaryEntry[]
	idempotency: () => TranslationIdempotency
	limits: TranslationLimits
	/** The locales this worker serves; a row asking for another fails. */
	locales?: readonly string[]
	onMetric?: (metric: TranslationMetric) => void
	/** The role of `AiModule` that translates. */
	role: string
}

/** The cache slot of a text's detected language, beside its translations. */
const DETECTED = '$detected'

/** What the in-flight guard holds past the longest call: reading and applying the row. */
const GUARD_MARGIN_MILLISECONDS = 30_000

/**
 * Tokens a translated text is expected to take: 3 characters each, and what
 * its JSON entry adds.
 */
const expectedTokensOf = (fields: readonly TranslationTaskField[]) =>
	fields.reduce(
		(sum, field) =>
			sum +
			field.targetLocales.length * (Math.ceil(field.text.length / 3) + 30),
		0,
	)

/**
 * The translation worker's body: one `i18n.translation_requested` record in,
 * the row's missing locales applied — once per `(table, row, revision)`.
 *
 * 1. Skips a redelivery (idempotency key `i18n:<table>:<row>:<revision>`).
 * 2. Reads what the row still misses; a row gone, complete, or at another
 *    revision ends there — that revision's own request translates it.
 * 3. Serves a field from the cache when its language and every missing
 *    locale are cached; sends the rest to the provider in one call, which
 *    detects each reference's language and translates it into the others —
 *    through `AiService`, with its retries, circuit and daily ceiling.
 * 4. Applies the translations and the detected locale only if the revision
 *    is still the same; the detected locale takes the reference as typed.
 *
 * A failure throws, so the record is retried by the queue and lands in its
 * DLQ after `maxReceive`; a request already applied is never paid twice.
 */
export class TranslationService {
	constructor(
		private readonly _i18n: I18nService,
		private readonly _aiService: AiService,
		private readonly _runtime: TranslationRuntime,
	) {}

	async handle(request: TranslationRequest): Promise<TranslationOutcome> {
		const role = this._aiService.role(this._runtime.role)

		if (!role.enabled) {
			// Off: acknowledged, so the queue does not fill its DLQ; the rows
			// keep their reference and `I18nService.requestTranslations(table)`
			// asks again once a provider is configured.
			this._metric(request, 'disabled', Date.now())

			return 'disabled'
		}

		const key = `i18n:${request.table}:${request.row_id}:${request.revision}`
		const outcome = await this._runtime
			.idempotency()
			.run(key, () => this._translate(request, role), {
				// The guard outlives one call with every retry and backoff.
				lockTimeToLiveMilliseconds:
					role.callTimeBudgetMilliseconds + GUARD_MARGIN_MILLISECONDS,
				mode: 'skip',
			})

		if (outcome === undefined) {
			this._metric(request, 'duplicate', Date.now())

			return 'duplicate'
		}

		return outcome
	}

	private async _translate(
		request: TranslationRequest,
		role: AiRole,
	): Promise<TranslationOutcome> {
		const started = Date.now()
		const source = await this._i18n.translationSource(
			request.table,
			request.row_id,
		)

		if (!source || source.fields.length === 0) {
			this._metric(request, 'nothing_to_translate', started)

			return 'nothing_to_translate'
		}

		if (source.revision !== request.revision) {
			this._metric(request, 'stale', started)

			return 'stale'
		}

		const { glossary, limits, locales } = this._runtime

		if (locales) {
			const unserved = [
				...new Set(
					source.fields.flatMap((field) =>
						field.missing.filter((locale) => !locales.includes(locale)),
					),
				),
			]

			if (unserved.length > 0) {
				throw new TranslationConfigError(
					`"${request.table}" row ${request.row_id} needs ${unserved.join(', ')}, outside the locales this worker serves (${locales.join(', ')}) — add them to TranslationModule's locales`,
				)
			}
		}
		const characters = source.fields.reduce(
			(sum, field) => sum + field.text.length * field.missing.length,
			0,
		)
		const maxCharacters = limits.maxCharactersPerRequest ?? 20_000

		if (characters > maxCharacters) {
			throw new TranslationLimitError(
				`"${request.table}" row ${request.row_id} would send ${characters} characters, past maxCharactersPerRequest (${maxCharacters})`,
			)
		}

		const values: TranslationValues = {}
		const pending: TranslationTaskField[] = []
		const cache = this._runtime.cache
		let cacheHits = 0

		// A field whose language is known (stored, or detected for the same
		// text before) and whose every missing locale is cached costs no call.
		for (const field of source.fields) {
			const detected =
				field.sourceLocale ??
				(await cache?.get(this._cacheKey(role.model, field, DETECTED)))
			const texts: Record<string, string> = {}
			let complete = detected !== undefined

			for (const locale of detected === undefined ? [] : field.missing) {
				if (locale === detected) {
					continue
				}

				const cached = await cache?.get(
					this._cacheKey(role.model, field, locale),
				)

				if (cached === undefined) {
					complete = false
				} else {
					texts[locale] = cached
					cacheHits += 1
				}
			}

			if (complete && detected !== undefined) {
				values[field.field] = {
					sourceLocale: detected,
					texts,
				}
				continue
			}

			pending.push({
				...(field.hints.context && {
					context: field.hints.context,
				}),
				format: field.hints.format ?? 'plain',
				key: field.field,
				sourceLocale: field.sourceLocale,
				targetLocales: field.missing,
				text: field.text,
			})
		}

		let inputTokens = 0
		let outputTokens = 0
		let translated = 0

		if (pending.length > 0) {
			const task: TranslationTask = {
				fields: pending,
				glossary,
			}
			const { data, usage } = await this._aiService.generate({
				expectedOutputTokens: expectedTokensOf(pending),
				input: translationInput(task),
				local: () => localTranslation(task),
				role: role.name,
				schema: translationAnswerSchema(task),
				system: TRANSLATION_SYSTEM_PROMPT,
			})

			inputTokens = usage.inputTokens
			outputTokens = usage.outputTokens

			for (const field of source.fields) {
				const result = data[field.field]

				if (!result) {
					continue
				}

				values[field.field] = {
					sourceLocale: result.detectedLocale,
					texts: result.texts,
				}
				await cache?.set(
					this._cacheKey(role.model, field, DETECTED),
					result.detectedLocale,
				)

				for (const [locale, text] of Object.entries(result.texts)) {
					translated += 1
					await cache?.set(this._cacheKey(role.model, field, locale), text)
				}
			}
		}

		const applied = await this._i18n.applyTranslations(
			request.table,
			request.row_id,
			request.revision,
			values,
		)
		const outcome: TranslationOutcome = applied ? 'applied' : 'stale'

		this._metric(request, outcome, started, {
			cacheHits,
			inputTokens,
			outputTokens,
			providerCalls: pending.length > 0 ? 1 : 0,
			translated,
		})

		return outcome
	}

	private _cacheKey(
		model: string,
		field: TranslationSourceField,
		locale: string,
	): string {
		return translationCacheKey({
			...(field.hints.context && {
				context: field.hints.context,
			}),
			format: field.hints.format ?? 'plain',
			glossary: this._runtime.glossary,
			model,
			targetLocale: locale,
			text: field.text,
		})
	}

	private _metric(
		request: TranslationRequest,
		outcome: TranslationOutcome,
		started: number,
		counts: Partial<
			Pick<
				TranslationMetric,
				| 'cacheHits'
				| 'inputTokens'
				| 'outputTokens'
				| 'providerCalls'
				| 'translated'
			>
		> = {},
	): void {
		this._runtime.onMetric?.({
			cacheHits: counts.cacheHits ?? 0,
			durationMs: Date.now() - started,
			inputTokens: counts.inputTokens ?? 0,
			outcome,
			outputTokens: counts.outputTokens ?? 0,
			providerCalls: counts.providerCalls ?? 0,
			revision: request.revision,
			rowId: request.row_id,
			table: request.table,
			translated: counts.translated ?? 0,
		})
	}
}
