import { getTableColumns, getTableName, sql } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'

describe('createSchemaBuilder', () => {
	it('should expose the pg column helpers without pgTable', () => {
		const schema = createSchemaBuilder()

		expect(typeof schema.text).toBe('function')
		expect(typeof schema.uuid).toBe('function')
		expect(typeof schema.id).toBe('function')
		expect(typeof schema.idRef).toBe('function')
		expect(typeof schema.integer).toBe('function')
		expect(typeof schema.timestamp).toBe('function')
		expect('pgTable' in schema).toBe(false)
	})

	it('should wrap columns in an opaque column map', () => {
		const schema = createSchemaBuilder()

		const result = schema.table({
			id: schema.id('usr'),
		})

		expect(Object.keys(result)).toEqual([
			'__columns',
		])
		expect(Object.keys(result.__columns)).toEqual([
			'id',
		])
	})

	it('should keep the container free of a constraints key when none are given', () => {
		const schema = createSchemaBuilder()

		// A table with no constraints is the common case, and an
		// always-present `undefined` would appear in every snapshot of the map.
		expect(
			'__constraints' in
				schema.table({
					id: schema.id('usr'),
				}),
		).toBe(false)
	})

	it('should expose the constraint builders, which live beside the columns', () => {
		const schema = createSchemaBuilder()

		expect(typeof schema.uniqueIndex).toBe('function')
		expect(typeof schema.index).toBe('function')
		expect(typeof schema.unique).toBe('function')
		expect(typeof schema.check).toBe('function')
	})
})

describe('materializeSchema', () => {
	it('should build a drizzle table per resolver key, named after the key', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			post: schema.table({
				id: schema.id('pst'),
				title: schema.text().notNull(),
			}),
			user: schema.table({
				id: schema.id('usr'),
				name: schema.text().notNull(),
			}),
		})

		expect(getTableName(tables.user)).toBe('user')
		expect(getTableName(tables.post)).toBe('post')
		expect(Object.keys(getTableColumns(tables.user))).toEqual([
			'id',
			'name',
			'is_test',
		])
		expect(Object.keys(getTableColumns(tables.post))).toEqual([
			'id',
			'title',
			'is_test',
		])
	})
})

/**
 * The third argument of `pgTable`.
 *
 * It was not passed through at all, so a generated schema could declare a
 * column and nothing else: no `unique(organization_id, slug)`, no partial
 * index, no check. Every scoped uniqueness rule the modelling law requires was
 * unexpressable, and the omission was silent — the table built fine, just
 * without the constraint.
 */
describe('table constraints', () => {
	it('carries a unique index through to the built table', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			workspace: schema.table(
				{
					organizationId: schema.uuid().notNull(),
					slug: schema.text().notNull(),
					workspaceId: schema.id('wks'),
				},
				(table) => [
					schema
						.uniqueIndex('workspace_organization_slug')
						.on(table.organizationId, table.slug),
				],
			),
		})

		const [index] = getTableConfig(tables.workspace).indexes

		expect(index?.config.name).toBe('workspace_organization_slug')
		expect(index?.config.unique).toBe(true)
		expect(
			index?.config.columns.map((column) =>
				'name' in column ? column.name : undefined,
			),
		).toEqual([
			'organizationId',
			'slug',
		])
	})

	it('carries a partial unique index, which is how one default per parent is stated', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			workspace: schema.table(
				{
					isDefault: schema.boolean().notNull(),
					organizationId: schema.uuid().notNull(),
					workspaceId: schema.id('wks'),
				},
				(table) => [
					schema
						.uniqueIndex('workspace_one_default')
						.on(table.organizationId)
						.where(sql`is_default`),
				],
			),
		})

		const [index] = getTableConfig(tables.workspace).indexes

		expect(index?.config.name).toBe('workspace_one_default')
		expect(index?.config.where).toBeDefined()
	})

	it('leaves a table with no constraints exactly as it was', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			user: schema.table({
				userId: schema.id('usr'),
			}),
		})

		expect(getTableConfig(tables.user).indexes).toEqual([])
		expect(getTableName(tables.user)).toBe('user')
	})
})

describe('table naming', () => {
	it('passes a snake case name through unchanged', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			user_social_identity: schema.table({
				user_social_identity_id: schema.id('usi'),
			}),
		})

		// Schemas are written in snake case now, so the key and the name psql
		// shows are the same string and the conversion is a no-op.
		expect(getTableName(tables.user_social_identity)).toBe(
			'user_social_identity',
		)
	})

	it('still converts a camel case name, for a consumer that has not moved', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			userSocialIdentity: schema.table({
				userSocialIdentityId: schema.id('usi'),
			}),
		})

		// The key is the accessor a repository is reached by; the name is what
		// psql shows. Drizzle's `casing` converts the columns and not this, so
		// the helper stays as a backstop for schemas still in camel case.
		expect(getTableName(tables.userSocialIdentity)).toBe('user_social_identity')
	})

	it('leaves a name that is already one word alone', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			user: schema.table({
				userId: schema.id('usr'),
			}),
		})

		expect(getTableName(tables.user)).toBe('user')
	})
})

describe('foreign keys', () => {
	it('lets a table name one declared after it', () => {
		const schema = createSchemaBuilder()

		// `membership` points at `role`, which is two keys further down. The
		// callback is evaluated when the config is read, not when the table is
		// built, so the forward reference resolves.
		const tables = materializeSchema({
			membership: schema.table(
				{
					membershipId: schema.id('mbr'),
					roleId: schema.idRef('rol').notNull(),
				},
				(table, all) => [
					schema.foreignKey({
						columns: [
							table.roleId,
						],
						foreignColumns: [
							all.role.roleId,
						],
					}),
				],
			),
			role: schema.table({
				roleId: schema.id('rol'),
			}),
		})

		const [key] = getTableConfig(tables.membership).foreignKeys

		expect(key).toBeDefined()
		expect(getTableName(key?.reference().foreignTable as never)).toBe('role')
	})

	it('leaves a table with no foreign key without one', () => {
		const schema = createSchemaBuilder()

		const tables = materializeSchema({
			role: schema.table({
				roleId: schema.id('rol'),
			}),
		})

		expect(getTableConfig(tables.role).foreignKeys).toEqual([])
	})
})
