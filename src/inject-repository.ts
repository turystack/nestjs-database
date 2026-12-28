import { Inject } from '@nestjs/common'

import type { RepositoryName } from '@/database.types.js'

/**
 * Every table some class asked for, in the order the decorators ran.
 *
 * The module cannot list its tables up front: the schema is only known once
 * the adapter connects, and with `register((config) => …)` not even the
 * resolver is known before the container runs. So the decorators say which
 * tables are wanted, and `DatabaseModule` provides a token for each.
 */
const requested = new Set<string>()

/** The table names `@InjectRepository` has been applied with so far. */
export function requestedRepositories(): string[] {
	return [
		...requested,
	]
}

/**
 * Asks for tables no decorator named: what an Integration Test reads back or
 * arranges through, beside the tables its use-case injects. Internal — the
 * testing entry calls it with the tables the test registers.
 */
export function requestRepositories(names: readonly string[]): void {
	for (const name of names) {
		requested.add(name)
	}
}

/**
 * The DI token behind `@InjectRepository(name)`.
 *
 * Exported for tests: a use-case under test gets a fake repository with
 * `{ provide: getRepositoryToken('order'), useValue: fake }`, without
 * registering the module at all.
 */
export function getRepositoryToken(name: string): string {
	return `DatabaseRepository(${name})`
}

/**
 * Injects the repository of one table.
 *
 * Works on a constructor parameter or a property. The name is checked
 * against the schema's tables; the declared type is not — write it as
 * `Repository<'order'>`, which is derived from the schema, so the two can only
 * disagree when they name different tables.
 *
 * @example
 * ```ts
 * constructor(
 *   @InjectRepository('order') private readonly order: Repository<'order'>,
 * ) {}
 * ```
 */
export function InjectRepository(
	name: RepositoryName,
): PropertyDecorator & ParameterDecorator {
	const inject = Inject(getRepositoryToken(name))

	return (
		target: object,
		key: string | symbol | undefined,
		index?: number,
	): void => {
		requested.add(name)
		inject(target, key as string | symbol, index as number)
	}
}
