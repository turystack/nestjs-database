import { describe, expect, it, vi } from 'vitest'

import { SeedService } from '@/seed/seed.service.js'
import { passThroughTransactions } from '@/testing/pass-through-transactions.js'

passThroughTransactions()

describe('SeedService', () => {
	it.each([
		'Platform_plan:provider',
		'platform_plan:prestação',
		'platform plan',
		'platform_plan:',
		'',
	])('refuses "%s" as a key', async (key) => {
		const apply = vi.fn()

		await expect(
			new SeedService(() => undefined, {}).applyOnce(key, {}, apply),
		).rejects.toThrow('is not a seed key')
		expect(apply).not.toHaveBeenCalled()
	})

	it('names what is missing when the schema has no applied_seed', async () => {
		const apply = vi.fn()

		await expect(
			new SeedService(() => undefined, {}).applyOnce(
				'platform_plan:provider',
				{},
				apply,
			),
		).rejects.toThrow('spread seedTables(schema)')
		expect(apply).not.toHaveBeenCalled()
	})
})
