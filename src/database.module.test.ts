import { Injectable, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ConfigModule } from '@turystack/nestjs-config'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { DATABASE_SERVICE } from '@/database.constants.js'
import {
	defineDatabaseRelations,
	defineDatabaseSchema,
} from '@/database.helpers.js'
import { DatabaseModule } from '@/database.module.js'
import { DatabaseService } from '@/database.service.js'
import { getRepositoryToken, InjectRepository } from '@/inject-repository.js'
import { getCurrentTransaction } from '@/transaction.context.js'
import { Transactional } from '@/transactional.js'

import { TableRepository } from '@/repository/table-repository.js'

const TEST_URL = 'postgres://user:pass@localhost:5432/app'

afterEach(() => {
	vi.unstubAllEnvs()
})

const databaseSchema = defineDatabaseSchema((schema) => ({
	// Named by no class until the late-registration test defines one.
	comment: schema.table({
		id: schema.id('cmt'),
	}),
	post: schema.table({
		authorId: schema.idRef('usr').notNull(),
		id: schema.id('pst'),
		title: schema.text().notNull(),
	}),
	user: schema.table({
		id: schema.id('usr'),
		name: schema.text().notNull(),
	}),
}))

const databaseRelations = defineDatabaseRelations(
	databaseSchema,
	(tables, { relations }) => ({
		userRelations: relations(tables.user, ({ many }) => ({
			posts: many(tables.post),
		})),
	}),
)

// Domain lib pattern: the service names the tables it uses — the module never
// imports DatabaseModule, which is registered once by the app root.
@Injectable()
class DomainService {
	@InjectRepository('post')
	readonly postRepository!: TableRepository

	constructor(
		@InjectRepository('user') readonly userRepository: TableRepository,
		readonly databaseService: DatabaseService,
	) {}
}

@Module({
	exports: [
		DomainService,
	],
	providers: [
		DomainService,
	],
})
class DomainLibModule {}

function registerPostgres(
	registration?: Parameters<typeof DatabaseModule.register>[1],
) {
	return DatabaseModule.register(
		{
			adapter: 'postgresql',
			postgresql: {
				url: TEST_URL,
			},
			schemaResolver: databaseSchema,
		},
		registration,
	)
}

class UserEntity {
	constructor(
		readonly row: {
			id: string
		},
	) {}
}

