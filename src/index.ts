/**
 * The engine-neutral surface: the factories, the wiring, and the contract.
 *
 * What is deliberately absent is the type machinery. `CreateInput`,
 * `WhereCallback`, `DynamoQueryInput`, `PgSchemaBuilder` and the rest still
 * exist and still type every call — they are simply not nameable through an
 * import, because naming them is how an application starts writing signatures
 * against this package's internals instead of against its own domain.
 *
 * Inference is unaffected: `order.findById(id)` returns the row — or the
 * registered entity — without the application naming either. The row type has
 * one source, the schema.
 *
 * `Repository<'order'>` is the one deliberate exception. A constructor
 * parameter needs a written type, and the only thing this one asks the
 * application to write is the table's name; everything behind it is derived.
 *
 * Engine-specific factories live behind their own entry points —
 * `@turystack/nestjs-database/postgresql` and `/dynamodb` — so an application
 * that registers one adapter never resolves the other's types, and never
 * installs the peer behind it.
 */

/**
 * The id format is `@turystack/fields/id`'s; these are re-exported so a
 * backend reads one package for its keys. The repository makes a row's id on
 * insert — `generateId` is for fixtures, mocks and tests.
 */
export type { PrefixedId } from '@turystack/fields/id'
export {
	generateId,
	idPrefixOf,
	idTimestamp,
	isId,
} from '@turystack/fields/id'

export type { AuditActorReader } from '@/audit.context.js'
export {
	currentAuditActor,
	registerAuditActor,
} from '@/audit.context.js'
export { DATABASE_SERVICE } from '@/database.constants.js'
export {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
	defineDynamoDatabaseSchema,
	defineDynamoDatabaseTables,
} from '@/database.helpers.js'
export { DatabaseModule } from '@/database.module.js'
export { DatabaseService } from '@/database.service.js'
export type {
	DatabaseModuleOptions,
	DatabaseServiceRegistry,
	DatabaseTableRegistry,
	InferDatabaseConfig,
	InferDatabaseTables,
	InferDynamoDatabaseConfig,
	Repository,
	RepositoryName,
	RepositoryWith,
} from '@/database.types.js'
export { RESERVED_ID_PREFIXES } from '@/id.js'
export {
	getRepositoryToken,
	InjectRepository,
} from '@/inject-repository.js'
export type { TestContextReader } from '@/test-context.js'
export {
	IS_TEST_COLUMN,
	isInTestContext,
	registerTestContextReader,
} from '@/test-context.js'
export {
	getCurrentTransaction,
	onAfterCommit,
	onBeforeCommit,
	outsideTransaction,
	transactionState,
} from '@/transaction.context.js'
export type { IsolationLevel } from '@/transactional.js'
export { Transactional } from '@/transactional.js'

/**
 * The names the three factories above return.
 *
 * They are exported for one reason: an application that declares its schema in
 * a workspace package emits a `.d.ts` for it, and TypeScript refuses to write
 * a declaration whose inferred type it cannot name (TS2883). Hiding these made
 * every generated repository fail its own build.
 *
 * They are not meant to be written by hand. A signature that names
 * `ColumnMap` or `DynamoTableMap` is a signature written against this
 * package's internals; the schema is the one place these belong, and
 * inference puts them there without anyone typing them.
 */
export type { MaterializeSchema } from '@/drizzle/schema-builder.drizzle.js'
export type {
	ColumnMap,
	IsTestColumns,
	PgSchemaBuilder,
	RelationsHelpers,
} from '@/drizzle/schema-builder.types.drizzle.js'
export type {
	DynamoAttribute,
	DynamoIdAttribute,
	DynamoIndexes,
	DynamoSchemaBuilder,
	DynamoTableDefinition,
	DynamoTableMap,
	IsTestAttributes,
	WithIsTestAttribute,
} from '@/dynamodb/schema-builder.types.dynamodb.js'
export type { I18nTableMeta } from '@/i18n/i18n.column.js'
export type { LocaleReader } from '@/i18n/i18n.locale.js'
export {
	currentLocale,
	normalizeLocale,
	readReference,
	registerLocaleReader,
	runInLocale,
} from '@/i18n/i18n.locale.js'
export type { ContentLocale } from '@/i18n/i18n.repository.js'
export { contentLocales } from '@/i18n/i18n.repository.js'
export type {
	CuratedText,
	CuratedTextValues,
	TranslationSource,
	TranslationSourceField,
	TranslationValues,
} from '@/i18n/i18n.service.js'
export { I18nService } from '@/i18n/i18n.service.js'
export type {
	I18nCompanionColumns,
	I18nFieldHints,
	I18nSourceLocale,
	I18nTextBuilder,
	I18nTextOptions,
} from '@/i18n/i18n.types.js'
export {
	I18N_FIELD,
	I18N_REFERENCE_KEY,
	I18N_REVISION_COLUMN,
} from '@/i18n/i18n.types.js'
export type {
	DefineReadersOptions,
	ReaderFilter,
	ReaderOptions,
	TableReaders,
} from '@/repository/table-readers.js'
export {
	defineReaders,
	readerKindsOf,
	WORKSPACE_SCOPE_COLUMN,
} from '@/repository/table-readers.js'
export {
	type DatabaseCursorCode,
	DatabaseCursorError,
	DatabaseDuplicateKeyError,
	DatabaseRelationMissingError,
	DatabaseStaleRecordError,
	DatabaseTransactionConflictError,
	RecordNotCreatedError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'
// Named by the declaration of a relations constant whose `where` is a callback.
export type { RepositoryOperatorsOf } from '@/repository/table-repository.types.js'
export { violatesUnique } from '@/repository/unique-violation.js'
export { APPLIED_SEED_TABLE, seedTables } from '@/seed/seed.schema.js'
export { SeedService } from '@/seed/seed.service.js'
