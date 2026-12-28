/**
 * The change tracking `@turystack/entity` keeps, as this package reads it.
 *
 * Reached through a registered symbol on `globalThis` rather than an import:
 * the entity package installs it when it loads, every copy of it shares the
 * one store, and this package keeps no dependency on it — a table without an
 * entity never needs it.
 */
export type EntityTracker = {
	dirtyFields(entity: object): string[]
	isTracked(entity: object): boolean
	persisted(entity: object, field: string): unknown
	track(entity: object): void
}

const ENTITY_TRACKER = Symbol.for('@turystack/entity.tracker')

/** The mark `TrackedEntity` carries on its prototype. */
const TRACKED_ENTITY = Symbol.for('@turystack/entity.tracked')

/** The tracker, when `@turystack/entity` is loaded. */
export function entityTracker(): EntityTracker | undefined {
	return (
		globalThis as {
			[ENTITY_TRACKER]?: EntityTracker
		}
	)[ENTITY_TRACKER]
}

/**
 * Snapshots an entity a read or a write produced, as its persisted state —
 * only one that extends `TrackedEntity`: an entity that can never be written
 * back pays no deep copy per row.
 */
export function trackLoaded<TEntity extends object>(entity: TEntity): TEntity {
	const tracked =
		(
			entity as {
				[TRACKED_ENTITY]?: unknown
			}
		)[TRACKED_ENTITY] === true

	if (tracked) {
		entityTracker()?.track(entity)
	}

	return entity
}
