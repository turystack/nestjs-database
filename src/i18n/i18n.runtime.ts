import { onAfterCommit } from '@/transaction.context.js'

import type { TranslationRequest } from '@/i18n/i18n.event.js'

/** Hands one translation request to the bus. */
export type I18nPublish = (request: TranslationRequest) => void

/**
 * What the repositories need to request translations: the app's publisher,
 * resolved on the first i18n write — not at boot, so an app that never writes
 * i18n content needs no publisher at all.
 */
export type I18nRuntime = {
	publisher(): Promise<I18nPublish>
}

/** Looks a provider up across the app, `undefined` when nobody provides it. */
export type ProviderLookup = (token: unknown) => unknown

/**
 * The runtime `DatabaseModule` builds: `PublisherService` of
 * `@turystack/nestjs-events` (an optional peer, imported only here), found
 * anywhere in the app — `PublisherModule` in the API, `WorkersModule` in the
 * workers. Missing either, the first i18n write fails before it reaches the
 * database, naming what to register: content written with nobody to
 * translate it would stay in one language without anyone noticing.
 */
export function createI18nRuntime(lookup: ProviderLookup): I18nRuntime {
	let resolved: Promise<I18nPublish> | undefined

	const resolve = async (): Promise<I18nPublish> => {
		let publisherModule: typeof import('@turystack/nestjs-events/publisher')

		try {
			publisherModule = await import('@turystack/nestjs-events/publisher')
		} catch {
			throw new Error(
				'[DatabaseModule] an i18n write requests its translation through @turystack/nestjs-events, which is not installed — add it and register PublisherModule (API) or WorkersModule (workers)',
			)
		}

		const publisher = lookup(publisherModule.PublisherService) as
			| InstanceType<typeof publisherModule.PublisherService>
			| undefined

		if (!publisher) {
			throw new Error(
				'[DatabaseModule] an i18n write requests its translation through PublisherService, which this app does not provide — register PublisherModule (API) or WorkersModule (workers)',
			)
		}

		const { TranslationRequested } = await import('@/i18n/i18n.event.js')

		// The contract is an `EventContract` by shape; the cast only bridges two
		// installed copies of zod in a workspace, which a project dedupes.
		return (request) =>
			publisher.publish(TranslationRequested as never, request as never)
	}

	return {
		publisher() {
			// A failed lookup is not cached: registering the module and retrying
			// the write is how it is fixed in a running test.
			resolved ??= resolve().catch((error: unknown) => {
				resolved = undefined
				throw error
			})

			return resolved
		},
	}
}

/**
 * Publishes after the outermost commit of the transaction in flight — and
 * never on a rollback — or at once outside one: an event never announces a
 * write that did not happen.
 */
export function publishAfterCommit(
	publish: I18nPublish,
	requests: TranslationRequest[],
): void {
	if (requests.length === 0) {
		return
	}

	const send = () => {
		for (const request of requests) {
			publish(request)
		}
	}

	if (!onAfterCommit(send)) {
		send()
	}
}
