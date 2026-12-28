import { type INestApplicationContext, Injectable } from '@nestjs/common'
import { ConflictError } from '@turystack/exceptions'
import { generateId } from '@turystack/fields/id'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
	defineDatabaseRelations,
	defineDatabaseSchema,
} from '@/database.helpers.js'
import { DatabaseService } from '@/database.service.js'
import { getRepositoryToken, InjectRepository } from '@/inject-repository.js'
import {
	onAfterCommit,
	outsideTransaction,
	rolledBackTransaction,
} from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import type { TableRepository } from '@/repository/table-repository.js'
import { violatesUnique } from '@/repository/unique-violation.js'
import {
	createIntegrationModule,
	integrationDatabaseUrl,
} from '@/testing/integration-module.js'

/**
 * The rental of an equipment unit, as a product writes it: two people ask for
 * the same unit at the same instant, on two connections of a real Postgres.
 */
const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5442/turystack_test'

const databaseSchema = defineDatabaseSchema((schema) => ({
	rsv_member: schema.table({
		member_id: schema.id('mbr'),
		name: schema.text('name').notNull(),
	}),
	rsv_reservation: schema.table({
		day: schema.text('day').notNull(),
		member_id: schema.idRef('mbr'),
		reservation_id: schema.id('rsv'),
		unit_id: schema.idRef('unt').notNull(),
	}),
	rsv_unit: schema.table({
		status: schema.text('status').notNull(),
		unit_id: schema.id('unt'),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		reservationRelations: relations(tables.rsv_reservation, ({ one }) => ({
			member: one(tables.rsv_member, {
				fields: [
					tables.rsv_reservation.member_id,
				],
				references: [
					tables.rsv_member.member_id,
				],
			}),
		})),
	}),
)

type AnyRepository = TableRepository
type Operators = {
	eq(column: unknown, value: unknown): never
}

/** Both have read before either writes: the race, every time. */
function meeting(size: number) {
	let arrived = 0
	let open: () => void = () => undefined
	const everyone = new Promise<void>((resolve) => {
		open = resolve
	})

	return async () => {
		arrived += 1
		if (arrived === size) {
			open()
		}
		await everyone
	}
}

@Injectable()
class ReserveUnitUseCase {
	readonly announced: string[] = []

	constructor(
		@InjectRepository('rsv_reservation')
		private readonly reservationRepository: AnyRepository,
		@InjectRepository('rsv_unit')
		private readonly unitRepository: AnyRepository,
	) {}

	/** Reads that the day is free, then writes: the unique index decides. */
	@Transactional()
	async execute(unit_id: string, hasRead: () => Promise<void>) {
		const taken = await this.reservationRepository.exists({
			where: (fields: Record<string, unknown>, { eq }: Operators) =>
				eq(fields.unit_id, unit_id),
		} as never)
		await hasRead()

		if (taken) {
			throw new ConflictError('taken')
		}

		try {
			const reservation = (await this.reservationRepository.insert({
				day: '2026-12-24',
				unit_id,
			} as never)) as {
				reservation_id: string
			}
			onAfterCommit(() => {
				this.announced.push(reservation.reservation_id)
			})
		} catch (error) {
			if (violatesUnique(error, 'rsv_reservation_unit_id_day_key')) {
				throw new ConflictError('taken')
			}

			throw error
		}
	}

	/** Locks the unit before it decides: the second waits, then reads the truth. */
	@Transactional()
	async take(unit_id: string) {
		const unit = (await this.unitRepository.findFirstOrThrow(
			{
				lock: 'update',
				where: (fields: Record<string, unknown>, { eq }: Operators) =>
					eq(fields.unit_id, unit_id),
			} as never,
			new Error('no unit'),
		)) as {
			status: string
		}

		if (unit.status !== 'available') {
			throw new ConflictError('taken')
		}

		await this.unitRepository.updateById(
			unit_id as never,
			{
				status: 'rented',
			} as never,
		)
	}
}

let app: INestApplicationContext
let useCase: ReserveUnitUseCase

const repository = (table: string) =>
	app.get<AnyRepository>(getRepositoryToken(table))
const execute = (statement: ReturnType<typeof sql.raw>) =>
	(
		app.get(DatabaseService).raw as unknown as {
			execute(query: unknown): Promise<unknown>
		}
	).execute(statement)

beforeAll(async () => {
	app = await createIntegrationModule({
		providers: [
			ReserveUnitUseCase,
		],
		relationsResolver: databaseRelations as never,
		schemaResolver: databaseSchema as never,
		tables: {
			rsv_member: {},
			rsv_reservation: {},
			rsv_unit: {},
		} as never,
		url: URL,
	})
	useCase = app.get(ReserveUnitUseCase)

	await execute(
		sql.raw(`
		drop table if exists rsv_reservation, rsv_unit, rsv_member;
		create table rsv_member (member_id text collate "C" primary key, name text not null, is_test boolean not null default false);
		create table rsv_unit (unit_id text collate "C" primary key, status text not null, is_test boolean not null default false);
		create table rsv_reservation (reservation_id text collate "C" primary key, unit_id text not null, member_id text, day text not null, is_test boolean not null default false);
		create unique index rsv_reservation_unit_id_day_key on rsv_reservation (unit_id, day);
	`),
	)
})

beforeEach(async () => {
	useCase.announced.length = 0
	await execute(sql.raw('truncate rsv_reservation, rsv_unit, rsv_member'))
})

afterAll(async () => {
	if (app) {
		await execute(
			sql.raw('drop table if exists rsv_reservation, rsv_unit, rsv_member'),
		)
		await app.close()
	}
})

function outcomes(results: PromiseSettledResult<unknown>[]) {
	return results
		.map((result) =>
			result.status === 'fulfilled'
				? 'reserved'
				: result.reason instanceof ConflictError
					? 'conflict'
					: String(result.reason),
		)
		.sort()
}

describe('two people ask for the same unit at the same instant', () => {
	it('gives it to one and answers conflict to the other: the unique index', async () => {
		const unit_id = generateId('unt')
		const hasRead = meeting(2)

		const results = await Promise.allSettled([
			useCase.execute(unit_id, hasRead),
			useCase.execute(unit_id, hasRead),
		])

		expect(outcomes(results)).toEqual([
			'conflict',
			'reserved',
		])
		await expect(repository('rsv_reservation').count()).resolves.toBe(1)
		// the loser rolled back: it announces nothing
		expect(useCase.announced).toHaveLength(1)
	})

	it('gives it to one and answers conflict to the others: the row lock', async () => {
		const unit = (await repository('rsv_unit').insert({
			status: 'available',
		} as never)) as {
			unit_id: string
		}

		const results = await Promise.allSettled(
			Array.from(
				{
					length: 5,
				},
				() => useCase.take(unit.unit_id),
			),
		)

		expect(outcomes(results)).toEqual([
			'conflict',
			'conflict',
			'conflict',
			'conflict',
			'reserved',
		])
	})
})

describe('a required relation, on Postgres', () => {
	it('reads the member, and fails the read of a reservation whose member is gone', async () => {
		const member = (await repository('rsv_member').insert({
			name: 'Ana',
		} as never)) as {
			member_id: string
		}
		const read = () =>
			repository('rsv_reservation').findMany({
				with: {
					member: {
						required: true,
					},
				},
			} as never)

		await repository('rsv_reservation').insert({
			day: '2026-12-24',
			member_id: member.member_id,
			unit_id: generateId('unt'),
		} as never)
		await expect(read()).resolves.toMatchObject([
			{
				member: {
					name: 'Ana',
				},
			},
		])

		await execute(sql.raw('truncate rsv_member'))
		await expect(read()).rejects.toMatchObject({
			code: 'relation_missing',
		})
	})
})

describe('the transaction a database test runs in', () => {
	const count = () => repository('rsv_unit').count()
	const insert = () =>
		repository('rsv_unit').insert({
			status: 'available',
		} as never)

	it('undoes what the case wrote, and lets its failure through', async () => {
		await rolledBackTransaction(async () => {
			await insert()
			await expect(count()).resolves.toBe(1)
		})
		await expect(count()).resolves.toBe(0)

		await expect(
			rolledBackTransaction(async () => {
				await insert()
				throw new Error('assertion failed')
			}),
		).rejects.toThrow('assertion failed')
		await expect(count()).resolves.toBe(0)
	})

	it('keeps what was written outside it', async () => {
		await rolledBackTransaction(async () => {
			await outsideTransaction(insert)
		})

		await expect(count()).resolves.toBe(1)
	})
})

describe('createIntegrationModule', () => {
	it('says what creates the database when the run has none', () => {
		expect(() => integrationDatabaseUrl()).toThrow('No test database')
	})
})
