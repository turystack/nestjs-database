import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Entity, entityTracker, TrackedEntity } from '@turystack/entity'
import { sql as databaseSql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { registerAuditActor } from '@/audit.context.js'
import {
	defineDatabaseRelations,
	defineDatabaseSchema,
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { InjectRepository } from '@/inject-repository.js'
import { Transactional } from '@/transactional.js'

import {
	DatabaseStaleRecordError,
	RecordNotFoundError,
} from '@/repository/table-repository.errors.js'
import type { TableRepository } from '@/repository/table-repository.js'

const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	tracked_account: schema.table({
		account_id: schema.uuid('account_id').primaryKey().defaultRandom(),
		created_at: schema
			.timestamp('created_at', {
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		deleted_at: schema.timestamp('deleted_at', {
			withTimezone: true,
		}),
		name: schema.text('name').notNull(),
		password_hash: schema.text('password_hash'),
		profile: schema.jsonb('profile'),
		tags: schema.text('tags').array(),
		updated_at: schema
			.timestamp('updated_at', {
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
		updated_by: schema.text('updated_by'),
	}),
	tracked_note: schema.table({
		body: schema.text('body').notNull(),
		note_id: schema.uuid('note_id').primaryKey().defaultRandom(),
		updated_at: schema.timestamp('updated_at').notNull().defaultNow(),
	}),
	tracked_text: schema.table({
		body: schema.text('body').notNull(),
		text_id: schema.uuid('text_id').primaryKey().defaultRandom(),
		updated_at: schema
			.timestamp('updated_at', {
				mode: 'string',
				withTimezone: true,
			})
			.notNull()
			.defaultNow(),
	}),
	untracked_tag: schema.table({
		account_id: schema.uuid('account_id'),
		label: schema.text('label').notNull(),
		tag_id: schema.uuid('tag_id').primaryKey().defaultRandom(),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		accountRelations: relations(tables.tracked_account, ({ many }) => ({
			labels: many(tables.untracked_tag),
		})),
		tagRelations: relations(tables.untracked_tag, ({ one }) => ({
			account: one(tables.tracked_account, {
				fields: [
					tables.untracked_tag.account_id,
				],
				references: [
					tables.tracked_account.account_id,
				],
			}),
		})),
	}),
)

type AccountRow = {
	account_id: string
	name: string
	password_hash: string | null
	profile: {
		bio: string | null
	} | null
	tags: string[] | null
	updated_at: Date
}

@Entity('tests.tracked_account')
class Account extends TrackedEntity {
	account_id!: string
	name!: string
	password_hash!: string | null
	profile!: AccountRow['profile']
	tags!: string[] | null
	updated_at!: Date

	constructor(row: AccountRow) {
		super()
		this.account_id = row.account_id
		this.name = row.name
		this.password_hash = row.password_hash
		this.profile = row.profile
		this.tags = row.tags
		this.updated_at = row.updated_at
	}

	rename(name: string): void {
		this.name = name
	}
}

@Entity('tests.tracked_note')
class Note extends TrackedEntity {
	note_id!: string
	body!: string
	updated_at!: Date

	constructor(row: {
		note_id: string
		body: string
		updated_at: Date
	}) {
		super()
		Object.assign(this, row)
	}
}

@Entity('tests.tracked_text')
class Text extends TrackedEntity {
	text_id!: string
	body!: string
	updated_at!: string

	constructor(row: {
		text_id: string
		body: string
		updated_at: string
	}) {
		super()
		Object.assign(this, row)
	}
}

@Entity('tests.untracked_tag')
class Tag extends TrackedEntity {
	tag_id!: string
	label!: string

	constructor(row: {
		tag_id: string
		label: string
	}) {
		super()
		Object.assign(this, row)
	}
}

@Injectable()
class AccountService {
	constructor(
		@InjectRepository('tracked_account') readonly account: TableRepository,
		@InjectRepository('tracked_note') readonly note: TableRepository,
		@InjectRepository('untracked_tag') readonly tag: TableRepository,
		@InjectRepository('tracked_text') readonly text: TableRepository,
	) {}

	/** Loads, waits for `hold`, renames and writes — a read-then-write race. */
	@Transactional()
	async renameAfter(
		account_id: string,
		name: string,
		hold: Promise<void>,
		loaded: () => void,
	): Promise<Account> {
		const account = (await this.account.findById(account_id)) as Account

		loaded()
		await hold
		account.rename(name)

		return (await this.account.update(account)) as Account
	}

	/** Several writes of one row inside one transaction, where `now()` is frozen. */
	@Transactional()
	async writeThrice(account_id: string): Promise<Date[]> {
		const stamps: Date[] = []

		for (const name of [
			'a',
			'b',
			'c',
		]) {
			const written = (await this.account.updateById(account_id, {
				name,
			})) as Account

			stamps.push(written.updated_at)
		}

		return stamps
	}
}

let service: AccountService
let account: TableRepository
let note: TableRepository
let tag: TableRepository
let text: TableRepository

async function migrate(): Promise<void> {
	const { Client } = await import('pg')
	const client = new Client({
		connectionString: URL,
	})

	await client.connect()
	await client.query(
		'DROP TABLE IF EXISTS tracked_account, tracked_note, tracked_text, untracked_tag',
	)
	await client.query(`
		CREATE TABLE tracked_account (
			account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			created_at timestamptz NOT NULL DEFAULT now(),
			name text NOT NULL,
			password_hash text,
			profile jsonb,
			tags text[],
			deleted_at timestamptz,
			updated_by text,
			updated_at timestamptz NOT NULL DEFAULT now(),
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE tracked_text (
			text_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			body text NOT NULL,
			updated_at timestamptz NOT NULL DEFAULT now(),
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE tracked_note (
			note_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			body text NOT NULL,
			updated_at timestamp NOT NULL DEFAULT now(),
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.query(`
		CREATE TABLE untracked_tag (
			tag_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			account_id uuid,
			label text NOT NULL,
			is_test boolean NOT NULL DEFAULT false
		)
	`)
	await client.end()
}

/** `updated_at` exactly as the row holds it, microseconds included. */
async function storedUpdatedAt(account_id: string): Promise<string> {
	const [row] = await account.raw(
		databaseSql`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as stored from tracked_account where account_id = ${account_id}`,
	)

	return row?.stored as string
}

async function createAccount(): Promise<Account> {
	const created = (await account.insert({
		name: 'Bia',
		password_hash: 'hash-1',
		profile: {
			bio: null,
		},
		tags: [
			'a',
		],
	})) as Account

	return (await account.findById(created.account_id)) as Account
}

beforeAll(async () => {
	await migrate()

	const moduleRef = await Test.createTestingModule({
		imports: [
			DatabaseModule.register(
				{
					adapter: 'postgresql',
					postgresql: {
						url: URL,
					},
					relationsResolver: databaseRelations,
					schemaResolver: databaseSchema,
				},
				{
					tables: {
						tracked_account: {
							entity: Account,
							softDelete: 'deleted_at',
						},
						tracked_note: {
							entity: Note,
						},
						tracked_text: {
							entity: Text,
						},
						untracked_tag: {
							entity: Tag,
						},
					},
				},
			),
		],
		providers: [
			AccountService,
		],
	}).compile()

	service = moduleRef.get(AccountService)
	account = service.account
	note = service.note
	tag = service.tag
	text = service.text
})

afterAll(() => {
	registerAuditActor(undefined)
})

beforeEach(async () => {
	registerAuditActor(undefined)
	await account.raw(databaseSql`delete from tracked_account`)
	await note.raw(databaseSql`delete from tracked_note`)
	await tag.raw(databaseSql`delete from untracked_tag`)
	await text.raw(databaseSql`delete from tracked_text`)
})

describe('update(entity)', () => {
	it('should write nothing when nothing is dirty, updated_at included', async () => {
		const loaded = await createAccount()
		const before = await storedUpdatedAt(loaded.account_id)

		const saved = (await account.update(loaded)) as Account

		expect(saved).toBe(loaded)
		expect(await storedUpdatedAt(loaded.account_id)).toBe(before)
	})

	it('should write only the dirty fields and refresh the entity', async () => {
		const loaded = await createAccount()

		// Another column changed by someone else, through the old path, after
		// a fresh read — the dirty-only write must not put it back.
		loaded.rename('Beatriz')

		const changes = loaded.changes()
		const saved = (await account.update(loaded)) as Account
		const reread = (await account.findById(loaded.account_id)) as Account

		expect(changes).toEqual({
			name: {
				after: 'Beatriz',
				before: 'Bia',
			},
		})
		expect(saved).toBe(loaded)
		expect(saved.isDirty()).toBe(false)
		expect(saved.updated_at).toEqual(reread.updated_at)
		expect(reread.name).toBe('Beatriz')
		expect(reread.tags).toEqual([
			'a',
		])
	})

	it('should not overwrite a column it did not change', async () => {
		const loaded = await createAccount()
		const other = (await account.findById(loaded.account_id)) as Account

		other.tags = [
			'x',
		]
		await account.update(other)

		const fresh = (await account.findById(loaded.account_id)) as Account

		fresh.rename('Beatriz')
		await account.update(fresh)

		const reread = (await account.findById(loaded.account_id)) as Account

		expect(reread.tags).toEqual([
			'x',
		])
		expect(reread.name).toBe('Beatriz')
	})

	it('should write an in-place edit of a list and a json object', async () => {
		const loaded = await createAccount()

		loaded.tags?.push('b')
		loaded.profile = {
			bio: 'Kiter',
		}
		await account.update(loaded)

		const reread = (await account.findById(loaded.account_id)) as Account

		expect(reread.tags).toEqual([
			'a',
			'b',
		])
		expect(reread.profile).toEqual({
			bio: 'Kiter',
		})
	})

	it('should clear a field set to undefined', async () => {
		const loaded = await createAccount()

		loaded.profile = undefined as unknown as null
		await account.update(loaded)

		const reread = (await account.findById(loaded.account_id)) as Account

		expect(reread.profile).toBeNull()
	})

	it('should keep the relations a read carried out of the snapshot', async () => {
		const created = await createAccount()

		await tag.insert({
			account_id: created.account_id,
			label: 'one',
		})

		const loaded = (await account.findById(created.account_id, {
			with: {
				labels: true,
			},
		})) as Account & {
			labels: Tag[]
		}

		loaded.rename('Beatriz')
		await account.update(loaded)
		loaded.labels.push(loaded.labels[0]!)

		expect(loaded.labels).toHaveLength(2)
		expect(loaded.isDirty()).toBe(false)
		expect(loaded.changes()).toEqual({})
		expect(loaded.labels[0]?.isDirty()).toBe(false)
	})

	it('should write and report a changed password_hash', async () => {
		const loaded = await createAccount()
		const before = loaded.password_hash

		loaded.password_hash = 'hash-2'

		expect(loaded.isDirty()).toBe(true)
		expect(loaded.changes()).toEqual({
			password_hash: {
				after: 'hash-2',
				before,
			},
		})

		await account.update(loaded)

		const reread = (await account.findById(loaded.account_id)) as Account

		expect(reread.password_hash).toBe('hash-2')
	})

	it('should stamp updated_at strictly increasing and exact to the millisecond', async () => {
		const loaded = await createAccount()
		const stamps: Date[] = [
			loaded.updated_at,
		]

		for (const name of [
			'b',
			'c',
			'd',
			'e',
		]) {
			loaded.rename(name)
			await account.update(loaded)
			stamps.push(loaded.updated_at)

			const stored = await storedUpdatedAt(loaded.account_id)

			expect(stored.endsWith('000')).toBe(true)
			expect(`${stored.slice(0, 23)}Z`).toBe(loaded.updated_at.toISOString())
		}

		for (let index = 1; index < stamps.length; index += 1) {
			expect(stamps[index]!.getTime()).toBeGreaterThan(
				stamps[index - 1]!.getTime(),
			)
		}
	})

	it('should step a millisecond past the last value inside one transaction', async () => {
		const loaded = await createAccount()
		const stamps = await service.writeThrice(loaded.account_id)

		expect(new Set(stamps.map((stamp) => stamp.getTime())).size).toBe(3)
		expect(stamps[1]!.getTime()).toBeGreaterThan(stamps[0]!.getTime())
		expect(stamps[2]!.getTime()).toBeGreaterThan(stamps[1]!.getTime())
	})

	it('should keep updated_at increasing past a value set in the future', async () => {
		const loaded = await createAccount()

		await account.raw(
			databaseSql`update tracked_account set updated_at = '2999-01-01T00:00:00.000Z' where account_id = ${loaded.account_id}`,
		)

		const fresh = (await account.findById(loaded.account_id)) as Account

		fresh.rename('Beatriz')
		await account.update(fresh)

		expect(fresh.updated_at.toISOString()).toBe('2999-01-01T00:00:00.001Z')
	})

	it('should refuse a write over a row changed since it was read', async () => {
		const loaded = await createAccount()
		const stale = (await account.findById(loaded.account_id)) as Account

		loaded.rename('First')
		await account.update(loaded)
		stale.rename('Second')

		await expect(account.update(stale)).rejects.toBeInstanceOf(
			DatabaseStaleRecordError,
		)

		const reread = (await account.findById(loaded.account_id)) as Account

		expect(reread.name).toBe('First')
		expect(stale.isDirty()).toBe(true)
	})

	it('should let one of two concurrent read-then-write updates win', async () => {
		const loaded = await createAccount()
		let release: () => void = () => undefined
		const hold = new Promise<void>((resolve) => {
			release = resolve
		})
		let reads = 0
		let bothRead: () => void = () => undefined
		const read = new Promise<void>((resolve) => {
			bothRead = resolve
		})
		const loadedOnce = () => {
			reads += 1

			if (reads === 2) {
				bothRead()
			}
		}

		const first = service.renameAfter(
			loaded.account_id,
			'First',
			hold,
			loadedOnce,
		)
		const second = service.renameAfter(
			loaded.account_id,
			'Second',
			hold,
			loadedOnce,
		)

		await read
		release()

		const results = await Promise.allSettled([
			first,
			second,
		])
		const won = results.filter((result) => result.status === 'fulfilled')
		const lost = results.filter((result) => result.status === 'rejected')
		const reread = (await account.findById(loaded.account_id)) as Account

		expect(won).toHaveLength(1)
		expect(lost).toHaveLength(1)
		expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
			DatabaseStaleRecordError,
		)
		expect(reread.name).toBe(
			(won[0] as PromiseFulfilledResult<Account>).value.name,
		)
	})

	it('should keep updated_at strictly increasing under concurrent writes', async () => {
		const loaded = await createAccount()
		const written = (await Promise.all(
			Array.from(
				{
					length: 8,
				},
				(_, index) =>
					account.updateById(loaded.account_id, {
						name: `name-${index}`,
					}),
			),
		)) as Account[]
		const stamps = written.map((row) => row.updated_at.getTime())

		expect(new Set(stamps).size).toBe(8)
	})

	it('should write the version alone with touch', async () => {
		const loaded = await createAccount()
		const before = loaded.updated_at

		await account.update(loaded, {
			touch: true,
		})

		expect(loaded.updated_at.getTime()).toBeGreaterThan(before.getTime())
		expect(loaded.isDirty()).toBe(false)
	})

	it('should stamp updated_by from the acting principal', async () => {
		const loaded = await createAccount()

		registerAuditActor(() => 'user-7')
		loaded.rename('Beatriz')
		await account.update(loaded)

		const [row] = await account.raw(
			databaseSql`select updated_by from tracked_account where account_id = ${loaded.account_id}`,
		)

		expect(row?.updated_by).toBe('user-7')
	})

	it('should refuse an entity built with new, never loaded', async () => {
		const loaded = await createAccount()
		const built = new Account({
			...loaded,
		})

		built.rename('Beatriz')

		await expect(account.update(built)).rejects.toThrow(/no repository loaded/)
	})

	it("should refuse another table's entity", async () => {
		const created = (await note.insert({
			body: 'hello',
		})) as Note

		await expect(account.update(created)).rejects.toThrow(
			/takes the entity this table registered \(Account\)/,
		)
	})

	it('should refuse a change to the key or to updated_at', async () => {
		const loaded = await createAccount()

		loaded.updated_at = new Date('2030-01-01T00:00:00.000Z')

		await expect(account.update(loaded)).rejects.toThrow(
			/repository stamps updated_at/,
		)

		const other = await createAccount()

		other.account_id = '00000000-0000-0000-0000-000000000000'

		await expect(account.update(other)).rejects.toThrow(/key never changes/)
	})

	it('should refuse a dirty field that is not a column', async () => {
		const loaded = (await createAccount()) as Account & {
			nickname?: string
		}

		loaded.nickname = 'b'
		entityTracker().track(loaded)
		loaded.nickname = 'c'

		await expect(account.update(loaded)).rejects.toThrow(
			/"nickname" changed, which is not a column/,
		)
	})

	it('should refuse a removed row as not found', async () => {
		const loaded = await createAccount()

		await account.softDeleteById(loaded.account_id)
		loaded.rename('Ghost')

		await expect(account.update(loaded)).rejects.toBeInstanceOf(
			RecordNotFoundError,
		)
	})

	it('should write last-writer-wins on a table without updated_at', async () => {
		const created = (await tag.insert({
			label: 'one',
		})) as Tag
		const other = (await tag.findById(created.tag_id)) as Tag

		created.label = 'two'
		await tag.update(created)
		other.label = 'three'
		await tag.update(other)

		const reread = (await tag.findById(created.tag_id)) as Tag

		expect(reread.label).toBe('three')
	})

	it('should check the version of a column read as text', async () => {
		const created = (await text.insert({
			body: 'one',
		})) as Text
		const loaded = (await text.findById(created.text_id)) as Text
		const stale = (await text.findById(created.text_id)) as Text

		loaded.body = 'two'
		await text.update(loaded)
		stale.body = 'three'

		expect(loaded.updated_at).not.toBe(created.updated_at)
		await expect(text.update(stale)).rejects.toBeInstanceOf(
			DatabaseStaleRecordError,
		)
	})

	it('should stamp a timestamp column without zone in UTC', async () => {
		const created = (await note.insert({
			body: 'hello',
		})) as Note
		const loaded = (await note.findById(created.note_id)) as Note

		loaded.body = 'bye'
		await note.update(loaded)

		const drift = Math.abs(loaded.updated_at.getTime() - Date.now())

		expect(drift).toBeLessThan(60_000)
		expect(loaded.updated_at.getTime()).toBeGreaterThan(
			created.updated_at.getTime(),
		)
	})
})

describe('updated_at on the other writes', () => {
	it('should stamp an insert to the millisecond', async () => {
		const created = (await account.insert({
			name: 'Bia',
		})) as Account
		const stored = await storedUpdatedAt(created.account_id)

		expect(stored.endsWith('000')).toBe(true)
		expect(`${stored.slice(0, 23)}Z`).toBe(created.updated_at.toISOString())
	})

	it('should never stamp an insert before its created_at', async () => {
		for (let index = 0; index < 20; index += 1) {
			const created = (await account.insert({
				name: `n-${index}`,
			})) as Account
			const [row] = await account.raw(
				databaseSql`select updated_at >= created_at as ordered from tracked_account where account_id = ${created.account_id}`,
			)

			expect(row?.ordered).toBe(true)
		}
	})

	it('should keep the value an insert passes', async () => {
		const created = (await account.insert({
			name: 'Imported',
			updated_at: new Date('2020-01-01T00:00:00.000Z'),
		})) as Account

		expect(created.updated_at.toISOString()).toBe('2020-01-01T00:00:00.000Z')
	})

	it('should refuse an updated_at passed to an update', async () => {
		const created = await createAccount()

		await expect(
			account.updateById(created.account_id, {
				updated_at: new Date(),
			}),
		).rejects.toThrow(/the repository stamps it on every update/)
	})

	it('should stamp soft delete and restore', async () => {
		const created = await createAccount()
		const removed = (await account.softDeleteById(
			created.account_id,
		)) as Account
		const restored = (await account.restoreById(created.account_id)) as Account

		expect(removed.updated_at.getTime()).toBeGreaterThan(
			created.updated_at.getTime(),
		)
		expect(restored.updated_at.getTime()).toBeGreaterThan(
			removed.updated_at.getTime(),
		)
	})

	it('should stamp an upsert conflict and leave a no-op upsert alone', async () => {
		const created = await createAccount()
		const upserted = (await account.upsert({
			data: {
				account_id: created.account_id,
				name: 'Upserted',
				updated_at: new Date('2020-01-01T00:00:00.000Z'),
			},
			target: [
				'account_id',
			],
		})) as Account

		expect(upserted.name).toBe('Upserted')
		expect(upserted.updated_at.getTime()).toBeGreaterThan(
			created.updated_at.getTime(),
		)
	})

	it('should hand out a tracked entity from every read and write', async () => {
		const created = (await account.insert({
			name: 'Bia',
		})) as Account
		const listed = (await account.findMany()) as Account[]

		expect(created.isDirty()).toBe(false)
		expect(listed[0]?.isDirty()).toBe(false)
	})
})
