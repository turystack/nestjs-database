import { Injectable } from '@nestjs/common'

import type { ResolvedDatabase } from '@/database.types.js'
import { getCurrentTransaction } from '@/transaction.context.js'

/**
 * The connection, and nothing about tables.
 *
 * It used to carry one repository per schema table, which made it the one
 * injection that reached every table of every domain. Tables now come one at
 * a time through `@InjectRepository('order')`, so what a class can write is
 * what its constructor names.
 *
 * What stays is what is not a table: `raw`, the engine's client on the
 * transaction in flight — for a health probe, a migration runner, or a
 * cleanup job that walks `deletionOrder()` across tables. Transactions
 * themselves need no service: `@Transactional()` reaches the engine on its own.
 */
@Injectable()
export class DatabaseService {
	constructor(
		private readonly _database: unknown,
		private readonly _tables: {
			readonly [name: string]: unknown
		} = {},
	) {}

	/**
	 * Whether the schema the module materialized declares `name`. For a
	 * library that ships a table the project spreads into its schema
	 * (`eventOutboxTables` of `@turystack/nestjs-events/outbox`) and refuses to
	 * boot without it, instead of failing on the first write.
	 */
	hasTable(name: string): boolean {
		return Object.hasOwn(this._tables, name)
	}

	/**
	 * The engine client, on the transaction in flight when there is one.
	 *
	 * Infrastructure code only — a migration runner, a health probe, a
	 * cleanup job over `deletionOrder()`. Never a use-case, orchestrator,
	 * controller or handler: they name their tables with `@InjectRepository`,
	 * and a gate refuses `DatabaseService` there. It stays typed because the
	 * code it is for needs the typed client, not because a domain may reach it.
	 */
	get raw(): ResolvedDatabase {
		return (getCurrentTransaction() ?? this._database) as ResolvedDatabase
	}
}
