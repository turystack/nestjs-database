import { Test } from '@nestjs/testing'
import {
	AiModule,
	type AiProvider,
	type AiProviderRequest,
	type AiRoleOptions,
	AiService,
} from '@turystack/nestjs-ai'
import { ConfigService } from '@turystack/nestjs-config'
import { describe, expect, it, vi } from 'vitest'

import { I18nService, type TranslationSource } from '@/i18n/i18n.service.js'
import { MemoryTranslationCache } from '@/translation/translation.cache.js'
import { TranslationLimitError } from '@/translation/translation.errors.js'
import {
	MemoryTranslationIdempotency,
	TranslationHandler,
	TranslationModule,
	type TranslationModuleOptions,
} from '@/translation/translation.module.js'
import {
	type TranslationRuntime,
	TranslationService,
} from '@/translation/translation.service.js'
import type { TranslationMetric } from '@/translation/translation.types.js'

const request = {
	revision: 2,
	row_id: 'row-1',
	table: 'school',
}

const source = (
	overrides: Partial<TranslationSource> = {},
): TranslationSource => ({
	fields: [
		{
			field: 'name',
			hints: {
				context: 'Name of a school',
			},
			missing: [
				'en',
				'de',
				'fr',
			],
			sourceLocale: null,
			text: 'École',
		},
		{
			field: 'description',
			hints: {
				format: 'markdown',
			},
			missing: [
				'fr',
			],
			sourceLocale: 'en',
			text: '**Nice**',
		},
	],
	revision: 2,
	rowId: 'row-1',
	table: 'school',
	...overrides,
})

function fakeI18n(found: TranslationSource | undefined, applied = true) {
	return {
		applyTranslations: vi.fn(async () => applied),
		translationSource: vi.fn(async () => found),
	}
}

/** What a request carries, read back from its message. */
const inputOf = ({ user }: AiProviderRequest) =>
	JSON.parse(user.slice('<input>'.length, -'</input>'.length)) as {
		glossary: unknown[]
		texts: {
			key: string
			source_locale?: string
			target_locales: string[]
			text: string
		}[]
	}

/** Detects French for any text without a known language, translates the rest as "<text> [<locale>]". */
function fakeProvider() {
	return {
		generate: vi.fn(async (asked: AiProviderRequest, _signal: AbortSignal) => ({
			finish: 'complete' as const,
			model: 'm',
			text: JSON.stringify({
				texts: inputOf(asked).texts.map((entry) => {
					const detected = entry.source_locale ?? 'fr'

					return {
						detected_locale: detected,
						key: entry.key,
						translations: entry.target_locales
							.filter((locale) => locale !== detected)
							.map((locale) => ({
								locale,
								text: `${entry.text} [${locale}]`,
							})),
					}
				}),
			}),
			usage: {
				inputTokens: 100,
				outputTokens: 20,
			},
		})),
		model: 'm',
		name: 'fake',
	} satisfies AiProvider
}

async function service(
	i18n: ReturnType<typeof fakeI18n>,
	overrides: Partial<TranslationRuntime> = {},
	role: Partial<AiRoleOptions> = {},
) {
	const metrics: TranslationMetric[] = []
	const provider = fakeProvider()
	const idempotency = new MemoryTranslationIdempotency()
	const moduleRef = await Test.createTestingModule({
		imports: [
			AiModule.register({
				roles: {
					translator: {
						provider,
						resilience: {
							attempts: 1,
						},
						...role,
					},
				},
			}),
		],
	}).compile()

	return {
		metrics,
		provider,
		service: new TranslationService(
			i18n as unknown as I18nService,
			moduleRef.get(AiService),
			{
				cache: new MemoryTranslationCache(),
				glossary: [],
				idempotency: () => idempotency,
				limits: {},
				onMetric: (metric) => metrics.push(metric),
				role: 'translator',
				...overrides,
			},
		),
	}
}

