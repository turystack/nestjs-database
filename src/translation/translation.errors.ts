/** Why a translation failed before any call to a model; past that, the error is `nestjs-ai`'s. */
export class TranslationError extends Error {
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message)
		this.name = new.target.name
	}
}

/** `TranslationModule` cannot run with its options, or a row needs a locale it does not serve. */
export class TranslationConfigError extends TranslationError {
	constructor(detail: string) {
		super(`[TranslationModule] ${detail}`, 'translation.misconfigured')
	}
}

/** A row past `maxCharactersPerRequest`: refused before any call. */
export class TranslationLimitError extends TranslationError {
	constructor(detail: string) {
		super(`[Translation] ${detail}`, 'translation.limit_exceeded')
	}
}
