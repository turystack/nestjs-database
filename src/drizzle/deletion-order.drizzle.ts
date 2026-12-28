import type { Table } from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'

/**
 * The order to empty tables in: every table before the tables it points at.
 *
 * Read from the foreign keys, not from Drizzle's `relations()`. Deleting in
 * the wrong order fails because of a constraint the database enforces, and a
 * foreign key is that constraint; a relation without one is a join hint and
 * constrains nothing.
 *
 * Only the tables passed are ordered — a key pointing outside them is
 * ignored, so a cleanup can order the subset it touches. A table pointing at
 * itself is fine (the rows go in one statement). A cycle between tables has
 * no order, and naming the tables left — the cycle and whatever it holds up —
 * beats picking one that fails.
 *
 * @param tables materialized tables keyed by name, as `materializeSchema`
 * returns them.
 * @returns the keys of `tables`, children first.
 *
 * @example
 * ```ts
 * const tables = materializeSchema(databaseSchema(createSchemaBuilder()))
 *
 * for (const name of deletionOrder(tables)) {
 *   await database.raw.delete(tables[name])
 * }
 * ```
 */
export function deletionOrder(tables: Record<string, Table>): string[] {
	const names = new Map<Table, string>(
		Object.entries(tables).map(([name, table]) => [
			table,
			name,
		]),
	)

	// parent name -> the children that still point at it
	const referencedBy = new Map<string, Set<string>>(
		Object.keys(tables).map((name) => [
			name,
			new Set<string>(),
		]),
	)

	for (const [child, table] of Object.entries(tables)) {
		for (const foreignKey of getTableConfig(table as PgTable).foreignKeys) {
			const parent = names.get(foreignKey.reference().foreignTable)

			if (parent !== undefined && parent !== child) {
				referencedBy.get(parent)?.add(child)
			}
		}
	}

	const order: string[] = []

	while (referencedBy.size > 0) {
		// Declaration order among the ready ones, so the result is stable run
		// to run and reads like the schema.
		const ready = [
			...referencedBy.keys(),
		].filter((name) => referencedBy.get(name)?.size === 0)

		if (ready.length === 0) {
			throw new Error(
				`[deletionOrder] a foreign-key cycle leaves no order for these tables (the cycle and the tables it holds up): ${[
					...referencedBy.keys(),
				].join(', ')}`,
			)
		}

		for (const name of ready) {
			order.push(name)
			referencedBy.delete(name)
		}

		for (const children of referencedBy.values()) {
			for (const name of ready) {
				children.delete(name)
			}
		}
	}

	return order
}