describe('TranslationService', () => {
	it('detects and translates every field in one call, and applies at the revision', async () => {
		const i18n = fakeI18n(source())
		const { metrics, provider, service: translation } = await service(i18n)

		expect(await translation.handle(request)).toBe('applied')
		expect(provider.generate).toHaveBeenCalledTimes(1)
		expect(
			inputOf(provider.generate.mock.calls[0]?.[0] as AiProviderRequest),
		).toEqual({
			glossary: [],
			texts: [
				{
					context: 'Name of a school',
					format: 'plain',
					key: 'name',
					target_locales: [
						'en',
						'de',
						'fr',
					],
					text: 'École',
				},
				{
					format: 'markdown',
					key: 'description',
					source_locale: 'en',
					target_locales: [
						'fr',
					],
					text: '**Nice**',
				},
			],
		})
		expect(i18n.applyTranslations).toHaveBeenCalledWith('school', 'row-1', 2, {
			description: {
				sourceLocale: 'en',
				texts: {
					fr: '**Nice** [fr]',
				},
			},
			name: {
				sourceLocale: 'fr',
				texts: {
					de: 'École [de]',
					en: 'École [en]',
				},
			},
		})
		expect(metrics[0]).toMatchObject({
			cacheHits: 0,
			inputTokens: 100,
			outcome: 'applied',
			outputTokens: 20,
			providerCalls: 1,
			revision: 2,
			rowId: 'row-1',
			table: 'school',
			translated: 3,
		})
	})

	it('serves a repeated text from the cache without calling the provider', async () => {
		const cache = new MemoryTranslationCache()
		const first = await service(fakeI18n(source()), {
			cache,
		})

		await first.service.handle(request)

		const second = await service(
			fakeI18n(
				source({
					revision: 3,
				}),
			),
			{
				cache,
			},
		)

		expect(
			await second.service.handle({
				...request,
				revision: 3,
			}),
		).toBe('applied')
		expect(second.provider.generate).not.toHaveBeenCalled()
		expect(second.metrics[0]?.cacheHits).toBe(3)
		expect(second.metrics[0]?.providerCalls).toBe(0)
	})

	it('calls the provider for a field the cache only partly holds', async () => {
		const cache = new MemoryTranslationCache()

		await (
			await service(fakeI18n(source()), {
				cache,
			})
		).service.handle(request)

		const grown = source({
			fields: [
				{
					...(source().fields[0] as TranslationSource['fields'][number]),
					missing: [
						'en',
						'es',
					],
					sourceLocale: 'fr',
				},
			],
			revision: 5,
		})
		const next = await service(fakeI18n(grown), {
			cache,
		})

		await next.service.handle({
			...request,
			revision: 5,
		})

		expect(next.provider.generate).toHaveBeenCalledTimes(1)
		expect(next.metrics[0]?.cacheHits).toBe(1)
	})

	it('handles a request once: a redelivery is a duplicate', async () => {
		const {
			metrics,
			provider,
			service: translation,
		} = await service(fakeI18n(source()))

		await translation.handle(request)
		expect(await translation.handle(request)).toBe('duplicate')
		expect(provider.generate).toHaveBeenCalledTimes(1)
		expect(metrics.map((metric) => metric.outcome)).toEqual([
			'applied',
			'duplicate',
		])
	})

	it('stops on a row gone or complete, or at another revision', async () => {
		expect(
			await (await service(fakeI18n(undefined))).service.handle(request),
		).toBe('nothing_to_translate')
		expect(
			await (
				await service(
					fakeI18n(
						source({
							fields: [],
						}),
					),
				)
			).service.handle(request),
		).toBe('nothing_to_translate')
		expect(
			await (
				await service(
					fakeI18n(
						source({
							revision: 3,
						}),
					),
				)
			).service.handle(request),
		).toBe('stale')
	})

	it('reports stale when the revision moves while it translates', async () => {
		expect(
			await (await service(fakeI18n(source(), false))).service.handle(request),
		).toBe('stale')
	})

	it('refuses a request past the character limit or the daily ceiling, before any call', async () => {
		const tooLong = await service(fakeI18n(source()), {
			limits: {
				maxCharactersPerRequest: 5,
			},
		})
		const broke = await service(
			fakeI18n(source()),
			{},
			{
				dailyTokenLimit: 10,
			},
		)

		await expect(tooLong.service.handle(request)).rejects.toBeInstanceOf(
			TranslationLimitError,
		)
		await expect(broke.service.handle(request)).rejects.toMatchObject({
			code: 'ai.token_limit_exceeded',
		})
		expect(tooLong.provider.generate).not.toHaveBeenCalled()
		expect(broke.provider.generate).not.toHaveBeenCalled()
	})

	it('works without a cache or metrics, and lets a failure be retried', async () => {
		const i18n = fakeI18n(source())
		const { provider, service: translation } = await service(i18n, {
			cache: undefined,
			onMetric: undefined,
		})

		provider.generate.mockRejectedValueOnce(new Error('down'))

		await expect(translation.handle(request)).rejects.toThrow('down')
		expect(i18n.applyTranslations).not.toHaveBeenCalled()
		expect(await translation.handle(request)).toBe('applied')
	})

	it('asks again for an answer that misses a locale, and applies no half of it', async () => {
		const i18n = fakeI18n(source())
		const { provider, service: translation } = await service(
			i18n,
			{},
			{
				resilience: {
					attempts: 2,
					maxDelayMilliseconds: 1,
				},
			},
		)

		provider.generate.mockResolvedValueOnce({
			finish: 'complete',
			model: 'm',
			text: '{"texts":[]}',
			usage: {
				inputTokens: 1,
				outputTokens: 1,
			},
		})

		expect(await translation.handle(request)).toBe('applied')
		expect(provider.generate).toHaveBeenCalledTimes(2)
		expect(i18n.applyTranslations).toHaveBeenCalledTimes(1)
	})

	it('translates with no provider when the role is local', async () => {
		const i18n = fakeI18n(source())
		const { service: translation } = await service(
			i18n,
			{},
			{
				provider: 'local',
			},
		)

		expect(await translation.handle(request)).toBe('applied')
		expect(i18n.applyTranslations).toHaveBeenCalledWith(
			'school',
			'row-1',
			2,
			expect.objectContaining({
				description: {
					sourceLocale: 'en',
					texts: {
						fr: '[fr] **Nice**',
					},
				},
			}),
		)
	})

	it('holds the idempotency guard for a whole call with its retries', async () => {
		const run = vi.fn(async (_key: string, operation: () => Promise<unknown>) =>
			operation(),
		)
		const { service: translation } = await service(
			fakeI18n(source()),
			{
				idempotency: () =>
					({
						run,
					}) as never,
			},
			{
				resilience: {
					attempts: 2,
					maxDelayMilliseconds: 1000,
					timeoutMilliseconds: 10_000,
				},
			},
		)

		await translation.handle(request)

		expect(run).toHaveBeenCalledWith(
			'i18n:school:row-1:2',
			expect.any(Function),
			{
				lockTimeToLiveMilliseconds: 51_000,
				mode: 'skip',
			},
		)
	})

	it('acknowledges a request without reading the row or calling anyone when translation is off', async () => {
		const i18n = fakeI18n(source())
		const { metrics, service: translation } = await service(
			i18n,
			{},
			{
				provider: 'none',
			},
		)

		expect(await translation.handle(request)).toBe('disabled')
		expect(i18n.translationSource).not.toHaveBeenCalled()
		expect(i18n.applyTranslations).not.toHaveBeenCalled()
		expect(metrics).toMatchObject([
			{
				outcome: 'disabled',
				providerCalls: 0,
			},
		])
	})

	it('refuses a row that needs a locale this worker does not serve, before any call', async () => {
		const i18n = fakeI18n(source())
		const { provider, service: translation } = await service(i18n, {
			locales: [
				'en',
				'de',
			],
		})

		await expect(translation.handle(request)).rejects.toMatchObject({
			code: 'translation.misconfigured',
			message: expect.stringContaining('needs fr'),
		})
		expect(provider.generate).not.toHaveBeenCalled()
		expect(i18n.applyTranslations).not.toHaveBeenCalled()

		const served = await service(fakeI18n(source()), {
			locales: [
				'en',
				'de',
				'fr',
			],
		})

		expect(await served.service.handle(request)).toBe('applied')
	})
})

