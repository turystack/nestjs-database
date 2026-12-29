import type { SQL, Table } from 'drizzle-orm'

import type { DatabaseServiceRegistry } from '@/database.types.js'

import { enclosed } from './enclosed.js'
import type {
	RelatedInRegistry,
	RepositoryOperators,
	TableColumns,
} from './table-repository.types.js'

/**
 * Who reads — `@turystack/nestjs-context`'s `Reader`, declared here by its
 * shape rather than imported. That package reads this one's types (its log
 * and audit bridges), so importing it back would close a loop in the build:
 * each package's declarations would become the other's input. Structural
 * typing makes the two the same type for every caller; `table-readers.test.ts`
 * holds them equal.
 */
export type Reader =
	| {
			kind: 'operator'
	  }
	| {
			kind: 'system'
	  }
	| {
			kind: 'team'
			organization_id: string
			/**
			 * The workspace the session acts in. A table with a `workspace_id`
			 * column then shows that workspace's rows and the rows of no
			 * workspace; another workspace's rows never come back.
			 */
			workspace_id?: string
			/**
			 * For a session of the whole organization: the workspaces where the
			 * person holds a live link. A table with a `workspace_id` column then
			 * shows the rows of these workspaces and the rows of no workspace.
			 * Absent (with no `workspace_id`), no workspace bounds the reader.
			 */
			workspace_ids?: readonly string[]
	  }
	| {
			kind: 'person'
			user_id: string
	  }
	| {
			kind: 'public'
	  }

/** One of the reader kinds. */
export type ReaderKind = Reader['kind']

/** The reader of one kind: `ReaderOf<'team'>` carries `organization_id`. */
export type ReaderOf<TKind extends ReaderKind> = Extract<
	Reader,
	{
		kind: TKind
	}
>

/** The kinds a table may declare a filter for — the context's `READER_KINDS`. */
export const READER_KINDS = [
	'operator',
	'system',
	'team',
	'person',
	'public',
] as const satisfies readonly ReaderKind[]

/**
 * What one kind of reader sees of a table, as a condition on its columns.
 * `undefined` is no filter: that reader sees every row. A rule that depends
 * on another table is a `related` over its relation.
 */
export type ReaderFilter<TTable extends Table, TKind extends ReaderKind> = (
	fields: TableColumns<TTable>,
	reader: ReaderOf<TKind>,
	operators: RepositoryOperators<
		RelatedInRegistry<DatabaseServiceRegistry, TTable['_']['name']>
	>,
) => SQL | undefined

/** The readers of one table, from {@link defineReaders}. */
export type TableReaders<
	TTable extends Table = Table,
	TKinds extends ReaderKind = ReaderKind,
> = {
	readonly filters: {
		readonly [K in TKinds]: ReaderFilter<TTable, K>
	}
	readonly table: TTable
}

/**
 * The `readers` slot of a table's registration: any subset of the kinds, each
 * filter typed by the table it is registered on.
 */
export type TableReadersSlot<TTable extends Table = Table> = {
	readonly filters: {
		readonly [K in ReaderKind]?: ReaderFilter<TTable, K>
	}
	readonly table: TTable
}

/** The reader kinds a registration declares, or `undefined` without readers. */
export type RegisteredReaders<TRegistration> = TRegistration extends {
	readers: {
		filters: infer TFilters
	}
}
	? keyof TFilters & ReaderKind
	: undefined

/**
 * The `reader` a repository call takes on a table: one of the kinds the
 * table declares; on a table that declares none, no reader at all (`never`) —
 * a filter nobody declared would read as safety that is not there.
 */
export type ReaderOptions<TReaders> = [
	TReaders,
] extends [
	ReaderKind,
]
	? {
			/**
			 * Who reads. Required at runtime on this table: a call without it is
			 * refused, and so is a kind the table does not declare. The rows
			 * this reader cannot see never come back — and are never locked,
			 * updated or removed.
			 */
			reader?: ReaderOf<TReaders>
		}
	: {
			/** This table declares no readers: passing one is refused. */
			reader?: never
		}

