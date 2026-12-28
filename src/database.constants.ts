/** DI token for the DatabaseService instance. */
export const DATABASE_SERVICE = Symbol('DATABASE_SERVICE')

/** DI token for the active {@link DatabaseAdapter} implementation. */
export const DATABASE_ADAPTER = Symbol('DATABASE_ADAPTER')

/** DI token for the resolved {@link DatabaseModuleOptions}. */
export const DATABASE_MODULE_OPTIONS = Symbol('DATABASE_MODULE_OPTIONS')

/** DI token for the connected engine: adapter, client and materialized tables. */
export const DATABASE_ENGINE = Symbol('DATABASE_ENGINE')

/**
 * DI token for every table's repository, by name.
 *
 * Internal: injecting the whole map would be `DatabaseService` with one
 * property per table again. Each `@InjectRepository(name)` token reads its
 * single entry out of it.
 */
export const DATABASE_REPOSITORIES = Symbol('DATABASE_REPOSITORIES')

/** DI token for how i18n writes request their translation (internal). */
export const DATABASE_I18N_RUNTIME = Symbol('DATABASE_I18N_RUNTIME')
