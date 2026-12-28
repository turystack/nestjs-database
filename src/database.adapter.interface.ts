import type { TransactionOptions } from '@/database.types.js'

import type { I18nRuntime } from '@/i18n/i18n.runtime.js'
import type { I18nFieldHints } from '@/i18n/i18n.types.js'

/** A table's registration as the engine receives it, its types erased. */
export type TableRegistrationInput = {
	entity?: new (row: never) => object
	/** Translator hints per i18n field — see `I18nFieldHints`. */
	i18n?: Record<string, I18nFieldHints>
	/** The table's `defineReaders`: which rows each kind of reader sees. */
	readers?: {
		readonly filters: Readonly<Record<string, unknown>>
		readonly table: unknown
	}
	softDelete?: string
}

/**
 * How a transaction behaves on one engine.
 *
 * Split from {@link DatabaseAdapter} because `@Transactional` is a bare method
 * decorator with no injection: it reaches the strategy through the registry in
 * `transaction.context.ts`, not through DI, and it has no use for the rest of
 * the adapter.
 */
export interface TransactionStrategy {
	/**
	 * Runs `work` inside one transaction and returns what it returned.
	 *
	 * The handle passed to `work` is what every repository call inside the tree
	 * will read, so it has to answer the same surface the client does. An engine
	 * that cannot open a handle passes a buffer that collects the writes and
	 * flushes them before this resolves.
	 */
	run<TResult>(
		client: unknown,
		work: (handle: unknown) => Promise<TResult>,
		options?: TransactionOptions,
	): Promise<TResult>
}

/**
 * One engine, behind three questions.
 *
 * Deliberately not the shape of a database client: `TableRepository`'s private
 * `DatabaseProxy` is what Drizzle happens to look like, and asking a key-value store
 * to grow `.select().from()` would be modelling the second engine on the first.
 * What the module actually needs from an engine is these three answers, and
 * each one already lives in its own file today.
 */
export interface DatabaseAdapter {
	/**
	 * Connects and materializes the schema, together, once at boot.
	 *
	 * Together and not as two calls because the tables the client is built with
	 * and the tables the repositories are built from have to be the same
	 * objects: Drizzle's relational query builder keys off their identity, and
	 * materializing twice would hand out two sets that look alike and are not.
	 */
	initialize(): Promise<{
		client: unknown
		tables: Record<string, unknown>
	}>

	/**
	 * One repository per table.
	 *
	 * `getClient` is read on every call rather than captured, so a transaction
	 * handle in flight substitutes for the client without the repository
	 * knowing a transaction exists.
	 *
	 * `registration` is what the application declared for this table — the
	 * entity to hydrate, the soft-delete column. An engine that cannot honour
	 * part of it refuses at boot rather than ignoring it. `registrations` is
	 * every table's, for an engine whose reads reach related tables.
	 */
	createRepository(input: {
		getClient: () => unknown
		/** How an i18n write requests its translation. */
		i18n?: I18nRuntime
		registration?: TableRegistrationInput
		registrations: Record<string, TableRegistrationInput>
		table: unknown
		tableName: string
	}): object

	/**
	 * Lets go of what `initialize` connected — the pool, the SDK client — when
	 * the application closes. Without it a closed app keeps its connections
	 * until the engine times them out: a test suite that boots one app per
	 * test runs the database out of connections, and a process waits on them
	 * before it can exit.
	 */
	close(client: unknown): Promise<void>

	/** How `@Transactional` runs here. */
	readonly transaction: TransactionStrategy
}
