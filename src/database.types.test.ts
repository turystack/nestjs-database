import type { PrefixedId } from '@turystack/fields/id'
import { describe, expectTypeOf, it } from 'vitest'

import { defineDatabaseSchema } from '@/database.helpers.js'
import type { InferDatabaseConfig } from '@/database.types.js'

import type { MaterializeSchema } from '@/drizzle/schema-builder.drizzle.js'
import type {
	CreateInput,
	InferReturning,
	PrimaryKeyInput,
	UpdateInput,
} from '@/repository/table-repository.types.js'

const databaseSchema = defineDatabaseSchema((schema) => ({
	user: schema.table({
		bio: schema.text(),
		id: schema.id('usr'),
		name: schema.text().notNull(),
	}),
}))

type Tables = MaterializeSchema<ReturnType<typeof databaseSchema>>
type User = Tables['user']
type Config = InferDatabaseConfig<ReturnType<typeof databaseSchema>>

describe('schema inference', () => {
	it('should materialize tables keyed and named by the resolver keys', () => {
		expectTypeOf<keyof Tables>().toEqualTypeOf<'user'>()
		expectTypeOf<User['_']['name']>().toEqualTypeOf<'user'>()
	})

	it('should infer the primary key input type', () => {
		expectTypeOf<PrimaryKeyInput<User>>().toEqualTypeOf<PrefixedId<'usr'>>()
	})

	it('should make the primary key optional on create input', () => {
		expectTypeOf<CreateInput<User>['id']>().toEqualTypeOf<
			PrefixedId<'usr'> | undefined
		>()
		expectTypeOf<CreateInput<User>['name']>().toEqualTypeOf<string>()
		expectTypeOf<CreateInput<User>['bio']>().toEqualTypeOf<
			string | null | undefined
		>()
	})

	it('should give every row is_test and keep it out of every write', () => {
		expectTypeOf<User['$inferSelect']['is_test']>().toEqualTypeOf<boolean>()
		expectTypeOf<CreateInput<User>>().not.toHaveProperty('is_test')
		expectTypeOf<UpdateInput<User>>().not.toHaveProperty('is_test')
	})

	it('should exclude the primary key from update input', () => {
		expectTypeOf<keyof UpdateInput<User>>().toEqualTypeOf<'bio' | 'name'>()
	})

	it('should narrow returning columns to the selected keys', () => {
		expectTypeOf<
			InferReturning<
				User,
				{
					id: true
				}
			>
		>().toEqualTypeOf<{
			id: PrefixedId<'usr'>
		}>()
		expectTypeOf<InferReturning<User, undefined>>().toEqualTypeOf<{
			bio: string | null
			id: PrefixedId<'usr'>
			is_test: boolean
			name: string
		}>()
	})

	it('should build the registry config from the schema resolver', () => {
		expectTypeOf<Config['schema']>().toEqualTypeOf<Tables>()
		expectTypeOf<Config['raw']['query']>().toHaveProperty('user')
	})
})
