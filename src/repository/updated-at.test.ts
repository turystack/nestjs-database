import { getTableColumns } from 'drizzle-orm'
import { PgDialect, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import {
	firstUpdatedAt,
	nextUpdatedAt,
	refuseCoarseUpdatedAt,
	refuseUpdatedAt,
	sameUpdatedAt,
	UPDATED_AT_COLUMN,
} from '@/repository/updated-at.js'

const account = pgTable('account', {
	name: text('name'),
	updated_at: timestamp('updated_at', {
		withTimezone: true,
	}),
})

const note = pgTable('note', {
	updated_at: timestamp('updated_at'),
})

const textual = pgTable('textual', {
	updated_at: timestamp('updated_at', {
		mode: 'string',
		withTimezone: true,
	}),
})

const coarse = pgTable('coarse', {
	updated_at: timestamp('updated_at', {
		precision: 0,
	}),
})

const dialect = new PgDialect()

describe('updated-at', () => {
	it('should name the column the repository keeps as the version', () => {
		expect(UPDATED_AT_COLUMN).toBe('updated_at')
	})

	it('should stamp an insert with the clock, truncated to the millisecond', () => {
		expect(dialect.sqlToQuery(firstUpdatedAt(account.updated_at)).sql).toBe(
			"date_trunc('milliseconds', clock_timestamp() + interval '999 microseconds')",
		)
	})

	it('should take the clock in UTC for a timestamp without zone', () => {
		expect(dialect.sqlToQuery(firstUpdatedAt(note.updated_at)).sql).toBe(
			"date_trunc('milliseconds', (clock_timestamp() at time zone 'UTC') + interval '999 microseconds')",
		)
	})

	it('should stamp an update at least one millisecond past the row', () => {
		expect(dialect.sqlToQuery(nextUpdatedAt(account.updated_at)).sql).toBe(
			`date_trunc('milliseconds', greatest(clock_timestamp(), "account"."updated_at" + interval '1 millisecond'))`,
		)
	})

	it('should compare the loaded version to the millisecond', () => {
		const query = dialect.sqlToQuery(
			sameUpdatedAt(account.updated_at, new Date('2026-12-06T10:00:00.123Z')),
		)

		expect(query.sql).toBe(
			`date_trunc('milliseconds', "account"."updated_at") = $1`,
		)
		expect(query.params).toEqual([
			'2026-12-06T10:00:00.123Z',
		])
	})

	it('should compare a version read as text exactly', () => {
		const query = dialect.sqlToQuery(
			sameUpdatedAt(textual.updated_at, '2026-12-06 10:00:00.123456+00'),
		)

		expect(query.sql).toBe(`"textual"."updated_at" = $1`)
		expect(query.params).toEqual([
			'2026-12-06 10:00:00.123456+00',
		])
	})

	it('should refuse an updated_at stored below the millisecond', () => {
		expect(() =>
			refuseCoarseUpdatedAt(getTableColumns(coarse), 'coarse'),
		).toThrow(/needs precision 3 or more/)
		expect(() =>
			refuseCoarseUpdatedAt(getTableColumns(account), 'account'),
		).not.toThrow()
		expect(() => refuseCoarseUpdatedAt({}, 'log')).not.toThrow()
	})

	it('should refuse an updated_at a caller writes', () => {
		expect(() =>
			refuseUpdatedAt(
				{
					updated_at: new Date(),
				},
				{
					updated_at: account.updated_at,
				},
				'account',
			),
		).toThrow(/the repository stamps it on every update/)
	})

	it('should let a write without updated_at, or a table without it, pass', () => {
		expect(() =>
			refuseUpdatedAt(
				{
					name: 'a',
				},
				{
					updated_at: account.updated_at,
				},
				'account',
			),
		).not.toThrow()
		expect(() =>
			refuseUpdatedAt(
				{
					updated_at: new Date(),
				},
				{},
				'log',
			),
		).not.toThrow()
	})
})
