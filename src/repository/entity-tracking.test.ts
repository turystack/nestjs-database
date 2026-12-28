import { afterEach, describe, expect, it } from 'vitest'

import {
	type EntityTracker,
	entityTracker,
	trackLoaded,
} from '@/repository/entity-tracking.js'

const KEY = Symbol.for('@turystack/entity.tracker')
const holder = globalThis as Record<symbol, unknown>
const installed = holder[KEY]

afterEach(() => {
	holder[KEY] = installed
})

describe('entity-tracking', () => {
	it('should read the tracker @turystack/entity installs on globalThis', () => {
		const tracked: object[] = []
		const tracker: EntityTracker = {
			dirtyFields: () => [],
			isTracked: () => true,
			persisted: () => undefined,
			track: (entity) => {
				tracked.push(entity)
			},
		}
		const entity = {
			[Symbol.for('@turystack/entity.tracked')]: true,
			name: 'a',
		}
		const plain = {
			name: 'b',
		}

		holder[KEY] = tracker

		expect(entityTracker()).toBe(tracker)
		expect(trackLoaded(entity)).toBe(entity)
		expect(trackLoaded(plain)).toBe(plain)
		expect(tracked).toEqual([
			entity,
		])
	})

	it('should hand the entity back untouched when no tracker is installed', () => {
		const entity = {
			name: 'a',
		}

		holder[KEY] = undefined

		expect(entityTracker()).toBeUndefined()
		expect(trackLoaded(entity)).toBe(entity)
	})
})