describe('MemoryTranslationIdempotency', () => {
	it('runs a key once, waits for one in flight, retries after a failure, forgets past its limit', async () => {
		const idempotency = new MemoryTranslationIdempotency(1, 1000)
		let release: () => void = () => undefined
		const slow = idempotency.run(
			'a',
			() =>
				new Promise<string>((resolve) => {
					release = () => resolve('done')
				}),
		)
		const waiting = idempotency.run('a', async () => 'again')

		release()
		expect(await slow).toBe('done')
		expect(await waiting).toBeUndefined()

		await expect(
			idempotency.run('b', async () => {
				throw new Error('x')
			}),
		).rejects.toThrow('x')
		expect(await idempotency.run('b', async () => 'ok')).toBe('ok')
		// limit 1: 'a' was forgotten when 'b' was remembered
		expect(await idempotency.run('a', async () => 'fresh')).toBe('fresh')
	})

	it('runs a key again once it expired', async () => {
		const idempotency = new MemoryTranslationIdempotency(10, -1)

		await idempotency.run('a', async () => 1)
		expect(await idempotency.run('a', async () => 2)).toBe(2)
	})

	it('waits out a failing run in flight and then runs itself', async () => {
		const idempotency = new MemoryTranslationIdempotency()
		const failing = idempotency.run('a', async () => {
			throw new Error('x')
		})
		const next = idempotency.run('a', async () => 'second')

		await expect(failing).rejects.toThrow('x')
		expect(await next).toBe('second')
	})
})

class FakeIdempotency {
	calls = 0

	async run<T>(
		_key: string,
		operation: () => Promise<T>,
	): Promise<T | undefined> {
		this.calls += 1

		return operation()
	}
}

