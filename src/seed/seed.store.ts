import { ne, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'

import type { MaterializeSchema } from '@/drizzle/schema-builder.drizzle.js'
import type { seedTables } from '@/seed/seed.schema.js'

type AppliedSeedTable = MaterializeSchema<
	ReturnType<typeof seedTables>
>['applied_seed']

/**
 * Records the fingerprint when it is not the one stored. One statement, so two
 * processes seeding at once cannot both take it: the second waits on the row,
 * then finds the fingerprint already there.
 *
 * @returns whether it was recorded.
 */
export async function recordSeed(
	client: unknown,
	table: unknown,
	seed: {
		fingerprint: string
		seed_key: string
	},
): Promise<boolean> {
	const appliedSeed = table as AppliedSeedTable
	const recorded = await (client as NodePgDatabase)
		.insert(appliedSeed)
		.values(seed)
		.onConflictDoUpdate({
			set: {
				applied_at: sql`now()`,
				fingerprint: seed.fingerprint,
			},
			setWhere: ne(appliedSeed.fingerprint, seed.fingerprint),
			target: appliedSeed.seed_key,
		})
		.returning({
			seed_key: appliedSeed.seed_key,
		})

	return recorded.length > 0
}
