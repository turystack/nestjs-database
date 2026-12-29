import { and, eq, or, type SQL, sql } from 'drizzle-orm'
import { PgDialect, pgTable, text } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { enclosed } from './enclosed.js'

const dialect = new PgDialect()
const user = pgTable('user', {
	name: text('name'),
})
const guard = eq(user.name, 'mine')
const guarded = (condition: SQL | undefined) =>
	dialect.sqlToQuery(and(enclosed(condition), guard) as SQL).sql

describe('enclosed', () => {
	it('keeps a raw or from reaching past the filter beside it', () => {
		expect(guarded(sql`1 = 1 or 1 = 2`)).toBe(
			'((1 = 1 or 1 = 2) and "user"."name" = $1)',
		)
		expect(guarded(sql.raw('a OR b'))).toBe('((a OR b) and "user"."name" = $1)')
		expect(guarded(sql`${sql`a or b`}`)).toBe(
			'((a or b) and "user"."name" = $1)',
		)
		expect(guarded(sql`${sql.param(sql`a or b`)}`)).toBe(
			'((a or b) and "user"."name" = $1)',
		)
		expect(guarded(sql`(${sql`a`}) or (${sql`b`})`)).toBe(
			'(((a) or (b)) and "user"."name" = $1)',
		)
	})

	it('leaves what is already whole as it is', () => {
		expect(guarded(or(sql`a`, sql`b`))).toBe(
			'((a or b) and "user"."name" = $1)',
		)
		expect(guarded(sql`a = 1`)).toBe('(a = 1 and "user"."name" = $1)')
		expect(guarded(undefined)).toBe('"user"."name" = $1')
	})
})
