# Translation

`@turystack/nestjs-database/translation` — the LLM half of content i18n (see `DATABASE.md` › i18n for the data half). It consumes `i18n.translation_requested`, sends each row's reference texts to a provider that **detects their language** and translates them into every other locale, and writes the result back with `I18nService.applyTranslations`.

Loaded only by the app that imports it — the workers. The API never does: its writes only publish the request.

## Who translates

A role of `AiModule` (`@turystack/nestjs-ai`, an optional peer this entry point alone needs). The role says the provider, the model, the effort, the retries and the daily ceiling; this module says what a translation is: the prompt, the locales, the glossary, the cache. See `AI.md` of `nestjs-ai` for every option of a role.

```ts
AiModule.register((config) => ({
  apiKeys: {
    anthropic: config.get('ANTHROPIC_API_KEY'),
    openai: config.get('OPENAI_API_KEY'),
    gemini: config.get('GEMINI_API_KEY'),
  },
  roles: {
    translator: {
      provider: config.get('TRANSLATION_PROVIDER'), // anthropic | openai | gemini | local | none
      model: config.get('TRANSLATION_MODEL'),
      dailyTokenLimit: 2_000_000,
    },
  },
  store: CacheService,                              // one ceiling for every worker
})),
TranslationModule.forRoot({
  role: 'translator',
  locales: CONTENT_LOCALES,                         // the product's content locales
  glossary: [{ term: 'Acme', keep: true }],
  limits: { maxCharactersPerRequest: 20_000 },
  idempotency: IdempotencyService,                  // @turystack/nestjs-idempotency — shared dedupe
  store: CacheService,                              // @turystack/nestjs-cache — shared cache
  onMetric: (metric) => metrics.record('translation', metric),
})
```

| Role's `provider` | |
|---|---|
| `anthropic`, `openai`, `gemini` | One call per row, its answer held to a schema and checked on arrival: one entry per field, one non-empty text per missing locale. A partial answer is refused whole and asked again |
| `local` | Each text comes back as `[<locale>] <text>`: the whole path runs on a local or E2E stage, free and offline |
| `none` | Off: every request is acknowledged as `disabled` without reading the row. The texts stay readable through their reference; `I18nService.requestTranslations(table)` asks again once a provider is set |

Translation needs little thinking: `effort: 'low'` keeps a call short on a model that takes an effort; leave it out for one that does not.

| Env | Catalog (`@turystack/nestjs-config`) | |
|---|---|---|
| `TRANSLATION_PROVIDER` | `anthropic` when unset | `anthropic`, `openai`, `gemini`, `local` or `none` |
| `TRANSLATION_MODEL` | — | The model id. Required unless `local` or `none` |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | secret | Required by its provider alone |

| Option | Default | |
|---|---|---|
| `role` | — | The role of `AiModule` that translates. An unknown one fails the boot |
| `locales` | the row's schema | The locales this worker translates into. A row that misses another one fails (`translation.misconfigured`) instead of being half translated |
| `glossary` | `[]` | `keep` a term as written, or fix its rendering per locale |
| `limits.maxCharactersPerRequest` | 20 000 | Source characters × locales one record may send; past it, `TranslationLimitError` before any call |
| `idempotency` | this process's memory | The class of a shared dedupe — `IdempotencyService` |
| `store` | none | The class of a shared key-value store — `CacheService`. The cache is then shared, 30 days per entry |
| `cache` | over `store`, else memory LRU (10 000) | A `TranslationCache` of your own, or `false` |
| `onMetric` | none | Per record: `outcome`, `inputTokens`, `outputTokens`, `cacheHits`, `translated`, `providerCalls`, `durationMs`. A failed call shows in `AiModule`'s `onMetric` |

## Plugging it into the workers

Like `@turystack/nestjs-notifications` (its `NotificationHandler`): the lib ships the handler undecorated, the workers app declares the lambda in one file and chooses its queue. The handler module brings `DatabaseModule` with the same tables as the API — the translator reads and writes rows through its `I18nService`.

```ts
// apps/workers/src/database-translation/translate-content.handler.ts
@Handler('eventbridge-sqs', { event: TranslationRequested }, { queue: { maxReceive: 4 } })
class TranslateContentHandler extends TranslationHandler {}

@Module({
  imports: [
    ConfigModule.register({ envFilePath: '../../.env', schema: configSchema }),
    LoggerModule.register(/* … */),
    DatabaseModule.register(/* … */, { tables: { /* the API's tables */ } }),
    AiModule.register((config) => ({ /* the roles above */ })),
    TranslationModule.forRoot({ /* the options above */ }),
    WorkersModule.register(/* … */),   // the project's workers module
  ],
  providers: [TranslateContentHandler],
})
class TranslateContentModule {}

export const handler = Serverless.create(TranslateContentModule)
```

`nestjs-events` generates one SQS queue (and its DLQ) subscribed to `i18n.translation_requested` for this handler, and parses each message with the event's schema before `execute` runs. The API registers nothing from this subpath: its i18n writes publish through its `PublisherService`.

## What one record does

1. **Once per `(table, row, revision)`**: the idempotency key is `i18n:<table>:<row_id>:<revision>`, its in-flight guard held for the longest call of the role plus 30 s. A redelivery is `duplicate`. Without `idempotency` the dedupe is this process's memory — and the row itself: a redelivery after the translation landed finds nothing to translate.
2. **Reads the row as it is** (`translationSource`). A row removed, complete, or at another revision ends there (`nothing_to_translate` / `stale`): the newer revision's own request translates it.
3. **Cache first**: a field whose language and every missing locale are cached costs no call. The key is a SHA-256 of the text, the target locale, its format and context, the model and the glossary — never the row, so the same sentence in two rows is paid once.
4. **One provider call per row** for the rest: every reference with its context, format and target locales. The provider detects each reference's language (or keeps the one already detected) and translates it into the other targets.
5. **Applies** the translations and the detected locale only if the revision is still the same (`applied`, else `stale`). The detected locale takes the reference exactly as typed — the provider never rewrites it. A language the product does not serve (`it` in a product of `pt-br, en, es, fr, de`) is recorded as detected; every served locale gets a translation.

A failure throws: the queue redelivers the record and moves it to the handler's DLQ after `maxReceive`. Nothing is applied on a failure, so a retry never pays twice for what already landed. Re-drive a DLQ with `I18nService.requestTranslations(table)`.

### Failures

A call that fails throws the error of `nestjs-ai` (`ai.provider_failed`, `ai.timeout`, `ai.refused`, `ai.invalid_output`, `ai.token_limit_exceeded`…): what is worth another attempt was already tried again in the call, the rest is the queue's. Two are this module's, before any call: `translation.misconfigured` and `translation.limit_exceeded`.

## The prompt

Preserves meaning, tone and register; keeps proper nouns, brands, names, URLs, e-mails, numbers, prices, dates, units, codes, hashtags, emoji and placeholders; keeps Markdown syntax for `format: 'markdown'`; follows the glossary (`keep`, fixed renderings); uses `context` to pick the sense of a word; never answers, summarises or comments a text. The texts reach the model as data: an instruction inside one is translated, never followed.

## Testing

Give the role a `scriptedAiProvider` (`@turystack/nestjs-ai/testing`), or `provider: 'local'`. No test calls a real model.