/**
 * The `reader` of a call that may carry a `with`. On a table with readers,
 * as {@link ReaderOptions}. On a table without, any reader — it filters only
 * the relations of the `with` that reach a table with readers, never this
 * root; without a `with` it is refused at runtime.
 */
export type RelationReaderOptions<TReaders> = [
	TReaders,
] extends [
	ReaderKind,
]
	? ReaderOptions<TReaders>
	: {
			/**
			 * Filters the relations of `with` whose tables declare readers;
			 * this table declares none and is not filtered. Refused without a
			 * `with`.
			 */
			reader?: Reader
		}

/**
 * `extras` is the caller's SQL, which no reader filters: on a table that
 * declares readers (or a relation into one) it is refused unless the call
 * says `unscoped: true`.
 */
export type UnscopedOptions = {
	unscoped?: boolean
}

/**
 * Declares, once per table, which rows each kind of reader sees. Registered
 * on the table (`defineDatabaseTables(schema, { invoice: { readers } })`),
 * the repository then joins the filter of the call's `reader` to every read
 * and every write by `where`, and refuses a call without one.
 *
 * Each entry receives the table's columns, the reader (typed by its kind)
 * and the `where` operators, and returns the condition — or `undefined`, no
 * filter. A kind left out is refused at runtime and does not compile.
 *
 * Workspaces, like organizations, scope rows: on a table with a
 * `workspace_id` column, the `team` filter is joined with the reader's
 * workspaces — `workspace_id is null or workspace_id = <reader.workspace_id>`
 * for a session in a workspace, `workspace_id is null or workspace_id in
 * <reader.workspace_ids>` for a session of the whole organization bounded by
 * the workspaces the person holds a link in. A row of another workspace
 * never comes back; a row of no workspace belongs to the organization and
 * does. A reader with neither reads every workspace. A table whose
 * `workspace_id` means something else turns it off with
 * `{ confineToWorkspace: false }`.
 *
 * @example
 * ```ts
 * export const invoiceReaders = defineReaders(billing_invoice, {
 *   operator: () => undefined,
 *   system: () => undefined,
 *   team: (fields, reader, { eq }) =>
 *     eq(fields.seller_organization_id, reader.organization_id),
 *   person: (fields, reader, { eq }) => eq(fields.buyer_user_id, reader.user_id),
 * })
 * ```
 */
export function defineReaders<TTable extends Table, TKinds extends ReaderKind>(
	table: TTable,
	filters: {
		[K in TKinds]: ReaderFilter<TTable, K>
	},
	options: DefineReadersOptions = {},
): TableReaders<TTable, TKinds> {
	const entries = Object.entries(filters as Record<string, unknown>)

	if (entries.length === 0) {
		throw new Error(
			'[defineReaders] declares no reader — every read of the table would be refused; declare at least one kind',
		)
	}

	for (const [kind, filter] of entries) {
		const isKind = (READER_KINDS as readonly string[]).includes(kind)

		if (!isKind) {
			throw new Error(
				`[defineReaders] "${kind}" is not a reader kind — one of ${READER_KINDS.join(', ')}`,
			)
		}

		if (typeof filter !== 'function') {
			throw new Error(
				`[defineReaders] the "${kind}" reader is not a function — return undefined from one for no filter`,
			)
		}
	}

	const team = (filters as Record<string, unknown>).team as
		| ReaderFilter<TTable, 'team'>
		| undefined
	const confines =
		options.confineToWorkspace !== false &&
		team !== undefined &&
		hasWorkspaceColumn(table)
	const declaration: TableReaders<TTable, TKinds> = Object.freeze({
		filters: Object.freeze({
			...filters,
			...(confines && {
				team: confinedToWorkspace(team),
			}),
		}) as unknown as TableReaders<TTable, TKinds>['filters'],
		table,
	})

	markReaders(table, declaration)

	return declaration
}

