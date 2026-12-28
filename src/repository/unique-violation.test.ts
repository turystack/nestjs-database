import { describe, expect, it } from 'vitest'

import { violatesUnique } from '@/repository/unique-violation.js'

const raised = (code: string, constraint: string) =>
	Object.assign(new Error('duplicate key value'), {
		code,
		constraint,
	})

describe('violatesUnique', () => {
	it('knows the constraint on the error Postgres raised, and through its wrappers', () => {
		const error = raised('23505', 'role_name_key')

		expect(violatesUnique(error, 'role_name_key')).toBe(true)
		expect(
			violatesUnique(
				new Error('Failed query', {
					cause: new Error('transaction', {
						cause: error,
					}),
				}),
				'role_name_key',
			),
		).toBe(true)
	})

	it('knows a name Postgres cut at 63 bytes', () => {
		const name = `role_${'x'.repeat(70)}_key`

		expect(violatesUnique(raised('23505', name.slice(0, 63)), name)).toBe(true)
	})

	it.each([
		[
			'another constraint',
			raised('23505', 'role_slug_key'),
		],
		[
			'a foreign key',
			raised('23503', 'role_name_key'),
		],
		[
			'no error of the database',
			new Error('role_name_key'),
		],
		[
			'nothing',
			undefined,
		],
		[
			'a text',
			'23505',
		],
	])('is not %s', (_label, error) => {
		expect(violatesUnique(error, 'role_name_key')).toBe(false)
	})

	it('ends on an error that causes itself', () => {
		const error = new Error('loop')
		error.cause = error

		expect(violatesUnique(error, 'role_name_key')).toBe(false)
	})
})
