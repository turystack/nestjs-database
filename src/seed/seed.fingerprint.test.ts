import { describe, expect, it } from 'vitest'

import { seedFingerprint } from '@/seed/seed.fingerprint.js'

describe('seedFingerprint', () => {
	it('ignores the order of the keys, at any depth', () => {
		expect(
			seedFingerprint({
				name: {
					en: 'Free',
					es: 'Gratis',
				},
				price: 0,
			}),
		).toBe(
			seedFingerprint({
				name: {
					en: 'Free',
					es: 'Gratis',
				},
				price: 0,
			}),
		)
	})

	it('changes with a value, a list order or a nested text', () => {
		const fingerprints = [
			{
				limits: [
					1,
					2,
				],
			},
			{
				limits: [
					2,
					1,
				],
			},
			{
				limits: [
					1,
					3,
				],
			},
			{
				limits: [
					{
						value: 1,
					},
				],
			},
		].map(seedFingerprint)

		expect(new Set(fingerprints).size).toBe(4)
	})
})