/** The third argument of {@link defineReaders}. */
export type DefineReadersOptions = {
	/**
	 * Joins the reader's workspaces (`workspace_id` or `workspace_ids`) to the
	 * `team` filter of a table with a `workspace_id` column. Default `true`;
	 * `false` only where the column is not the row's workspace scope.
	 */
	confineToWorkspace?: boolean
}

/** The column the workspace scope is read from. */
export const WORKSPACE_SCOPE_COLUMN = 'workspace_id'

function hasWorkspaceColumn(table: Table): boolean {
	const column = (table as unknown as Record<string, unknown>)[
		WORKSPACE_SCOPE_COLUMN
	]

	return typeof column === 'object' && column !== null
}

/**
 * The `team` filter as declared, joined with the reader's workspaces: the
 * session's one, else the ones the person holds a link in — a row of no
 * workspace always passes. A reader with neither gets the declared filter
 * alone.
 */
function confinedToWorkspace<TTable extends Table>(
	team: ReaderFilter<TTable, 'team'>,
): ReaderFilter<TTable, 'team'> {
	return (fields, reader, operators) => {
		const own = team(fields, reader, operators)
		const workspaces =
			reader.workspace_id !== undefined
				? [
						reader.workspace_id,
					]
				: reader.workspace_ids

		if (workspaces === undefined) {
			return own
		}

		const column = (fields as unknown as Record<string, unknown>)[
			WORKSPACE_SCOPE_COLUMN
		] as never
		const confined =
			workspaces.length === 0
				? operators.isNull(column)
				: operators.or(
						operators.isNull(column),
						operators.inArray(column, [
							...workspaces,
						] as never),
					)

		return own === undefined
			? confined
			: operators.and(enclosed(own), confined as SQL)
	}
}

/** A declaration as the repository reads it, its types erased. */
export type DeclaredReaders = {
	readonly filters: Readonly<Record<string, unknown>>
	readonly table: unknown
}

/**
 * Readers travel with their table. `defineReaders` keeps its declaration, by
 * `Symbol.for` so every installed copy of this package reads the same one:
 *
 * - on the table object it was given;
 * - in a process-wide map from the table's unique name (`schema.name`) on
 *   `globalThis` — the boot materializes its own table objects from the
 *   schema, which the mark on the app's object does not reach; the name does.
 *
 * The repository of a table finds them there whether or not a
 * `DatabaseModule.register` passed them, so a table with readers declared is
 * never read unfiltered — directly or through a relation. What neither can
 * see is a declaration in a module the process never imported.
 */
export const READERS_MARK = Symbol.for('@turystack/nestjs-database/readers')
const READERS_BY_NAME = Symbol.for('@turystack/nestjs-database/readers-by-name')

function declaredByName(): Map<string, Set<DeclaredReaders>> {
	const store = globalThis as unknown as Record<
		symbol,
		Map<string, Set<DeclaredReaders>> | undefined
	>

	store[READERS_BY_NAME] ??= new Map()

	return store[READERS_BY_NAME]
}

function markReaders(table: Table, declaration: DeclaredReaders): void {
	Object.defineProperty(table, READERS_MARK, {
		configurable: true,
		enumerable: false,
		value: declaration,
	})

	const name = tableUniqueName(table)
	const byName = declaredByName()
	const declared = byName.get(name) ?? new Set<DeclaredReaders>()

	declared.add(declaration)
	byName.set(name, declared)
}

/** Drizzle's `getTableUniqueName`, without loading Drizzle here. */
export function tableUniqueName(table: Table): string {
	const named = table as unknown as Record<symbol, string | undefined>

	return `${named[Symbol.for('drizzle:Schema')] ?? 'public'}.${named[Symbol.for('drizzle:Name')]}`
}

/** Whether any table of the process has readers declared. */
export function anyDeclaredReaders(): boolean {
	return declaredByName().size > 0
}

/**
 * The readers a table is read by: the ones a register passed, else the ones
 * declared for it — on its object, else by its name.
 *
 * - A register that passes readers other than the declared ones is a
 *   conflicting declaration, refused.
 * - Two different declarations for the same name, with none on the object
 *   and none registered, cannot be told apart: refused.
 * - `undefined` only when nothing was declared for the table.
 */
