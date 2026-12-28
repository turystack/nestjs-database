import { AsyncLocalStorage } from 'node:async_hooks'

/** Supplies the locale of the operation in flight — the request's, else the signed-in person's. */
export type LocaleReader = () => string | undefined

/**
 * What a locale may look like once it reaches this package: lower case, `-`
 * between subtags (`pt-br`, `en`, `zh-hant`). It becomes a SQL literal and part
 * of a column name, so anything else is refused, never escaped.
 */
const LOCALE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/

/**
 * The one spelling every comparison uses: trimmed, lower case, `-` between
 * subtags. `pt_BR`, ` pt-BR ` and `PT-br` all become `pt-br`.
 */
export function normalizeLocale(tag: string): string {
	return tag.trim().replaceAll('_', '-').toLowerCase()
}

/** Whether `locale` is already in the one spelling this package accepts. */
export function isLocale(locale: unknown): locale is string {
	return typeof locale === 'string' && LOCALE.test(locale)
}

/** The explicit locale set by {@link runInLocale}, its own storage like the test context. */
const localeStorage = new AsyncLocalStorage<string>()

let reader: LocaleReader | undefined

/**
 * Registers where the operation's locale comes from.
 *
 * Inverted like the audit actor: `@turystack/nestjs-context` pushes the reader
 * in (`context.locale ?? context.actor.locale`), so this package never depends
 * on the one that knows about requests. `undefined` removes it.
 */
export function registerLocaleReader(next: LocaleReader | undefined): void {
	reader = next
}

/**
 * Runs `work` with `locale` as the operation's locale: reads project into it,
 * writes are authored in it. For an entrypoint with no request — a worker, a
 * seed, an import — that knows which language its content is in. It wins over
 * the registered reader; nested, the innermost wins.
 *
 * @example
 * ```ts
 * await runInLocale('fr', () => this.importSchools.execute(rows))
 * ```
 */
export function runInLocale<T>(locale: string, work: () => T): T {
	const normalized = normalizeLocale(locale)

	if (!isLocale(normalized)) {
		throw new Error(
			`[i18n] runInLocale got "${locale}", which is not a locale tag (pt-br, en, zh-hant)`,
		)
	}

	return localeStorage.run(normalized, work)
}

/**
 * The locale of the operation in flight, normalized: {@link runInLocale}'s,
 * else the registered reader's. `undefined` when neither has one — reads then
 * show the source text, and an i18n write is refused.
 */
export function currentLocale(): string | undefined {
	const explicit = localeStorage.getStore()

	if (explicit) {
		return explicit
	}

	const read = reader?.()

	if (!read) {
		return undefined
	}

	const normalized = normalizeLocale(read)

	return isLocale(normalized) ? normalized : undefined
}

/** Marks an operation that reads references (`readReference`). */
const referenceStorage = new AsyncLocalStorage<true>()

/**
 * Runs `work` reading every i18n field as its reference text — what was typed,
 * whatever the reader's locale. For an edit form: it shows and saves the
 * reference, and the translations follow from it. A sort, filter or search on
 * an i18n field inside it reads the reference column too.
 *
 * @example
 * ```ts
 * const school = await readReference(() => this.school.findByIdOrThrow(id, notFound))
 * ```
 */
export function readReference<T>(work: () => T): T {
	return referenceStorage.run(true, work)
}

/** The locale a read projects into: none (the reference) inside `readReference`. */
export function readLocale(): string | undefined {
	return referenceStorage.getStore() ? undefined : currentLocale()
}

/**
 * The locale a sort, filter or search on an i18n field reads through: none —
 * the reference column — inside `readReference`, like a read there.
 */
export function queryLocale(): string | undefined {
	return readLocale()
}
