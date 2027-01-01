import { Transactional } from '@/transactional.js'

import { seedFingerprint } from '@/seed/seed.fingerprint.js'
import { APPLIED_SEED_TABLE } from '@/seed/seed.schema.js'

const SEED_KEY = /^[a-z][a-z0-9_]*(:[a-z0-9_]+)*$/

/**
 * Applies a seed only when its content changed, so a release leaves alone what
 * people edited since the last one. Infrastructure, like `I18nService`: a seed
 * injects it, a use-case never does.
 *
 * PostgreSQL only, and the project's schema spreads `seedTables`. A seed that
 * does not use it runs every time, as before.
 */
export class SeedService {
	constructor(
		private readonly _client: () => unknown,
		private readonly _tables: Record<string, unknown>,
	) {}

	/**
	 * Runs `apply` when `content` is not what `key` last applied, and records
	 * it — both in one transaction, so a failed `apply` records nothing and the
	 * next run tries again.
	 *
	 * @param key Stable, in English, never derived from a text people edit: `platform_plan:provider`.
	 * @param content Plain data: exactly what `apply` writes. What is left out never makes it run again.
	 * @returns whether `apply` ran.
	 *
	 * @example
	 * ```ts
	 * await this.seedService.applyOnce(`platform_plan:${seed.code}`, seed, () =>
	 *   this.writePlan(seed),
	 * )
	 * ```
	 */
	@Transactional()
	async applyOnce(
		key: string,
		content: object,
		apply: () => Promise<unknown>,
	): Promise<boolean> {
		if (!SEED_KEY.test(key)) {
			throw new Error(
				`[SeedService] "${key}" is not a seed key — lowercase snake_case parts joined by ":", like "platform_plan:provider"`,
			)
		}

		const table = this._tables[APPLIED_SEED_TABLE]

		if (table === undefined) {
			throw new Error(
				`[SeedService] the schema has no "${APPLIED_SEED_TABLE}" table — spread seedTables(schema) into defineDatabaseSchema and generate the migration (PostgreSQL only)`,
			)
		}

		const { recordSeed } = await import('@/seed/seed.store.js')
		const isRecorded = await recordSeed(this._client(), table, {
			fingerprint: seedFingerprint(content),
			seed_key: key,
		})

		if (isRecorded) {
			await apply()
		}

		return isRecorded
	}
}