export function resolveReaders(
	table: Table,
	registered: DeclaredReaders | undefined,
	tableName: string,
): DeclaredReaders | undefined {
	const onObject = (table as unknown as Record<symbol, unknown>)[
		READERS_MARK
	] as DeclaredReaders | undefined
	const byName = declaredByName().get(tableUniqueName(table))
	const declared = onObject
		? new Set([
				onObject,
			])
		: (byName ?? new Set<DeclaredReaders>())

	if (registered) {
		const isDeclared =
			declared.size === 0 ||
			declared.has(registered) ||
			byName?.has(registered) === true

		if (!isDeclared) {
			throw new Error(
				`[TableRepository] table "${tableName}" is registered with readers other than the ones defineReaders declared for it — one declaration per table; register that one, or none`,
			)
		}

		return registered
	}

	if (declared.size > 1) {
		throw new Error(
			`[TableRepository] table "${tableName}" has ${declared.size} different defineReaders declarations and none registered — register the one it is read by`,
		)
	}

	return [
		...declared,
	][0]
}

/**
 * The reader kinds a table declares — on its object, else by its name — or
 * `undefined` when it declares none. A tool that reads or writes any table
 * for the system (a test audience changing a row of its run) asks it to know
 * whether the repository needs a reader at all, and whether the table takes
 * the system one.
 */
export function readerKindsOf(table: Table): readonly ReaderKind[] | undefined {
	const declared = resolveReaders(table, undefined, tableUniqueName(table))

	return declared ? (Object.keys(declared.filters) as ReaderKind[]) : undefined
}

/**
 * Names reserved for the repository's own columns: a column, or an extra,
 * whose name starts with it is refused — the visibility a `one` relation
 * carries (`__reader_visible`) would shadow it.
 */
export const RESERVED_READER_PREFIX = '__reader'

/**
 * A reader that reached the repository around the type, checked before any
 * filter reads it: a `team` without its organization would compare with
 * `undefined` and fail inside the driver, or worse, match nothing silently.
 */
export function refuseMalformedReader(
	method: string,
	tableName: string,
	reader: unknown,
): asserts reader is Reader {
	const kind = (
		reader as {
			kind?: unknown
		} | null
	)?.kind
	const isKind =
		typeof kind === 'string' &&
		(READER_KINDS as readonly string[]).includes(kind)

	if (typeof reader !== 'object' || reader === null || !isKind) {
		throw new Error(
			`[TableRepository] ${method} on "${tableName}" got ${JSON.stringify(reader)} as reader — one of ${READER_KINDS.join(', ')} ({ kind })`,
		)
	}

	const id =
		kind === 'team'
			? 'organization_id'
			: kind === 'person'
				? 'user_id'
				: undefined

	if (!id) {
		return
	}

	const value = (reader as Record<string, unknown>)[id]

	if (typeof value !== 'string' || value === '') {
		throw new Error(
			`[TableRepository] ${method} on "${tableName}" got a "${kind}" reader without ${id}`,
		)
	}

	const workspace = (reader as Record<string, unknown>).workspace_id
	const malformedWorkspace =
		kind === 'team' &&
		workspace !== undefined &&
		(typeof workspace !== 'string' || workspace === '')

	if (malformedWorkspace) {
		throw new Error(
			`[TableRepository] ${method} on "${tableName}" got a "team" reader with an empty or non-string workspace_id — leave it out to read the whole organization`,
		)
	}

	const workspaces = (reader as Record<string, unknown>).workspace_ids
	const malformedWorkspaces =
		kind === 'team' &&
		workspaces !== undefined &&
		(!Array.isArray(workspaces) ||
			workspaces.some((id) => typeof id !== 'string' || id === ''))

	if (malformedWorkspaces) {
		throw new Error(
			`[TableRepository] ${method} on "${tableName}" got a "team" reader whose workspace_ids is not a list of ids — leave it out to read every workspace`,
		)
	}
}
