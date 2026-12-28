import { z } from 'zod'

/**
 * What an i18n write puts on the bus once it commits: which row, at which
 * revision — never the text. The worker reads the row as it is when the
 * event arrives, so a text edited since is translated in its latest form,
 * and a revision that moved on is skipped.
 */
export const translationRequestSchema = z.object({
	/** The revision the row had when the write committed. */
	revision: z.number().int().nonnegative(),
	/** The row's primary key, as text. */
	row_id: z.string().min(1),
	/** The schema key of the table (`school`, `rental_term`). */
	table: z.string().min(1),
})

/** The payload of {@link TranslationRequested}. */
export type TranslationRequest = z.infer<typeof translationRequestSchema>

/** The event name, generic: one per project, whatever the table. */
export const TRANSLATION_REQUESTED = 'i18n.translation_requested'

/**
 * Published after the commit of every write that leaves an i18n field
 * without one of its locales; consumed by the translation handler
 * (`@turystack/nestjs-database/translation`).
 *
 * An `EventContract` of `@turystack/nestjs-events` by shape — the same frozen
 * `{ name, schema }` `defineEvent` returns — written out so the root of this
 * package never imports the events package: it imports this one lazily.
 */
export const TranslationRequested: Readonly<{
	name: typeof TRANSLATION_REQUESTED
	schema: typeof translationRequestSchema
}> = Object.freeze({
	name: TRANSLATION_REQUESTED,
	schema: translationRequestSchema,
})
