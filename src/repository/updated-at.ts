import { type Column, type SQL, sql } from 'drizzle-orm'

/**
 * The column the repository keeps as the row's version. Like
 * `created_by`/`updated_by`, it is the schema key, and a table that does not
 * declare it is left alone.
 */
export const UPDATED_AT_COLUMN = 'updated_at'

/** The database clock as the column's type holds it. */
function clockOf(column: Column): SQL {
	const withTimezone = (
		column as unknown as {
			withTimezone?: boolean
		}
	).withTimezone

	// A `timestamp` without zone is read and written as UTC by Drizzle, so
	// the clock is taken in UTC too — never in the session's zone.
	return withTimezone === false
		? sql`(clock_timestamp() at time zone 'UTC')`
		: sql`clock_timestamp()`
}

/**
 * `updated_at` on an insert: the database clock, truncated to the
 * millisecond a JavaScript `Date` holds, so the value a write returns is
 * exactly the one the row keeps.
 */
export function firstUpdatedAt(column: Column): SQL {
	// Rounded up, never down: a `created_at` defaulting to `now()` in the same
	// statement keeps its microseconds, and truncating could leave
	// `updated_at` a fraction of a millisecond before it.
	return sql`date_trunc('milliseconds', ${clockOf(column)} + interval '999 microseconds')`
}

/**
 * `updated_at` on an update: the database clock, and at least one
 * millisecond past the value the row held, truncated to the millisecond.
 *
 * Evaluated by Postgres against the row it locks, so two writes of one row —
 * concurrent ones included, the second re-reading the row the first left —
 * never share a value, and `(id, updated_at)` names exactly one write. The
 * same rule a `BEFORE UPDATE` trigger with
 * `greatest(clock_timestamp(), OLD.updated_at + 1 ms)` applies; with both in
 * place the trigger's value wins and the rule still holds.
 */
export function nextUpdatedAt(column: Column): SQL {
	return sql`date_trunc('milliseconds', greatest(${clockOf(column)}, ${column} + interval '1 millisecond'))`
}

/**
 * The version condition of `update(entity)`: the row still holds the
 * `updated_at` the entity was loaded with. Compared to the millisecond, the
 * precision the loaded `Date` has.
 */
export function sameUpdatedAt(column: Column, loaded: Date | string): SQL {
	// A column read in `string` mode keeps the stored precision, so it is
	// compared as it is.
	return loaded instanceof Date
		? sql`date_trunc('milliseconds', ${column}) = ${sql.param(loaded, column)}`
		: sql`${column} = ${sql.param(loaded, column)}`
}

/**
 * Refuses an `updated_at` stored below the millisecond: Postgres rounds a
 * `timestamp(0)` to the second, so two writes in one second would share a
 * value — and an event identifier.
 */
export function refuseCoarseUpdatedAt(
	columns: Record<string, unknown>,
	table: string,
): void {
	const precision = (
		columns[UPDATED_AT_COLUMN] as
			| {
					precision?: number
			  }
			| undefined
	)?.precision
	const coarse = precision !== undefined && precision < 3

	if (coarse) {
		throw new Error(
			`[TableRepository] "${table}" declares ${UPDATED_AT_COLUMN} with precision ${precision} — the repository keeps it strictly increasing by the millisecond, so it needs precision 3 or more (the default is 6)`,
		)
	}
}

/**
 * Refuses a caller's `updated_at` on an update: the repository stamps it on
 * every write, and a value set by hand could move the version backwards —
 * two writes would then share an event identifier.
 */
export function refuseUpdatedAt(
	data: Record<string, unknown>,
	columns: Record<string, unknown>,
	table: string,
): void {
	const declared = columns[UPDATED_AT_COLUMN] !== undefined
	const written = data[UPDATED_AT_COLUMN] !== undefined

	if (declared && written) {
		throw new Error(
			`[TableRepository] "${table}" got an ${UPDATED_AT_COLUMN} to write — the repository stamps it on every update (strictly increasing, to the millisecond); leave it out`,
		)
	}
}
