import type { TranslationAnswer } from '@/translation/translation.prompt.js'
import type { TranslationTask } from '@/translation/translation.types.js'

/**
 * The answer of a role whose provider is `local`: each text in every locale it
 * misses as `[<locale>] <text>`, so the whole path — the write, the event, the
 * worker, the row read back — runs on a local or E2E stage with no provider,
 * key or bill. An unknown language is taken for the first locale asked.
 */
export function localTranslation(task: TranslationTask): TranslationAnswer {
	return {
		texts: task.fields.map((field) => {
			const detectedLocale =
				field.sourceLocale ?? field.targetLocales[0] ?? 'und'

			return {
				detected_locale: detectedLocale,
				key: field.key,
				translations: field.targetLocales
					.filter((locale) => locale !== detectedLocale)
					.map((locale) => ({
						locale,
						text: `[${locale}] ${field.text}`,
					})),
			}
		}),
	}
}
