import { describe, expect, it } from 'vitest'

import { withoutUndefined } from '@/write-data.js'

describe('withoutUndefined', () => {
	it('skips a key whose value is undefined and keeps null, false, 0 and empty strings', () => {
		expect(
			withoutUndefined({
				cleared: null,
				count: 0,
				empty: '',
				flag: false,
				name: 'Ana',
				skipped: undefined,
			}),
		).toEqual({
			cleared: null,
			count: 0,
			empty: '',
			flag: false,
			name: 'Ana',
		})
		expect(
			Object.keys(
				withoutUndefined({
					skipped: undefined,
				}),
			),
		).toEqual([])
	})
})