describe('DatabaseModule', () => {
	it('should inject one table repository per @InjectRepository, on a parameter or a property', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
				DomainLibModule,
			],
		}).compile()

		const domainService = moduleRef.get(DomainService)

		expect(domainService.userRepository).toBeInstanceOf(TableRepository)
		expect(domainService.postRepository).toBeInstanceOf(TableRepository)
		expect(domainService.userRepository).not.toBe(domainService.postRepository)
	})

	it('should hand out the same repository to every class that names the table', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
				DomainLibModule,
			],
		}).compile()

		expect(moduleRef.get(getRepositoryToken('user'))).toBe(
			moduleRef.get(DomainService).userRepository,
		)
	})

	it('should provide a table named by a class declared after register() ran', async () => {
		// register() runs first here, before the decorator below has recorded
		// the table — the order a module evaluated ahead of the domains gives.
		const registered = registerPostgres()

		@Injectable()
		class LateService {
			constructor(
				@InjectRepository('comment')
				readonly commentRepository: TableRepository,
			) {}
		}

		const moduleRef = await Test.createTestingModule({
			imports: [
				registered,
			],
			providers: [
				LateService,
			],
		}).compile()

		expect(moduleRef.get(LateService).commentRepository).toBeInstanceOf(
			TableRepository,
		)
	})

	it('should end the pool when the application closes, so a closed app holds no connection', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
			],
		}).compile()
		const pool = (
			moduleRef.get(DatabaseService).raw as unknown as {
				$client: {
					end(): Promise<void>
					ended: boolean
				}
			}
		).$client
		const end = vi.spyOn(pool, 'end')

		expect(pool.ended).toBe(false)

		await moduleRef.close()

		expect(end).toHaveBeenCalledTimes(1)
		expect(pool.ended).toBe(true)
	})

	it('should close once however many times the application is closed', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
			],
		}).compile()

		await moduleRef.close()
		await expect(moduleRef.close()).resolves.toBeUndefined()
	})

	it('should run @Transactional on its own application, before and after another one closes', async () => {
		@Injectable()
		class Placing {
			@Transactional()
			async run(): Promise<unknown> {
				return getCurrentTransaction()
			}
		}

		const boot = async (transaction: string) => {
			const moduleRef = await Test.createTestingModule({
				imports: [
					registerPostgres(),
				],
				providers: [
					Placing,
				],
			}).compile()

			await moduleRef.init()

			const database = moduleRef.get(DatabaseService).raw as unknown as {
				transaction: (work: (transaction: unknown) => unknown) => unknown
			}

			vi.spyOn(database, 'transaction').mockImplementation(async (work) =>
				work(transaction),
			)

			return moduleRef
		}

		const first = await boot('transaction-first')
		const second = await boot('transaction-second')

		// Booted later, the second does not take the first's transactions.
		await expect(first.get(Placing).run()).resolves.toBe('transaction-first')
		await expect(second.get(Placing).run()).resolves.toBe('transaction-second')

		await second.close()

		// Neither a bound instance nor one built outside the container is left
		// on the engine that just closed.
		await expect(first.get(Placing).run()).resolves.toBe('transaction-first')
		await expect(new Placing().run()).resolves.toBe('transaction-first')

		await first.close()
	})

	it('should keep tables off DatabaseService, which carries the client only', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
			],
		}).compile()

		const service = moduleRef.get(DatabaseService) as DatabaseService &
			Record<string, unknown>

		expect(service.raw).toBeDefined()
		expect(service.user).toBeUndefined()
		expect(service.post).toBeUndefined()
	})

	it('should build the registered entity from the rows of the table', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres({
					tables: {
						user: {
							entity: UserEntity,
						},
					},
				}),
			],
		}).compile()

		const user = moduleRef.get<TableRepository>(getRepositoryToken('user'))
		const post = moduleRef.get<TableRepository>(getRepositoryToken('post'))

		expect(
			user.toEntity({
				id: 'u1',
			}),
		).toBeInstanceOf(UserEntity)
		expect(
			post.toEntity({
				id: 'p1',
			}),
		).toEqual({
			id: 'p1',
		})
	})

	it('should refuse a registration for a table the schema does not declare', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					registerPostgres({
						tables: {
							invoice: {
								entity: UserEntity,
							},
						},
					}),
				],
			}).compile(),
		).rejects.toThrow('tables registered but not in the schema: invoice')
	})

	it('should refuse a soft-delete column the table does not have', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					registerPostgres({
						tables: {
							user: {
								softDelete: 'deleted_at',
							},
						},
					}),
				],
			}).compile(),
		).rejects.toThrow('has no "deleted_at" column to soft delete with')
	})

	it('should inject DatabaseService into domain services without importing the module (global)', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
				DomainLibModule,
			],
		}).compile()

		expect(moduleRef.get(DomainService).databaseService).toBeInstanceOf(
			DatabaseService,
		)
	})

	it('should expose the same instance under the DATABASE_SERVICE token', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				registerPostgres(),
			],
		}).compile()

		expect(moduleRef.get(DATABASE_SERVICE)).toBe(moduleRef.get(DatabaseService))
	})

	it('should resolve relations through the relations resolver', async () => {
		const relationsSpy = vi.fn(databaseRelations)

		const moduleRef = await Test.createTestingModule({
			imports: [
				DatabaseModule.register({
					adapter: 'postgresql',
					postgresql: {
						url: TEST_URL,
					},
					relationsResolver: relationsSpy,
					schemaResolver: databaseSchema,
				}),
			],
		}).compile()

		moduleRef.get(DatabaseService)

		expect(relationsSpy).toHaveBeenCalledTimes(1)
		const [tables] = relationsSpy.mock.calls[0]
		expect(Object.keys(tables)).toEqual([
			'comment',
			'post',
			'user',
		])
	})

	it('should mark the dynamic module as global', () => {
		expect(registerPostgres().global).toBe(true)
	})

	it('should resolve options from a config factory', async () => {
		vi.stubEnv('DATABASE_URL', TEST_URL)

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.register({
					envFilePath: false,
					schema: {
						DATABASE_URL: z.string(),
					},
				}),
				DatabaseModule.register((config) => ({
					adapter: 'postgresql',
					postgresql: {
						url: config.get('DATABASE_URL') as string,
					},
					schemaResolver: databaseSchema,
				})),
				DomainLibModule,
			],
		}).compile()

		expect(moduleRef.get(DomainService).userRepository).toBeInstanceOf(
			TableRepository,
		)
	})

	it('should reject a config factory without ConfigModule', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					DatabaseModule.register((config) => ({
						adapter: 'postgresql',
						postgresql: {
							url: config.get('DATABASE_URL') as string,
						},
						schemaResolver: databaseSchema,
					})),
				],
			}).compile(),
		).rejects.toThrow(
			'requires ConfigModule (@turystack/nestjs-config) to be registered',
		)
	})

	// Last on purpose: a decorator records its table for the whole process, so
	// every module compiled after this one would be asked for `invoice` too.
	it('should fail at boot when @InjectRepository names a table the schema lacks', async () => {
		@Injectable()
		class TypoService {
			constructor(
				@InjectRepository('invoice')
				readonly invoiceRepository: TableRepository,
			) {}
		}

		await expect(
			Test.createTestingModule({
				imports: [
					registerPostgres(),
				],
				providers: [
					TypoService,
				],
			}).compile(),
		).rejects.toThrow("@InjectRepository('invoice') names no table")
	})
})