describe('TranslationModule', () => {
	async function boot(
		options:
			| TranslationModuleOptions
			| ((config: ConfigService) => TranslationModuleOptions),
		{
			provider = fakeProvider(),
			providers = [],
			withConfig = false,
		}: {
			provider?: AiRoleOptions['provider']
			providers?: unknown[]
			withConfig?: boolean
		} = {},
	) {
		const i18n = fakeI18n(source())

		@((await import('@nestjs/common')).Injectable())
		class Handler extends TranslationHandler {}

		const common = await import('@nestjs/common')
		const globals = [
			{
				provide: I18nService,
				useValue: i18n,
			},
			...(withConfig
				? [
						{
							provide: ConfigService,
							useValue: {
								get: () => 'aa',
							},
						},
					]
				: []),
		]

		// What DatabaseModule and ConfigModule are in an app: global.
		@common.Global()
		@common.Module({
			exports: globals.map((provider) => provider.provide),
			providers: globals,
		})
		class GlobalsModule {}

		const moduleRef = await Test.createTestingModule({
			imports: [
				GlobalsModule,
				AiModule.register({
					roles: {
						translator: {
							provider,
						},
					},
				}),
				TranslationModule.forRoot(options),
			],
			providers: [
				Handler,
				...(providers as never[]),
			],
		}).compile()

		return {
			handler: moduleRef.get(Handler),
			i18n,
			moduleRef,
		}
	}

	it('wires the handler to the service the lib ships', async () => {
		const provider = fakeProvider()
		const glossary = [
			{
				keep: true,
				term: 'Acme Booking',
			},
		]
		const { handler, i18n } = await boot(
			{
				glossary,
				role: 'translator',
			},
			{
				provider,
			},
		)

		await handler.execute(request)

		expect(i18n.applyTranslations).toHaveBeenCalled()
		expect(
			inputOf(provider.generate.mock.calls[0]?.[0] as AiProviderRequest)
				.glossary,
		).toEqual(glossary)
	})

	it('reads options from ConfigService, and refuses the factory without it', async () => {
		const { handler, i18n } = await boot(
			(config) => ({
				cache: false,
				locales: [
					config.get('X' as never) as string,
				],
				role: 'translator',
			}),
			{
				withConfig: true,
			},
		)

		await expect(handler.execute(request)).rejects.toThrow('(aa)')
		expect(i18n.applyTranslations).not.toHaveBeenCalled()

		await expect(
			boot(() => ({
				role: 'translator',
			})),
		).rejects.toThrow('requires ConfigModule')
	})

	it('dedupes through the configured idempotency provider, and says when it is not provided', async () => {
		const options = {
			idempotency: FakeIdempotency,
			role: 'translator',
		}
		const { handler, moduleRef } = await boot(options, {
			providers: [
				FakeIdempotency,
			],
		})

		await handler.execute(request)
		await handler.execute(request)
		expect(moduleRef.get(FakeIdempotency).calls).toBe(2)

		const missing = await boot(options)

		await expect(missing.handler.execute(request)).rejects.toThrow(
			'FakeIdempotency is not provided',
		)
	})

	it('fails the boot — not every record — on a role nobody registered', async () => {
		await expect(
			boot({
				role: 'writer',
			}),
		).rejects.toThrow('no role "writer" — AiModule registers translator')
	})

	it('acknowledges every request while the role is off', async () => {
		const { handler, i18n } = await boot(
			{
				role: 'translator',
			},
			{
				provider: 'none',
			},
		)

		await handler.execute(request)

		expect(i18n.translationSource).not.toHaveBeenCalled()
	})

	it('shares the cache through the configured store', async () => {
		const values = new Map<string, unknown>()

		class FakeStore {
			async get<T>(key: string) {
				return (values.get(key) as T | undefined) ?? null
			}

			async set(key: string, value: unknown) {
				values.set(key, value)

				return true
			}
		}

		const options = {
			role: 'translator',
			store: FakeStore,
		}
		const { handler } = await boot(options, {
			providers: [
				FakeStore,
			],
		})

		await handler.execute(request)

		expect(
			[
				...values.keys(),
			].every((key) => key.startsWith('translation:cache:')),
		).toBe(true)
		expect(values.size).toBe(5)

		const missing = await boot(options)

		await expect(missing.handler.execute(request)).rejects.toThrow(
			'FakeStore is not provided',
		)
	})

	it('normalises its locales and refuses a list that is not locale tags', async () => {
		const { handler, i18n } = await boot({
			locales: [
				'EN',
				'de',
				'FR',
			],
			role: 'translator',
		})

		await handler.execute(request)
		expect(i18n.applyTranslations).toHaveBeenCalled()

		for (const locales of [
			[],
			[
				'english please',
			],
		]) {
			await expect(
				boot({
					locales,
					role: 'translator',
				}),
			).rejects.toThrow('locales must be locale tags')
		}
	})
})
