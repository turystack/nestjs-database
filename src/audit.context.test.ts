import type { PrefixedId } from '@turystack/fields/id'
import { pgTable, text } from 'drizzle-orm/pg-core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'

import { id } from '@/drizzle/id.column.drizzle.js'
import { TableRepository } from '@/repository/table-repository.js'

/** A fixed `ord_` id, its body `n` zero padded — stable across calls. */
const orderId = (n: number) =>
	`ord_${String(n).padStart(24, '0')}` as PrefixedId<'ord'>

const audited = pgTable('order', {
	created_by: text('created_by'),
	id: id('ord'),
	status: text('status').notNull(),
	updated_by: text('updated_by'),
})

const plain = pgTable('legacy', {
	id: id('lgc'),
	status: text('status').notNull(),
})

function createDatabase() {
	const returning = vi.fn(async () => [
		{
			id: orderId(1),
		},
	])
	const values = vi.fn(() => ({
		returning,
	}))
	const insert = vi.fn(() => ({
		values,
	}))
	const mutationWhere = vi.fn(() => ({
		returning,
	}))
	const set = vi.fn(() => ({
		where: mutationWhere,
	}))
	const update = vi.fn(() => ({
		set,
	}))

	return {
		database: {
			insert,
			query: {
				legacy: {
					findFirst: vi.fn(),
				},
				order: {
					findFirst: vi.fn(),
				},
			},
			update,
		},
		insert,
		set,
		values,
	}
}

afterEach(() => {
	registerAuditActor(undefined)
})

describe('audit stamping', () => {
	it('stamps created_by from the acting principal', async () => {
		registerAuditActor(() => 'user-9')
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.insert({
			id: orderId(1),
			status: 'NEW',
		})

		expect(mock.values).toHaveBeenCalledWith(
			expect.objectContaining({
				created_by: 'user-9',
			}),
		)
	})

	it('stamps updated_by from the acting principal', async () => {
		registerAuditActor(() => 'user-9')
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.updateById(orderId(1), {
			status: 'CANCELLED',
		})

		expect(mock.set).toHaveBeenCalledWith(
			expect.objectContaining({
				updated_by: 'user-9',
			}),
		)
	})

	it('stamps every row of a bulk insert', async () => {
		registerAuditActor(() => 'user-9')
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.insertMany([
			{
				id: orderId(1),
				status: 'NEW',
			},
			{
				id: orderId(2),
				status: 'NEW',
			},
		])

		const [[rows]] = mock.values.mock.calls as unknown as [
			[
				{
					created_by: string
				}[],
			],
		]
		expect(rows.every((row) => row.created_by === 'user-9')).toBe(true)
	})

	it('stamps both columns on an upsert', async () => {
		registerAuditActor(() => 'user-9')
		const values = vi.fn((_row: unknown) => chain)
		const onConflictDoUpdate = vi.fn((_options: unknown) => chain)
		const chain = {
			onConflictDoUpdate,
			returning: async () => [
				{
					id: orderId(1),
				},
			],
		}
		const repository = new TableRepository(
			() => ({
				insert: () => ({
					values,
				}),
			}),
			'order',
			audited,
		)

		await repository.upsert({
			data: {
				id: orderId(1),
				status: 'NEW',
			},
			set: {
				status: 'PAID',
			},
			target: [
				'id',
			],
		})

		expect(values).toHaveBeenCalledWith(
			expect.objectContaining({
				created_by: 'user-9',
			}),
		)
		expect(onConflictDoUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				set: {
					status: 'PAID',
					updated_by: 'user-9',
				},
			}),
		)
	})

	it('lets an explicit value win — the caller is more specific', async () => {
		registerAuditActor(() => 'ambient')
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.insert({
			created_by: 'explicit',
			id: orderId(1),
			status: 'NEW',
		})

		expect(mock.values).toHaveBeenCalledWith(
			expect.objectContaining({
				created_by: 'explicit',
			}),
		)
	})

	it('leaves a table without audit columns untouched', async () => {
		registerAuditActor(() => 'user-9')
		const mock = createDatabase()
		const repository = new TableRepository(() => mock.database, 'legacy', plain)

		await repository.insert({
			status: 'NEW',
		})

		expect(mock.values).toHaveBeenCalledWith(
			expect.not.objectContaining({
				created_by: expect.anything(),
			}),
		)
	})

	it('writes nothing when there is no acting principal', async () => {
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.insert({
			id: orderId(1),
			status: 'NEW',
		})

		expect(mock.values).toHaveBeenCalledWith(
			expect.not.objectContaining({
				created_by: expect.anything(),
			}),
		)
	})

	it('writes nothing for an unauthenticated operation', async () => {
		registerAuditActor(() => undefined)
		const mock = createDatabase()
		const repository = new TableRepository(
			() => mock.database,
			'order',
			audited,
		)

		await repository.insert({
			id: orderId(1),
			status: 'NEW',
		})

		expect(mock.values).toHaveBeenCalledWith(
			expect.not.objectContaining({
				created_by: expect.anything(),
			}),
		)
	})
})
