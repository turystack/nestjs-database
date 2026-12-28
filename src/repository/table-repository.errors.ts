import { BadRequestError, ConflictError } from '@turystack/exceptions'

export class RecordNotFoundError extends Error {
	readonly code = 'record_not_found'

	constructor(table: string) {
		super(`[TableRepository] record not found in "${table}"`)
		this.name = 'RecordNotFoundError'
	}
}

/**
 * A read asked for a relation with `required: true` and the row has none: the
 * related row is gone, or the call's reader cannot see it. Broken data, not
 * the caller's mistake.
 */
export class DatabaseRelationMissingError extends Error {
	readonly code = 'relation_missing'

	constructor(
		/** The table of the row, and the name of the relation it lacks. */
		readonly table: string,
		readonly relation: string,
	) {
		super(
			`[TableRepository] with.${relation} on "${table}" is required, and a row has none — the related row is gone, or the reader cannot see it`,
		)
		this.name = 'DatabaseRelationMissingError'
	}
}

export class RecordNotCreatedError extends Error {
	readonly code = 'record_not_created'

	/** @param message what was refused, when it is more than "no rows". */
	constructor(table: string, message?: string) {
		super(message ?? `[TableRepository] insert returned no rows for "${table}"`)
		this.name = 'RecordNotCreatedError'
	}
}

/*
 * The errors below reach an API error body through `AppErrorTransform`, which
 * spreads `metadata` only. So `metadata` carries only what the caller can act
 * on, snake_case like the rest of the wire, and `message` is a fixed
 * sentence. The table, the item key and the reason a cursor was refused sit
 * on plain fields: on the instance and in the log line, never in the body.
 */

/** Why a list `cursor` was refused, as the caller's mistake. HTTP 400. */
export type DatabaseCursorCode =
	| 'database.cursor_expired'
	| 'database.cursor_sort_mismatch'
	| 'database.invalid_cursor'

const CURSOR_MESSAGE: Record<DatabaseCursorCode, string> = {
	'database.cursor_expired':
		'The cursor points at a record this list no longer holds. Restart from the first page.',
	'database.cursor_sort_mismatch':
		'The cursor was issued for another sort of this list. Restart from the first page.',
	'database.invalid_cursor': 'The cursor is not valid for this list.',
}

/**
 * A list `cursor` this table did not issue (`database.invalid_cursor`), issued
 * for another sort (`database.cursor_sort_mismatch`), or pointing at a row the
 * listing no longer holds (`database.cursor_expired`). HTTP 400.
 */
export class DatabaseCursorError extends BadRequestError {
	/**
	 * What exactly was wrong — tables, sorts, the column that refused a value.
	 * For the log line, not the API body.
	 */
	readonly detail?: string

	constructor(code: DatabaseCursorCode, detail?: string) {
		super(CURSOR_MESSAGE[code], undefined, code)
		this.name = 'DatabaseCursorError'

		if (detail !== undefined) {
			this.detail = detail
		}
	}
}

/**
 * DynamoDB `insert` of a key that exists. HTTP 409, code
 * `database.duplicate_key`; the table stays on `table`, the item key in full
 * on `key` — its attribute names and values, as written.
 */
export class DatabaseDuplicateKeyError extends ConflictError {
	static readonly code = 'database.duplicate_key'

	/** The table written — for the log line, not the API body. */
	readonly table: string
	/**
	 * The item's key attributes and values, in full — for the log line, not
	 * the API body.
	 */
	readonly key: Record<string, unknown>

	constructor(table: string, key: Record<string, unknown>) {
		super(
			'A record with this key already exists.',
			undefined,
			DatabaseDuplicateKeyError.code,
		)
		this.name = 'DatabaseDuplicateKeyError'
		this.table = table
		this.key = key
	}
}

/**
 * A DynamoDB transaction cancelled by a refused condition — an `insert` of a
 * key that exists. Nothing was written. HTTP 409, code
 * `database.transaction_conflict`; the engine's cancellation codes stay on
 * `reasons`.
 */
export class DatabaseTransactionConflictError extends ConflictError {
	static readonly code = 'database.transaction_conflict'

	/** DynamoDB's `CancellationReasons` codes — for the log line, not the API body. */
	readonly reasons: readonly (string | undefined)[]

	constructor(reasons: readonly (string | undefined)[]) {
		super(
			'The operation conflicts with a record that already exists. Nothing was written.',
			undefined,
			DatabaseTransactionConflictError.code,
		)
		this.name = 'DatabaseTransactionConflictError'
		this.reasons = reasons
	}
}

/**
 * `update(entity)` of a row another write changed after the entity was read:
 * its `updated_at` is no longer the one loaded. Nothing was written — writing
 * would overwrite that change and report a `before` the row no longer held.
 * HTTP 409, code `database.stale_record`; read the row again and decide
 * again. The table stays on `table`, for the log line.
 */
export class DatabaseStaleRecordError extends ConflictError {
	static readonly code = 'database.stale_record'

	/** The table written — for the log line, not the API body. */
	readonly table: string

	constructor(table: string) {
		super(
			'The record changed after it was read. Nothing was written; read it again and retry.',
			undefined,
			DatabaseStaleRecordError.code,
		)
		this.name = 'DatabaseStaleRecordError'
		this.table = table
	}
}
