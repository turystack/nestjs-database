import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
	defineDatabaseRelations,
	defineDatabaseSchema,
	defineDatabaseTables,
} from '@/database.helpers.js'
import type {
	InferDatabaseConfig,
	InferDatabaseTables,
	RepositoryFor,
} from '@/database.types.js'

import {
	type FakeRepositoryMethods,
	fakeRepository,
} from '@/testing/fake-repository.js'

const databaseSchema = defineDatabaseSchema((schema) => ({
	session: schema.table({
		revoked_at: schema.timestamp(),
		session_id: schema.id('ses'),
	}),
	user: schema.table({
		deleted_at: schema.timestamp(),
		email: schema.text().notNull(),
		user_id: schema.id('usr'),
	}),
}))

const databaseRelations = defineDatabaseRelations(databaseSchema, () => ({}))

const tables = defineDatabaseTables(databaseSchema, {
	user: {
		softDelete: 'deleted_at',
	},
})

type Registry = InferDatabaseConfig<
	ReturnType<typeof databaseSchema>,
	ReturnType<typeof databaseRelations>
>
type Tables = InferDatabaseTables<typeof tables>

type UserRepository = RepositoryFor<Registry, Tables, 'user'>
type SessionRepository = RepositoryFor<Registry, Tables, 'session'>

describe('fakeRepository', () => {
	it('turns a value into a method that resolves to it, and records the call', async () => {
		const user = {
			email: 'ada@example.com',
		}
		const userRepository = fakeRepository<'user'>({
			findFirst: user,
		}) as unknown as UserRepository

		await expect(
			userRepository.findFirst({
				where: (fields, { eq }) => eq(fields.email, 'ada@example.com'),
			}),
		).resolves.toBe(user)
		expect(vi.mocked(userRepository.findFirst)).toHaveBeenCalledOnce()
	})

	it('resolves undefined and null as given, rather than reading them as absent', async () => {
		const repository = fakeRepository<'user'>({
			count: null,
			findFirst: undefined,
		}) as unknown as UserRepository

		await expect(repository.findFirst()).resolves.toBeUndefined()
		await expect(repository.count()).resolves.toBeNull()
	})

	it('keeps a function as it is', () => {
		const toEntity = (row: unknown) => row
		const repository = fakeRepository<'user'>({
			toEntity,
		}) as unknown as UserRepository

		expect(repository.toEntity).toBe(toEntity)
	})

	it('has no method the spec left out', () => {
		const repository = fakeRepository<'user'>({
			count: 1,
		})

		expect(Object.keys(repository)).toEqual([
			'count',
		])
	})

	it('accepts only the methods the repository has', () => {
		expectTypeOf<FakeRepositoryMethods<UserRepository>>().toHaveProperty(
			'softDeleteById',
		)
		expectTypeOf<FakeRepositoryMethods<SessionRepository>>().toHaveProperty(
			'deleteById',
		)

		const known: FakeRepositoryMethods<UserRepository> = {
			findFirst: undefined,
			updateMany: [],
		}
		const misspelled: FakeRepositoryMethods<UserRepository> = {
			// @ts-expect-error — no such method on a repository
			findFrist: undefined,
		}
		const hardDeleteOnSoftDeleteTable: FakeRepositoryMethods<UserRepository> = {
			// @ts-expect-error — a soft-delete table has no deleteById
			deleteById: 1,
		}

		expect([
			known,
			misspelled,
			hardDeleteOnSoftDeleteTable,
		]).toHaveLength(3)
	})
})

describe('fakeRepository on a table that declares readers', () => {
	it('answers a call with a reader, a with and unscoped, and records it', async () => {
		const repository = fakeRepository({
			findMany: [
				{
					user_id: 'usr_1',
				},
			],
			insert: {
				user_id: 'usr_1',
			},
		}) as unknown as {
			findMany: (config: unknown) => Promise<unknown>
			insert: (data: unknown, options: unknown) => Promise<unknown>
		}
		const config = {
			reader: {
				kind: 'team',
				organization_id: 'org_1',
			},
			with: {
				sessions: true,
			},
		}

		await expect(repository.findMany(config)).resolves.toEqual([
			{
				user_id: 'usr_1',
			},
		])
		await repository.insert(
			{},
			{
				unscoped: true,
			},
		)

		expect(repository.findMany).toHaveBeenCalledWith(config)
	})
})
