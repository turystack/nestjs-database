import type { DatabaseOptions } from '@/database.types.js'

export async function createDrizzleClient(
	options: DatabaseOptions,
	schema: Record<string, unknown>,
): Promise<unknown> {
	const { drizzle } = await import('drizzle-orm/node-postgres')
	return drizzle(options.url, {
		// The schema is written in snake case now, the same way SQL is, so the
		// key and the column name already agree and this setting converts
		// nothing. It stays as a backstop: drizzle's converter is idempotent on
		// snake case input, so a consumer whose schema is still camel case keeps
		// getting `password_hash` instead of the quoted-forever `passwordHash`
		// column that made this necessary in the first place.
		//
		// `drizzle.config.ts` carries the same setting, or the migrations
		// drizzle-kit generates would name the columns the other way.
		casing: 'snake_case',
		schema,
	})
}
