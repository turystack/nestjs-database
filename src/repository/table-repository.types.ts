import type {
	CursorPagination,
	DateRange,
	List,
	PagePagination,
	PaginatedResponse,
	Presence,
	Range,
	SearchMode,
	Tags,
} from '@turystack/query-dsl'
import type {
	and,
	BuildQueryResult,
	between,
	Column,
	DBQueryConfig,
	Equal,
	eq,
	exists,
	FindTableByDBName,
	gt,
	gte,
	InferInsertModel,
	InferSelectModel,
	ilike,
	inArray,
	isNotNull,
	isNull,
	KnownKeysOnly,
	like,
	lt,
	lte,
	NonUndefinedKeysOnly,
	ne,
	not,
	notBetween,
	notExists,
	notIlike,
	notInArray,
	notLike,
	One,
	or,
	Relation,
	Simplify,
	SQL,
	sql,
	Table,
	TableRelationalConfig,
	TablesRelationalConfig,
} from 'drizzle-orm'
import type { PgSelectBase } from 'drizzle-orm/pg-core'
import type { RelationalQueryBuilder } from 'drizzle-orm/pg-core/query-builders/query'

import type {
	DatabaseServiceRegistry,
	DatabaseTableRegistry,
} from '@/database.types.js'
import type { IS_TEST_COLUMN } from '@/test-context.js'

import type {
	ReaderKind,
	ReaderOptions,
	RegisteredReaders,
	RelationReaderOptions,
	TableReadersSlot,
	UnscopedOptions,
} from './table-readers.js'

import type {
	I18N_REVISION_COLUMN,
	I18nFieldHints,
	I18nSourceLocale,
} from '@/i18n/i18n.types.js'

// ---------------------------------------------------------------------------
// Column utilities
// ---------------------------------------------------------------------------

export type TableColumns<TTable extends Table> = TTable['_']['columns']

type PrimaryKeyColumnsMap<TTable extends Table> = {
	[K in keyof TableColumns<TTable> as TableColumns<TTable>[K]['_']['isPrimaryKey'] extends true
		? K
		: never]: TableColumns<TTable>[K]['_']['data']
}

type PKColumnNames<TTable extends Table> = keyof PrimaryKeyColumnsMap<TTable> &
	keyof InferInsertModel<TTable>

// ---------------------------------------------------------------------------
// PK input (single PK only — composite PK not supported)
// ---------------------------------------------------------------------------

export type PrimaryKeyInput<TTable extends Table> =
	PrimaryKeyColumnsMap<TTable>[keyof PrimaryKeyColumnsMap<TTable>]

// ---------------------------------------------------------------------------
// Data input types
// ---------------------------------------------------------------------------

/**
 * `is_test` is in the row and out of every write: the repository stamps it on
 * insert from the test context, and refuses it from a caller at runtime too —
 * a spread of a read row reaches the call without this type seeing it.
 */
type StampedColumn = typeof IS_TEST_COLUMN | typeof I18N_REVISION_COLUMN

/**
 * The i18n fields of a table: `jsonb` columns whose TS type is the projected
 * text — what `schema.i18nText` builds. Sorted, filtered and searched as text
 * (the repository reads their generated column in the reader's locale).
 */
export type I18nColumnKeys<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]: ColumnConfig<
		TableColumns<TTable>[K]
	> extends {
		columnType: 'PgJsonb'
		data: string
	}
		? K
		: never
}[keyof TableColumns<TTable>] &
	string

/** The source-locale columns, which the repository writes from the author's locale. */
type I18nSourceKeys<TTable extends Table> = {
	[K in keyof InferInsertModel<TTable>]: NonNullable<
		InferInsertModel<TTable>[K]
	> extends I18nSourceLocale
		? K
		: never
}[keyof InferInsertModel<TTable>]

export type CreateInput<TTable extends Table> = Omit<
	InferInsertModel<TTable>,
	PKColumnNames<TTable> | StampedColumn | I18nSourceKeys<TTable>
> &
	Partial<Pick<InferInsertModel<TTable>, PKColumnNames<TTable>>>

/**
 * Every column optional, and `undefined` accepted even under
 * `exactOptionalPropertyTypes`: a key whose value is `undefined` is skipped,
 * so an optional input passes straight through (`{ name: input.name }`).
 */
export type UpdateInput<TTable extends Table> = {
	[TColumn in keyof Omit<
		InferInsertModel<TTable>,
		PKColumnNames<TTable> | StampedColumn | I18nSourceKeys<TTable>
	>]?: InferInsertModel<TTable>[TColumn] | undefined
}

/**
 * What an update may set. On a soft-delete table the soft-delete column is
 * not part of it: setting it by hand is a soft delete that skips
 * `softDeleteById`, and clearing it is a restore that skips `restoreById`.
 */
export type UpdateData<TTable extends Table, TSoftDelete> = Omit<
	UpdateInput<TTable>,
	TSoftDelete extends string ? TSoftDelete : never
>

// ---------------------------------------------------------------------------
// Returning utilities
// ---------------------------------------------------------------------------

export type ReturningColumns<TTable extends Table> = {
	[K in keyof InferSelectModel<TTable>]?: boolean
}

type TrueKeys<T extends Record<string, boolean | undefined>> = {
	[K in keyof T]: T[K] extends true ? K : never
}[keyof T]

export type InferReturning<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined,
> =
	TReturning extends Record<string, boolean | undefined>
		? Pick<
				InferSelectModel<TTable>,
				TrueKeys<TReturning> & keyof InferSelectModel<TTable>
			>
		: InferSelectModel<TTable>

// ---------------------------------------------------------------------------
// Table registration — entity and soft delete
// ---------------------------------------------------------------------------

/**
 * How one table is registered.
 *
 * `entity` is built with `new Entity(row)` on every read and write that
 * returns a whole row: the constructor is the one place the row becomes the
 * domain's shape (`REP-5`), so it has to accept the plain row — a read without
 * `with` hands it exactly that.
 *
 * `softDelete` names the column that marks a row as removed. Its presence
 * changes the repository's type, not just its behaviour: the physical delete
 * methods disappear, so removing a row for good is spelled `purge*` or does
 * not compile.
 *
 * `readers` is the table's `defineReaders`: every read and every write by
 * `where` then takes a `reader` of a declared kind, and is filtered by it.
 */
export type TableRegistration<TTable extends Table = Table> = {
	entity?: new (row: InferSelectModel<TTable>) => object
	/** Translator hints per i18n field: what the text is, its format. */
	i18n?: {
		[K in I18nColumnKeys<TTable>]?: I18nFieldHints
	}
	/** Which rows each kind of reader sees — see `defineReaders`. */
	readers?: TableReadersSlot<TTable>
	softDelete?: keyof TableColumns<TTable> & string
}

/** The entity a registration builds, or `undefined` when the table has none. */
export type RegisteredEntity<TRegistration> = TRegistration extends {
	entity: new (...args: never[]) => infer TEntity
}
	? TEntity
	: undefined

/** The soft-delete column a registration names, or `undefined`. */
export type RegisteredSoftDelete<TRegistration> = TRegistration extends {
	softDelete: infer TColumn extends string
}
	? TColumn
	: undefined

/** A whole row comes back as the entity when there is one. */
type Hydrated<TEntity, TRow> = [
	TEntity,
] extends [
	undefined,
]
	? TRow
	: TEntity

/**
 * A relation named like a member of the entity: refused at runtime, so the
 * read does not type-check either.
 */
type RelationCollision<TName> = {
	readonly __relationCollidesWithEntityMember: TName
}

/**
 * A read's row as the entity, carrying the relations the read asked for, at
 * every depth — the entity's own constructor keeps only its columns.
 */
type HydratedRead<TEntity, TRow, TRelations> = [
	TEntity,
] extends [
	undefined,
]
	? TRow
	: [
				keyof TRelations,
			] extends [
				never,
			]
		? TEntity
		: [
					keyof TRelations & keyof TEntity,
				] extends [
					never,
				]
			? TEntity & TRelations
			: RelationCollision<keyof TRelations & keyof TEntity>

/** The relation shapes a read config's `with` asks for; none without one. */
type RequestedRelations<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TConfig,
	TTables,
> = TConfig extends {
	with: infer TWith extends Record<string, unknown>
}
	? RelationShapes<TSchema, TFields, TWith, TTables>
	: {}

// ---------------------------------------------------------------------------
// Where
// ---------------------------------------------------------------------------

export interface WhereOperators {
	eq: typeof eq
	ne: typeof ne
	gt: typeof gt
	gte: typeof gte
	lt: typeof lt
	lte: typeof lte
	and: typeof and
	or: typeof or
	not: typeof not
	inArray: typeof inArray
	notInArray: typeof notInArray
	isNull: typeof isNull
	isNotNull: typeof isNotNull
	exists: typeof exists
	notExists: typeof notExists
	between: typeof between
	notBetween: typeof notBetween
	like: typeof like
	notLike: typeof notLike
	ilike: typeof ilike
	notIlike: typeof notIlike
	sql: typeof sql
}

type TimestampColumn = Column & {
	readonly columnType: 'PgTimestamp' | 'PgTimestampString'
}

type NumericColumn = Column &
	(
		| {
				readonly dataType: 'number' | 'bigint'
		  }
		| {
				readonly columnType: 'PgNumeric'
		  }
	)

/** What `addMinutes` answers: a date to compare, or to add minutes to again. */
export type MomentExpression = SQL<Date> & {
	mapToDriverValue: (value: unknown) => unknown
}

/**
 * A timestamp column moved by a number of minutes, or by another column of
 * the row — null minutes count as 0, a null date stays null. Compares like
 * the column: `lt(addMinutes(fields.due_at, fields.tolerance_minutes), now)`.
 */
export type AddMinutes = (
	moment: TimestampColumn | MomentExpression,
	minutes: number | NumericColumn,
) => MomentExpression

/**
 * The operators of a repository's `where`: Drizzle's, and this package's.
 * `TRelated` is the relations of the table the condition is about.
 */
export interface RepositoryOperators<TRelated = RelatedTables>
	extends WhereOperators {
	addMinutes: AddMinutes
	/** The condition no row meets; negated, the one every row meets. */
	never: () => SQL
	/**
	 * The relations of the table, by name. Each decides whether the row comes
	 * in by the rows on its other side: `some` (one matches) or `none`. The
	 * `readers` of the related table do not apply: nothing of it is returned.
	 */
	related: TRelated
}

/** The relations `related` offers when nothing types them. */
export type RelatedTables = {}

/** The softDelete option of `related`, on a table that has it. */
type RelatedOptions<TTables, TName> = unknown extends TTables
	? {
			withDeleted?: boolean
		}
	: RegisteredSoftDelete<RegistrationIn<TTables, TName>> extends string
		? {
				/** Counts the removed rows of this table too — not of the ones inside. */
				withDeleted?: boolean
			}
		: {
				/** This table does not soft delete: there is nothing to include. */
				withDeleted?: never
			}

/** One relation, as a condition on the rows of its other side. */
export type RelatedTable<
	TSchema extends TablesRelationalConfig,
	TTarget extends TableRelationalConfig,
	TTables,
> = {
	/** No related row matches; with no callback, there is no related row. */
	none: (
		callback?: RelatedCallback<TSchema, TTarget, TTables>,
		options?: RelatedOptions<TTables, TTarget['tsName']>,
	) => SQL
	/** A related row matches; with no callback, there is a related row. */
	some: (
		callback?: RelatedCallback<TSchema, TTarget, TTables>,
		options?: RelatedOptions<TTables, TTarget['tsName']>,
	) => SQL
}

type RelatedCallback<
	TSchema extends TablesRelationalConfig,
	TTarget extends TableRelationalConfig,
	TTables,
> = (
	fields: TTarget['columns'],
	operators: RepositoryOperators<RelatedOf<TSchema, TTarget, TTables>>,
) => SQL | undefined

/**
 * The `related` of one table: every relation it declares, by name. `TTables`
 * is the registrations — which tables soft delete — or `unknown` when they
 * cannot be read.
 */
export type RelatedOf<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TTables,
> = {
	readonly [K in keyof TFields['relations']]: RelatedTable<
		TSchema,
		RelationTarget<TSchema, TFields['relations'][K]>,
		TTables
	>
}

/**
 * The `related` of a table named in a registry, for what is written away from
 * its repository: a `defineReaders` filter. The registrations are left out —
 * they carry the readers, whose types would then refer to themselves.
 */
export type RelatedInRegistry<
	TRegistry,
	TName extends string,
	TTables = unknown,
> = TRegistry extends {
	raw: {
		query: infer TQuery
	}
}
	? TName extends keyof TQuery
		? TQuery[TName] extends RelationalQueryBuilder<infer TSchema, infer TFields>
			? RelatedOf<TSchema, TFields, TTables>
			: RelatedTables
		: RelatedTables
	: RelatedTables

/**
 * The operators of a table by its name in the application's own registries.
 *
 * An interface so it stays a name: a relations constant with a `where` is
 * exported, and the declaration of its callback writes `RepositoryOperatorsOf<
 * 'order'>` where the operators of {@link RelatedOf} would write out every
 * table of the schema, which TypeScript refuses (TS2883).
 */
export interface RepositoryOperatorsOf<TName extends string>
	extends RepositoryOperators<
		RelatedInRegistry<DatabaseServiceRegistry, TName, DatabaseTableRegistry>
	> {}

declare const TABLES_BY_NAME: unique symbol

/** In the place of the registrations: the operators are read by table name. */
export type TablesByName = {
	readonly [TABLES_BY_NAME]: true
}

export type WhereCallback<TTable extends Table, TOperators = WhereOperators> = (
	fields: TableColumns<TTable>,
	operators: TOperators,
) => SQL | undefined

/** A `where`; without `TRelated`, with Drizzle's operators alone. */
export type WhereInput<TTable extends Table, TRelated = undefined> =
	| WhereCallback<
			TTable,
			TRelated extends undefined
				? WhereOperators
				: RepositoryOperators<TRelated>
	  >
	| SQL

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The opt-out from the soft-delete filter. Only a soft-delete table has it:
 * on any other table there is nothing to opt out of.
 */
export type ReadOptions<TSoftDelete> = TSoftDelete extends string
	? {
			/** Includes rows whose soft-delete column is set. */
			withDeleted?: boolean
		}
	: {}

/**
 * A row lock on what a read matches. `'update'` locks every live row the
 * `where` matches (`SELECT … FOR UPDATE`, in primary-key order) until the
 * transaction ends — inside a transaction only; outside one it is refused.
 */
export type LockOptions = {
	lock?: 'update'
}

type RelationTarget<
	TSchema extends TablesRelationalConfig,
	TRelation extends Relation,
> = FindTableByDBName<TSchema, TRelation['referencedTableName']>

/** Drizzle's config of one relation, plus this package's `required`. */
type RelationConfig<
	TSchema extends TablesRelationalConfig,
	TRelation extends Relation,
	TTables,
> = Omit<
	DBQueryConfig<
		TRelation extends One ? 'one' : 'many',
		false,
		TSchema,
		RelationTarget<TSchema, TRelation>
	>,
	'where' | 'with'
> & {
	with?: WithConfig<TSchema, RelationTarget<TSchema, TRelation>, TTables>
} & (TRelation extends One
		? {
				/**
				 * The row always has this relation: it reads as never null, and a
				 * read that finds none fails with `DatabaseRelationMissingError` —
				 * the related row is gone, or the reader cannot see it.
				 */
				required?: boolean
			}
		: RelationalWhere<TSchema, RelationTarget<TSchema, TRelation>, TTables>)

/** Drizzle's `where` of a relational read, with this package's operators. */
type RelationalWhere<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TTables,
> = {
	where?:
		| SQL
		| undefined
		| ((
				fields: Simplify<
					[
						TFields['columns'],
					] extends [
						never,
					]
						? {}
						: TFields['columns']
				>,
				operators: TTables extends TablesByName
					? RepositoryOperatorsOf<TFields['tsName']>
					: RepositoryOperators<RelatedOf<TSchema, TFields, TTables>>,
		  ) => SQL | undefined)
}

/** A read's config, its `where` and `with` this package's. */
type QueryConfig<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TTables,
> = Omit<DBQueryConfig<'many', true, TSchema, TFields>, 'where' | 'with'> &
	RelationalWhere<TSchema, TFields, TTables> & {
		with?: WithConfig<TSchema, TFields, TTables>
	}

export type FindManyConfig<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TSoftDelete,
	TReaders = undefined,
	TTables = {},
> = QueryConfig<TSchema, TFields, TTables> &
	ReadOptions<TSoftDelete> &
	LockOptions &
	RelationReaderOptions<TReaders> &
	UnscopedOptions

export type FindFirstConfig<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TSoftDelete,
	TReaders = undefined,
	TTables = {},
> = Omit<QueryConfig<TSchema, TFields, TTables>, 'limit'> &
	ReadOptions<TSoftDelete> &
	LockOptions &
	RelationReaderOptions<TReaders> &
	UnscopedOptions

/** The `with` block a write may refetch with, typed by the table's relations. */
export type WithConfig<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TTables = {},
> = {
	[K in keyof TFields['relations']]?:
		| true
		| RelationConfig<TSchema, TFields['relations'][K], TTables>
		| undefined
}

/** What a by-key read accepts: the shape of the row, never a predicate. */
export type FindByIdConfig<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TSoftDelete,
	TReaders = undefined,
	TTables = {},
> = Pick<
	QueryConfig<TSchema, TFields, TTables>,
	'columns' | 'extras' | 'with'
> &
	ReadOptions<TSoftDelete> &
	LockOptions &
	RelationReaderOptions<TReaders> &
	UnscopedOptions

type RegistrationIn<TTables, TName> = TName extends keyof TTables
	? TTables[TName]
	: undefined

/**
 * One row of a read, relations included, before the entity decides.
 *
 * Drizzle's own `BuildQueryResult` for the columns and extras; the relations
 * are rebuilt here because each one may hydrate into its table's entity. A
 * `one` relation is `null` only on a nullable key or when the reader cannot
 * see the row: one pointing at a soft-deleted row still reads it whole.
 */
type RowShape<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TConfig,
	TTables,
> = Simplify<
	BuildQueryResult<
		TSchema,
		TFields,
		Omit<TConfig, 'with'> & Record<string, unknown>
	> &
		(TConfig extends {
			with: infer TWith extends Record<string, unknown>
		}
			? RelationShapes<TSchema, TFields, TWith, TTables>
			: {})
>

type RelationShapes<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TWith extends Record<string, unknown>,
	TTables,
> = {
	[K in NonUndefinedKeysOnly<TWith> &
		keyof TFields['relations']]: TFields['relations'][K] extends infer TRelation extends
		Relation
		? FindTableByDBName<
				TSchema,
				TRelation['referencedTableName']
			> extends infer TTarget extends TableRelationalConfig
			? ReadNode<
					TSchema,
					TTarget,
					TWith[K] extends true ? {} : TWith[K],
					TTables
				> extends infer TNode
				? TRelation extends One
					? TWith[K] extends {
							required: true
						}
						? TNode
						:
								| TNode
								| (Equal<TRelation['isNullable'], false> extends true
										? null
										: never)
								// A table with readers: a row the reader cannot see
								// comes back null, even on a NOT NULL key.
								| (RegisteredReaders<
										RegistrationIn<TTables, TTarget['tsName']>
								  > extends ReaderKind
										? null
										: never)
					: TNode[]
				: never
			: never
		: never
}

type ReadNode<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TConfig,
	TTables,
> = ReadResult<
	TSchema,
	TFields,
	TConfig,
	RegisteredEntity<RegistrationIn<TTables, TFields['tsName']>>,
	TTables
>

/**
 * The result of a read.
 *
 * `columns` asks for part of a row, and part of a row is not an entity — the
 * constructor would be handed fields it expects and does not get. So a column
 * selection keeps the partial row, exactly as `returning` does on a write;
 * everything else becomes the entity when the table registered one. Related
 * rows follow the same rule against their own table's registration.
 *
 * A `columns` the compiler only knows as optional may or may not be there at
 * runtime, so it reads as either.
 */
export type ReadResult<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TConfig,
	TEntity,
	TTables = {},
> = TConfig extends {
	columns: object
}
	? RowShape<TSchema, TFields, TConfig, TTables>
	: 'columns' extends keyof TConfig
		? TConfig extends {
				columns?: infer TColumns
			}
			?
					| RowShape<
							TSchema,
							TFields,
							Omit<TConfig, 'columns'> & {
								columns: Exclude<TColumns, undefined>
							},
							TTables
					  >
					| HydratedRead<
							TEntity,
							RowShape<TSchema, TFields, Omit<TConfig, 'columns'>, TTables>,
							RequestedRelations<TSchema, TFields, TConfig, TTables>
					  >
			: never
		: HydratedRead<
				TEntity,
				RowShape<TSchema, TFields, TConfig, TTables>,
				RequestedRelations<TSchema, TFields, TConfig, TTables>
			>

/** What a write returns: the entity, or the columns `returning` asked for. */
export type WriteResult<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined,
	TEntity,
> =
	TReturning extends Record<string, boolean | undefined>
		? InferReturning<TTable, TReturning>
		: Hydrated<TEntity, InferSelectModel<TTable>>

/**
 * A domain error, or the factory that builds one.
 *
 * The factory form costs nothing on the path where the row exists: an `Error`
 * captures its stack when it is constructed, and most lookups succeed.
 */
export type NotFoundError = Error | (() => Error)

// ---------------------------------------------------------------------------
// Option types
// ---------------------------------------------------------------------------

export type InsertOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TWith = Record<string, unknown>,
	TReaders = undefined,
> = {
	returning?: TReturning
	with?: TWith
	/**
	 * On a table with readers an insert takes its `reader`; `true` writes
	 * without one — a seed, a data migration — and checks nothing.
	 */
	unscoped?: boolean
} & RelationReaderOptions<TReaders>

export type InsertManyOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TReaders = undefined,
> = ReaderOptions<TReaders> & {
	/**
	 * Rows per statement. Defaults to as many as fit under PostgreSQL's 65 535
	 * bind parameters for this table's column count.
	 *
	 * Each chunk is its own statement: run it inside `@Transactional()` when
	 * the batch has to land whole or not at all.
	 */
	chunkSize?: number
	returning?: TReturning
	/**
	 * On a table with readers an insert takes its `reader`; `true` writes
	 * without one — a seed, a data migration — and checks nothing.
	 */
	unscoped?: boolean
}

export type UpdateManyOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TSoftDelete = undefined,
	TReaders = undefined,
	TRelated = undefined,
> = {
	where: WhereInput<TTable, TRelated>
	data: UpdateData<TTable, TSoftDelete>
	returning?: TReturning
} & ReaderOptions<TReaders>

export type UpdateByIdOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TWith = Record<string, unknown>,
	TReaders = undefined,
> = {
	returning?: TReturning
	with?: TWith
} & RelationReaderOptions<TReaders>

export type DeleteManyOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TReaders = undefined,
	TRelated = undefined,
> = {
	where: WhereInput<TTable, TRelated>
	returning?: TReturning
} & ReaderOptions<TReaders>

/**
 * `query` and `raw` apply no reader: on a table that declares readers they
 * are refused unless `unscoped: true` says the call means to read every row.
 */
export type OpenBuilderOptions = {
	unscoped?: boolean
}

/** A soft delete or a purge by predicate. */
export type WhereWriteOptions<
	TTable extends Table,
	TReaders = undefined,
	TRelated = undefined,
> = {
	where: WhereInput<TTable, TRelated>
} & ReaderOptions<TReaders>

export type CountOptions<
	TTable extends Table,
	TSoftDelete,
	TReaders = undefined,
	TRelated = undefined,
> = {
	where?: WhereInput<TTable, TRelated>
} & ReadOptions<TSoftDelete> &
	ReaderOptions<TReaders>

export type ExistsOptions<
	TTable extends Table,
	TSoftDelete,
	TReaders = undefined,
	TRelated = undefined,
> = {
	where: WhereInput<TTable, TRelated>
} & ReadOptions<TSoftDelete> &
	ReaderOptions<TReaders>

export type UpsertOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TWith = Record<string, unknown>,
	TSoftDelete = undefined,
	TReaders = undefined,
	TRelated = undefined,
> = RelationReaderOptions<TReaders> & {
	/**
	 * The row to insert. On a soft-delete table it has no soft-delete column:
	 * through the default `set`, it would soft delete or restore the row that
	 * was already there.
	 */
	data: Omit<
		CreateInput<TTable>,
		TSoftDelete extends string ? TSoftDelete : never
	>
	/** The columns whose conflict turns the insert into an update. */
	target: [
		keyof InferInsertModel<TTable>,
		...(keyof InferInsertModel<TTable>)[],
	]
	/** The predicate of a partial unique index the target names. */
	targetWhere?: WhereInput<TTable>
	/**
	 * What the update sets. Defaults to `data` without the primary key and the
	 * target columns — the insert, applied to the row that was already there.
	 */
	set?: UpdateData<TTable, TSoftDelete>
	/**
	 * Narrows which conflicting rows are updated (`DO UPDATE … WHERE`).
	 *
	 * **Required in practice on a tenant-scoped table.** The repository does
	 * not know which column scopes a row, and the default `set` carries every
	 * column of `data` but the key and the target: a target that is not
	 * unique per tenant would land on another tenant's row and move it into
	 * this one. Pass the scope —
	 * `where: (fields, { eq }) => eq(fields.organization_id, organizationId)` —
	 * and a conflict outside it updates nothing and fails the call.
	 */
	where?: WhereInput<TTable, TRelated>
	returning?: TReturning
	with?: TWith
}

export type UpsertManyOptions<
	TTable extends Table,
	TReturning extends ReturningColumns<TTable> | undefined = undefined,
	TSoftDelete = undefined,
	TReaders = undefined,
	TRelated = undefined,
> = ReaderOptions<TReaders> & {
	/**
	 * The rows to insert, in one statement. Two rows sharing a target value
	 * are refused before any query — one `ON CONFLICT DO UPDATE` cannot touch
	 * a row twice, so deduplicating is the caller's job. A row that leaves a
	 * target column out is refused too (its default may repeat), unless that
	 * column is the primary key. Without `set`, every
	 * row carries the same columns: the default set reads each row's own
	 * values (`excluded.*`), and a column one row leaves out would reset the
	 * existing row to its default.
	 */
	data: Omit<
		CreateInput<TTable>,
		TSoftDelete extends string ? TSoftDelete : never
	>[]
	/** The columns whose conflict turns the insert into an update. */
	target: [
		keyof InferInsertModel<TTable>,
		...(keyof InferInsertModel<TTable>)[],
	]
	/** The predicate of a partial unique index the target names. */
	targetWhere?: WhereInput<TTable>
	/**
	 * What the update sets, the same for every conflicting row. Defaults to
	 * each row's own values without the primary key and the target columns.
	 */
	set?: UpdateData<TTable, TSoftDelete>
	/**
	 * Narrows which conflicting rows are updated (`DO UPDATE … WHERE`).
	 *
	 * **Required in practice on a tenant-scoped table.** The repository does
	 * not know which column scopes a row, and the default `set` carries every
	 * column of `data` but the key and the target: a target that is not
	 * unique per tenant would land on another tenant's row and move it into
	 * this one. Pass the scope —
	 * `where: (fields, { eq }) => eq(fields.organization_id, organizationId)` —
	 * and a conflict outside it updates nothing and fails the call.
	 */
	where?: WhereInput<TTable, TRelated>
	returning?: TReturning
}

// ---------------------------------------------------------------------------
// findPage
// ---------------------------------------------------------------------------

type ColumnConfig<TColumn> =
	TColumn extends Column<infer TConfig> ? TConfig : never

/**
 * The query-dsl value a column accepts as a filter, by the column's type.
 *
 * - array of strings → `Tags` (`&&`, `@>`, `NOT &&`)
 * - timestamp → `DateRange`, resolved against `now` and `timeZone`
 * - number → `Range` (and `MoneyRange`, which is the same type in cents)
 * - boolean → `boolean`
 * - string, uuid, enum → `List` / `Ids` of the column's own values
 * - any column → `empty` / `present`
 *
 * A `date` column (no time) takes no `DateRange`: the range resolves to
 * instants in a zone, and comparing a zone-free day with an instant moves the
 * boundary by however far the zone is from the database's.
 */
export type ColumnFilter<TColumn> =
	| Presence
	| (ColumnConfig<TColumn> extends {
			dataType: 'array'
			data: (infer TElement)[]
	  }
			? TElement extends string
				? Exclude<Tags<TElement>, Presence>
				: never
			: ColumnConfig<TColumn> extends {
						columnType: 'PgTimestamp' | 'PgTimestampString'
					}
				? DateRange
				: ColumnConfig<TColumn> extends {
							columnType: 'PgDate' | 'PgDateString'
						}
					? never
					: ColumnConfig<TColumn> extends
								| {
										dataType: 'number' | 'bigint'
								  }
								| {
										columnType: 'PgNumeric'
								  }
						? Range
						: ColumnConfig<TColumn> extends {
									dataType: 'boolean'
								}
							? boolean
							: ColumnConfig<TColumn> extends {
										data: infer TData extends string
										dataType: 'string'
									}
								? Exclude<List<TData>, Presence>
								: ColumnConfig<TColumn> extends {
											columnType: 'PgJsonb'
											data: string
										}
									? Exclude<List<string>, Presence>
									: never)

/** Filters keyed by column, each typed by its column. */
export type PageFilter<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]?:
		| ColumnFilter<TableColumns<TTable>[K]>
		| undefined
}

/** Columns a search may read: text-like ones, matched ignoring case and accents. */
export type SearchColumn<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]: ColumnConfig<
		TableColumns<TTable>[K]
	> extends
		| {
				dataType: 'string'
		  }
		| {
				columnType: 'PgJsonb'
				data: string
		  }
		? K
		: never
}[keyof TableColumns<TTable>] &
	string

/**
 * `Search` from query-dsl, its API fields mapped to columns. `matchingValues`
 * holds what the caller already resolved the term to, per column: a row with
 * one of those values matches too. A stored key whose words only the client
 * knows — an enum or a shipped record said in the reader's language — is
 * found by what the reader typed, not by the text the row stores.
 */
export type PageSearch<TTable extends Table> = {
	fields: readonly SearchColumn<TTable>[]
	mode: SearchMode
	term: string
	matchingValues?: Partial<Record<SearchColumn<TTable>, readonly string[]>>
}

/** Columns a page may sort by: anything with an order — not JSON, not arrays. */
export type SortColumn<TTable extends Table> = OrderedKeys<TableColumns<TTable>>

type OrderedKeys<TColumns> = {
	[K in keyof TColumns]: ColumnConfig<TColumns[K]> extends {
		columnType: 'PgJsonb'
		data: string
	}
		? K
		: ColumnConfig<TColumns[K]> extends {
					dataType: 'json' | 'array'
				}
			? never
			: K
}[keyof TColumns] &
	string

declare const RELATED_COLUMN: unique symbol

/** A column of a to-one relation, as a `relatedSort` callback returns it. */
export type RelatedSortColumn = {
	readonly [RELATED_COLUMN]: true
}

/**
 * What a `relatedSort` callback picks from: the to-one relations of the table,
 * each with its columns that have an order. A to-many relation is not there —
 * a row has no single value in it.
 */
export type RelatedSortColumns<
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
> = {
	readonly [K in keyof TFields['relations'] as TFields['relations'][K] extends One
		? K
		: never]: {
		readonly [C in OrderedKeys<
			RelationTarget<TSchema, TFields['relations'][K]>['columns']
		>]: RelatedSortColumn
	}
}

/**
 * The scope of a page: a predicate, or column equalities.
 *
 * It comes from the caller's context — the organization, the owner — and
 * never from the query, which is why it is not a `filter`.
 */
export type PageWhere<TTable extends Table, TRelated = undefined> =
	| WhereInput<TTable, TRelated>
	| Partial<InferSelectModel<TTable>>

export type FindPageOptions<
	TTable extends Table,
	TSoftDelete,
	TWith,
	TReaders = undefined,
	TRelated = undefined,
	TSortable = {},
	TSortName extends string = never,
> = {
	where?: PageWhere<TTable, TRelated>
	with?: TWith
	filter?: PageFilter<TTable>
	/** `Search` from query-dsl, its API fields mapped to columns. */
	search?: PageSearch<TTable>
	/**
	 * By columns of the table, or by the names `relatedSort` declares. The
	 * primary key is appended as the final tie-breaker when absent.
	 */
	sort?: readonly {
		direction: 'asc' | 'desc'
		field: SortColumn<TTable> | NoInfer<TSortName>
	}[]
	/**
	 * Names `sort` may use for a column of a to-one relation:
	 * `{ organization_name: ({ organization }) => organization.name }`. A name
	 * that is a column of the table too means the related one. A row whose
	 * related row is missing, removed, or not the reader's to see sorts as NULL.
	 */
	relatedSort?: {
		readonly [K in TSortName]: (related: TSortable) => RelatedSortColumn
	}
	pagination: CursorPagination | PagePagination
	/** Zone `DateRange` filters resolve in. Defaults to `'UTC'`. */
	timeZone?: string
	/** The `now` relative dates resolve from. Defaults to the current time. */
	now?: Date
} & ReadOptions<TSoftDelete> &
	RelationReaderOptions<TReaders>

// ---------------------------------------------------------------------------
// countBy
// ---------------------------------------------------------------------------

/**
 * Columns a list may be counted by: a closed set — a Postgres enum, or a
 * text/varchar declared with `enum` — or a boolean. A free-text column has no
 * set of values to key, so it is not one.
 */
export type CountByColumn<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]: ColumnConfig<
		TableColumns<TTable>[K]
	> extends {
		dataType: 'boolean'
	}
		? K
		: ColumnConfig<TableColumns<TTable>[K]> extends {
					data: infer TData extends string
					dataType: 'string'
				}
			? string extends TData
				? never
				: K
			: never
}[keyof TableColumns<TTable>] &
	string

/** The keys of `by`: the column's values, a boolean's as `'true'`/`'false'`. */
export type CountByValue<
	TTable extends Table,
	TBy extends CountByColumn<TTable>,
> =
	ColumnConfig<TableColumns<TTable>[TBy]> extends {
		dataType: 'boolean'
	}
		? 'true' | 'false'
		: ColumnConfig<TableColumns<TTable>[TBy]> extends {
					data: infer TData extends string
				}
			? TData
			: never

/**
 * `findPage`'s predicate without the page — no `sort`, no `pagination`, no
 * `with` — plus the column to count by.
 */
export type CountByOptions<
	TTable extends Table,
	TSoftDelete,
	TBy extends CountByColumn<TTable>,
	TReaders = undefined,
	TRelated = undefined,
> = {
	/** The column whose every value gets a count. */
	by: TBy
	where?: PageWhere<TTable, TRelated>
	/** The list's filters. The one on `by` itself is left out. */
	filter?: PageFilter<TTable>
	search?: PageSearch<TTable>
	/** Zone `DateRange` filters resolve in. Defaults to `'UTC'`. */
	timeZone?: string
	/** The `now` relative dates resolve from. Defaults to the current time. */
	now?: Date
} & ReadOptions<TSoftDelete> &
	ReaderOptions<TReaders>

/**
 * `total` is every row the predicate matches — the "All" tab; `by` has one
 * key per value of the column, zero included. A row whose column is NULL is
 * in `total` and under no key.
 */
export type CountByResult<TValue extends string> = {
	total: number
	by: Record<TValue, number>
}

// ---------------------------------------------------------------------------
// aggregate
// ---------------------------------------------------------------------------

/** Columns `sum` and `avg` take: integers, `bigint`, floats and `numeric`. */
export type NumericColumnKeys<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]: ColumnConfig<
		TableColumns<TTable>[K]
	> extends
		| {
				dataType: 'number' | 'bigint'
		  }
		| {
				columnType: 'PgNumeric'
		  }
		? K
		: never
}[keyof TableColumns<TTable>] &
	string

/** Columns `min` and `max` take: the ordered ones, but a boolean or a `uuid`. */
export type ExtremeColumn<TTable extends Table> = {
	[K in SortColumn<TTable>]: ColumnConfig<TableColumns<TTable>[K]> extends {
		columnType: 'PgBoolean' | 'PgUUID'
	}
		? never
		: K
}[SortColumn<TTable>]

/** Columns with an instant, which falls in a day of some time zone. */
type InstantColumn<TTable extends Table> = {
	[K in keyof TableColumns<TTable>]: ColumnConfig<
		TableColumns<TTable>[K]
	> extends {
		columnType: 'PgTimestamp' | 'PgTimestampString'
	}
		? K
		: never
}[keyof TableColumns<TTable>] &
	string

export type AggregateUnit = 'day' | 'week' | 'month' | 'year'

/** The calendar period a timestamp falls in, in the call's `timeZone`. */
export type AggregatePeriod<TTable extends Table> = {
	column: InstantColumn<TTable>
	/** A week starts on Monday. */
	unit: AggregateUnit
}

/** The groups: a list of columns, or a name for each column or period. */
export type AggregateBy<TTable extends Table> =
	| readonly [
			SortColumn<TTable>,
			...SortColumn<TTable>[],
	  ]
	| {
			readonly [name: string]: SortColumn<TTable> | AggregatePeriod<TTable>
	  }

/**
 * Every row, or a count per name: `true` for every row, else those it matches.
 * The names are inferred alone: inferring the object whole leaves its
 * callbacks' parameters untyped.
 */
export type AggregateCount<
	TTable extends Table,
	TAll,
	TNames extends string,
	TRelated = undefined,
> =
	| TAll
	| {
			readonly [K in TNames]: true | PageWhere<TTable, TRelated>
	  }

/** What `count` asks for, for the types of the row and of `sort`. */
type CountShape<TAll, TNames extends string> = [
	TAll,
] extends [
	true,
]
	? true
	: [
				TNames,
			] extends [
				never,
			]
		? undefined
		: Record<TNames, true>

/** What one call reads: its groups and its measures. */
type AggregateShape = {
	avg?: unknown
	by?: unknown
	count?: unknown
	max?: unknown
	min?: unknown
	sum?: unknown
}

type HasPeriod<TBy> = TBy extends readonly unknown[]
	? false
	: Extract<TBy[keyof TBy], object> extends never
		? false
		: true

type NamesOf<TColumns> = TColumns extends readonly (infer TName extends
	string)[]
	? TName
	: never

type Prefixed<TKind extends string, TName> = `${TKind}.${TName & string}`

/** The values a call reads, by the path they have in its rows. */
export type AggregateSortField<TShape extends AggregateShape> =
	| Prefixed<
			'by',
			TShape['by'] extends readonly unknown[]
				? NamesOf<TShape['by']>
				: keyof TShape['by']
	  >
	| (TShape['count'] extends true
			? 'count'
			: Prefixed<'count', keyof TShape['count']>)
	| Prefixed<'sum', NamesOf<TShape['sum']>>
	| Prefixed<'avg', NamesOf<TShape['avg']>>
	| Prefixed<'min', NamesOf<TShape['min']>>
	| Prefixed<'max', NamesOf<TShape['max']>>

export type AggregateOptions<
	TTable extends Table,
	TSoftDelete,
	TShape extends AggregateShape,
	TAll,
	TNames extends string,
	TReaders = undefined,
	TRelated = undefined,
> = {
	/** One row per distinct value of these; left out, one row over everything. */
	by?: TShape['by']
	count?: AggregateCount<TTable, TAll, TNames, TRelated>
	/** Zero where there is nothing to add. */
	sum?: TShape['sum']
	avg?: TShape['avg']
	min?: TShape['min']
	max?: TShape['max']
	where?: PageWhere<TTable, TRelated>
	filter?: PageFilter<TTable>
	search?: PageSearch<TTable>
	/** By a value the call reads (`'sum.amount'`); ties go by the groups. */
	sort?: readonly {
		direction: 'asc' | 'desc'
		field: AggregateSortField<TShape>
	}[]
	/** The first groups of the order. */
	limit?: number
	/** The `now` relative dates resolve from. Defaults to the current time. */
	now?: Date
} & (HasPeriod<TShape['by']> extends true
	? {
			/** Zone the periods of `by` and the `DateRange` filters are read in. */
			timeZone: string
		}
	: {
			/** Zone `DateRange` filters resolve in. Defaults to `'UTC'`. */
			timeZone?: string
		}) &
	ReadOptions<TSoftDelete> &
	ReaderOptions<TReaders>

type ColumnValue<
	TTable extends Table,
	TName,
> = TName extends keyof InferSelectModel<TTable>
	? InferSelectModel<TTable>[TName]
	: never

/**
 * A measure of no value is NULL: over no row at all — with no `by` there may
 * be none — or over a column that is NULL in the whole group.
 */
type NullWhenEmpty<TTable extends Table, TName, TBy> = [
	TBy,
] extends [
	undefined,
]
	? null
	: null extends ColumnValue<TTable, TName>
		? null
		: never

type AggregateGroup<TTable extends Table, TBy> = TBy extends readonly unknown[]
	? {
			[K in NamesOf<TBy>]: ColumnValue<TTable, K>
		}
	: {
			-readonly [K in keyof TBy]: TBy[K] extends {
				column: infer TColumn
			}
				? string | (null extends ColumnValue<TTable, TColumn> ? null : never)
				: ColumnValue<TTable, TBy[K]>
		}

type WhenAsked<TAsked, TKind extends string, TValue> = [
	TAsked,
] extends [
	undefined,
]
	? {}
	: {
			[K in TKind]: TValue
		}

/** One group: what it is under `by`, and each measure asked for by its name. */
export type AggregateRow<
	TTable extends Table,
	TShape extends AggregateShape,
> = Simplify<
	WhenAsked<TShape['by'], 'by', AggregateGroup<TTable, TShape['by']>> &
		WhenAsked<
			TShape['count'],
			'count',
			TShape['count'] extends true
				? number
				: {
						-readonly [K in keyof TShape['count']]: number
					}
		> &
		WhenAsked<
			TShape['sum'],
			'sum',
			{
				[K in NamesOf<TShape['sum']>]: NonNullable<ColumnValue<TTable, K>>
			}
		> &
		WhenAsked<
			TShape['avg'],
			'avg',
			{
				[K in NamesOf<TShape['avg']>]:
					| number
					| NullWhenEmpty<TTable, K, TShape['by']>
			}
		> &
		WhenAsked<
			TShape['min'],
			'min',
			{
				[K in NamesOf<TShape['min']>]:
					| ColumnValue<TTable, K>
					| NullWhenEmpty<TTable, K, TShape['by']>
			}
		> &
		WhenAsked<
			TShape['max'],
			'max',
			{
				[K in NamesOf<TShape['max']>]:
					| ColumnValue<TTable, K>
					| NullWhenEmpty<TTable, K, TShape['by']>
			}
		>
>

/** With no `by` there is always exactly one row. */
export type AggregateResult<
	TTable extends Table,
	TShape extends AggregateShape,
> = [
	TShape['by'],
] extends [
	undefined,
]
	? [
			AggregateRow<TTable, TShape>,
		]
	: AggregateRow<TTable, TShape>[]

// ---------------------------------------------------------------------------
// Open builders
// ---------------------------------------------------------------------------

/** `select().from(<this table>)`: every column, one row per table row. */
export type TableSelect<TTable extends Table> = PgSelectBase<
	TTable['_']['name'],
	TTable['_']['columns'],
	'single'
>

/** `select(fields).from(<this table>)`: the fields the caller picked. */
export type TableSelectFields<
	TTable extends Table,
	TSelection extends Record<string, unknown>,
> = PgSelectBase<TTable['_']['name'], TSelection, 'partial'>

// ---------------------------------------------------------------------------
// Method interfaces
// ---------------------------------------------------------------------------

/** What every table offers. */
export interface TableRepositoryBase<
	TTable extends Table,
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TEntity,
	TSoftDelete,
	TTables = {},
	TReaders = undefined,
> {
	/** The Drizzle table, for `query` joins and conditions. */
	readonly table: TTable

	findMany<
		TConfig extends FindManyConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		config?: KnownKeysOnly<
			TConfig,
			FindManyConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
	): Promise<ReadResult<TSchema, TFields, TConfig, TEntity, TTables>[]>

	findFirst<
		TConfig extends FindFirstConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		config?: KnownKeysOnly<
			TConfig,
			FindFirstConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
	): Promise<
		ReadResult<TSchema, TFields, TConfig, TEntity, TTables> | undefined
	>

	findFirstOrThrow<
		TConfig extends FindFirstConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		config: KnownKeysOnly<
			TConfig,
			FindFirstConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
		error: NotFoundError,
	): Promise<ReadResult<TSchema, TFields, TConfig, TEntity, TTables>>

	/** The row or `undefined`, for when absence is an answer; otherwise `findByIdOrThrow`. */
	findById<
		TConfig extends FindByIdConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		id: PrimaryKeyInput<TTable>,
		options?: KnownKeysOnly<
			TConfig,
			FindByIdConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
	): Promise<
		ReadResult<TSchema, TFields, TConfig, TEntity, TTables> | undefined
	>

	/**
	 * The row, or the error the caller passes — the one way to read a row that
	 * must exist. A row another tenant owns is absent to a `reader` that cannot
	 * see it, so it throws the same error.
	 */
	findByIdOrThrow<
		TConfig extends FindByIdConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		id: PrimaryKeyInput<TTable>,
		error: NotFoundError,
		options?: KnownKeysOnly<
			TConfig,
			FindByIdConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
	): Promise<ReadResult<TSchema, TFields, TConfig, TEntity, TTables>>

	/** Order is not guaranteed; ids that match nothing are simply absent. */
	findManyByIds<
		TConfig extends FindByIdConfig<
			TSchema,
			TFields,
			TSoftDelete,
			TReaders,
			TTables
		> = {},
	>(
		ids: PrimaryKeyInput<TTable>[],
		options?: KnownKeysOnly<
			TConfig,
			FindByIdConfig<TSchema, TFields, TSoftDelete, TReaders, TTables>
		>,
	): Promise<ReadResult<TSchema, TFields, TConfig, TEntity, TTables>[]>

	count(
		options?: CountOptions<
			TTable,
			TSoftDelete,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<number>

	exists(
		options: ExistsOptions<
			TTable,
			TSoftDelete,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<boolean>

	/**
	 * Whether the row `where` matches is a test's, on either side of the test
	 * mark; `undefined` when none matches. For what arrives with no mark — a
	 * provider's webhook — to run inside `runInTest` when the row is a test's.
	 */
	isTestRow(options: {
		where: WhereInput<TTable, RelatedOf<TSchema, TFields, TTables>>
	}): Promise<boolean | undefined>

	insert<TReturning extends ReturningColumns<TTable> | undefined = undefined>(
		data: CreateInput<TTable>,
		options?: InsertOptions<
			TTable,
			TReturning,
			WithConfig<TSchema, TFields, TTables>,
			TReaders
		>,
	): Promise<WriteResult<TTable, TReturning, TEntity>>

	insertMany<
		TReturning extends ReturningColumns<TTable> | undefined = undefined,
	>(
		data: CreateInput<TTable>[],
		options?: InsertManyOptions<TTable, TReturning, TReaders>,
	): Promise<WriteResult<TTable, TReturning, TEntity>[]>

	updateById<
		TReturning extends ReturningColumns<TTable> | undefined = undefined,
	>(
		id: PrimaryKeyInput<TTable>,
		data: UpdateData<TTable, TSoftDelete>,
		options?: UpdateByIdOptions<
			TTable,
			TReturning,
			WithConfig<TSchema, TFields, TTables>,
			TReaders
		>,
	): Promise<WriteResult<TTable, TReturning, TEntity>>

	/**
	 * Writes back an entity this repository loaded — only its dirty fields.
	 * Nothing dirty: no write, no `updated_at` bump, the entity as it is
	 * (`touch: true` writes the version anyway, for an aggregate changed
	 * through another table). Conditioned on the loaded `updated_at`: a row
	 * changed since is refused with `DatabaseStaleRecordError`. Resolves to
	 * the same instance, refreshed from the written row with a fresh snapshot.
	 */
	update<TValue extends Exclude<TEntity, undefined>>(
		entity: TValue,
		options?: {
			touch?: boolean
		} & ReaderOptions<TReaders>,
	): Promise<TValue>

	updateMany<
		TReturning extends ReturningColumns<TTable> | undefined = undefined,
	>(
		options: UpdateManyOptions<
			TTable,
			TReturning,
			TSoftDelete,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<WriteResult<TTable, TReturning, TEntity>[]>

	upsert<TReturning extends ReturningColumns<TTable> | undefined = undefined>(
		options: UpsertOptions<
			TTable,
			TReturning,
			WithConfig<TSchema, TFields, TTables>,
			TSoftDelete,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<WriteResult<TTable, TReturning, TEntity>>

	/**
	 * `upsert` for many rows, as one `INSERT … VALUES (…), (…) ON CONFLICT DO
	 * UPDATE`: every row lands, or none does.
	 *
	 * An empty `data` sends nothing. A statement that would bind more than
	 * PostgreSQL's 65 535 parameters — counted on the built statement: every
	 * row's values, the set, `where` and `targetWhere` — is refused, not
	 * split; split the rows yourself, each call is its own statement. A
	 * conflict with a removed row, or one `where` leaves out, fails the call
	 * and rolls back the rows that had landed. On a tenant-scoped table pass
	 * `where` with the scope (see `where`). Order is not guaranteed: match the
	 * result by key.
	 */
	upsertMany<
		TReturning extends ReturningColumns<TTable> | undefined = undefined,
	>(
		options: UpsertManyOptions<
			TTable,
			TReturning,
			TSoftDelete,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<WriteResult<TTable, TReturning, TEntity>[]>

	/**
	 * One page, in the envelope query-dsl defines.
	 *
	 * `where` is the caller's scope, ANDed and never read from the query;
	 * `filter`, `search`, `sort` and `pagination` are query-dsl's parsed values
	 * keyed by column. Page mode counts with the same predicate; cursor mode
	 * is keyset over the sort plus the primary key. `relatedSort` names the
	 * columns of a to-one relation the sort may use too.
	 */
	findPage<
		TWith extends WithConfig<TSchema, TFields, TTables> | undefined = undefined,
		TSortName extends string = never,
	>(
		options: FindPageOptions<
			TTable,
			TSoftDelete,
			TWith,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>,
			RelatedSortColumns<TSchema, TFields>,
			TSortName
		>,
	): Promise<
		PaginatedResponse<
			ReadResult<
				TSchema,
				TFields,
				{
					with: TWith
				},
				TEntity,
				TTables
			>
		>
	>

	/**
	 * The slice counts beside a list, in one grouped statement.
	 *
	 * Takes the list's `where`, `filter`, `search` and `timeZone` as
	 * `findPage` does and counts the rows per value of `by`, leaving out the
	 * filter on `by` itself so every tab keeps its number while one is
	 * selected. Every value of the column is a key, zero included.
	 */
	countBy<TBy extends CountByColumn<TTable>>(
		options: CountByOptions<
			TTable,
			TSoftDelete,
			TBy,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<CountByResult<CountByValue<TTable, TBy>>>

	/**
	 * Counts, sums, averages, minimums and maximums in one statement — what
	 * replaces loading the rows to count or add them up.
	 *
	 * One row per group of `by`, or one over everything without it. Takes the
	 * list's `where`, `filter`, `search` and `timeZone` as `findPage` does. A
	 * group with no row is not there; NULL is a group of its own.
	 */
	aggregate<
		const TBy extends AggregateBy<TTable> | undefined = undefined,
		TCount extends true | undefined = undefined,
		TCountName extends string = never,
		const TSum extends
			| readonly NumericColumnKeys<TTable>[]
			| undefined = undefined,
		const TAvg extends
			| readonly NumericColumnKeys<TTable>[]
			| undefined = undefined,
		const TMin extends readonly ExtremeColumn<TTable>[] | undefined = undefined,
		const TMax extends readonly ExtremeColumn<TTable>[] | undefined = undefined,
	>(
		options: AggregateOptions<
			TTable,
			TSoftDelete,
			{
				avg: TAvg
				by: TBy
				count: CountShape<TCount, TCountName>
				max: TMax
				min: TMin
				sum: TSum
			},
			TCount,
			TCountName,
			TReaders,
			RelatedOf<TSchema, TFields, TTables>
		>,
	): Promise<
		AggregateResult<
			TTable,
			{
				avg: TAvg
				by: TBy
				count: CountShape<TCount, TCountName>
				max: TMax
				min: TMin
				sum: TSum
			}
		>
	>

	/**
	 * Drizzle's select builder, already `from(<this table>)` and on the
	 * transaction in flight — for joins, and what `aggregate` does not say.
	 *
	 * Open on purpose: it returns rows, not entities, and it does not add the
	 * soft-delete filter, because a `.where()` written after it would replace
	 * the filter anyway. Nor a reader: on a table with readers it is refused
	 * without `{ unscoped: true }`.
	 */
	query(options?: OpenBuilderOptions): TableSelect<TTable>
	query<TSelection extends Record<string, unknown>>(
		fields: (columns: TableColumns<TTable>) => TSelection,
		options?: OpenBuilderOptions,
	): TableSelectFields<TTable, TSelection>

	/**
	 * A `sql` template on the transaction in flight. Rows, not entities. On a
	 * table with readers, refused without `{ unscoped: true }`.
	 */
	raw<TRow extends Record<string, unknown> = Record<string, unknown>>(
		query: SQL,
		options?: OpenBuilderOptions,
	): Promise<TRow[]>

	/** Hydrates what `query` or `raw` returned. */
	toEntity(
		row: InferSelectModel<TTable>,
	): Hydrated<TEntity, InferSelectModel<TTable>>
}

/** Physical removal — only on a table without soft delete. */
export interface HardDeleteMethods<
	TTable extends Table,
	TEntity,
	TReaders = undefined,
	TRelated = undefined,
> {
	deleteById(
		id: PrimaryKeyInput<TTable>,
		options?: ReaderOptions<TReaders>,
	): Promise<Hydrated<TEntity, InferSelectModel<TTable>>>

	deleteMany<
		TReturning extends ReturningColumns<TTable> | undefined = undefined,
	>(
		options: DeleteManyOptions<TTable, TReturning, TReaders, TRelated>,
	): Promise<WriteResult<TTable, TReturning, TEntity>[]>

	/** @returns how many rows were removed. */
	deleteManyByIds(
		ids: PrimaryKeyInput<TTable>[],
		options?: ReaderOptions<TReaders>,
	): Promise<number>
}

/**
 * Removal on a soft-delete table.
 *
 * `purge*` is the only physical path, and the name is the point: a reviewer
 * reading `purgeMany` knows the rows are gone for good, which `deleteMany`
 * on this table would have hidden.
 */
export interface SoftDeleteMethods<
	TTable extends Table,
	TEntity,
	TReaders = undefined,
	TRelated = undefined,
> {
	/** Marks a live row as removed. A row already removed is not found. */
	softDeleteById(
		id: PrimaryKeyInput<TTable>,
		options?: ReaderOptions<TReaders>,
	): Promise<Hydrated<TEntity, InferSelectModel<TTable>>>

	softDeleteMany(
		options: WhereWriteOptions<TTable, TReaders, TRelated>,
	): Promise<Hydrated<TEntity, InferSelectModel<TTable>>[]>

	/** Clears the mark. A live row comes back as it is, `updated_by` restamped. */
	restoreById(
		id: PrimaryKeyInput<TTable>,
		options?: ReaderOptions<TReaders>,
	): Promise<Hydrated<TEntity, InferSelectModel<TTable>>>

	/** Removes the row for good, whatever its state. @returns rows removed. */
	purgeById(
		id: PrimaryKeyInput<TTable>,
		options?: ReaderOptions<TReaders>,
	): Promise<number>

	/** Removes the rows for good, whatever their state. @returns rows removed. */
	purgeMany(
		options: WhereWriteOptions<TTable, TReaders, TRelated>,
	): Promise<number>
}

export type TableRepositoryMethods<
	TTable extends Table,
	TSchema extends TablesRelationalConfig,
	TFields extends TableRelationalConfig,
	TEntity = undefined,
	TSoftDelete = undefined,
	TTables = {},
	TReaders = undefined,
> = TableRepositoryBase<
	TTable,
	TSchema,
	TFields,
	TEntity,
	TSoftDelete,
	TTables,
	TReaders
> &
	(TSoftDelete extends string
		? SoftDeleteMethods<
				TTable,
				TEntity,
				TReaders,
				RelatedOf<TSchema, TFields, TTables>
			>
		: HardDeleteMethods<
				TTable,
				TEntity,
				TReaders,
				RelatedOf<TSchema, TFields, TTables>
			>)

// ---------------------------------------------------------------------------
// Full repository = relational config from the client + the registration
// ---------------------------------------------------------------------------

/**
 * The repository of one table.
 *
 * The relational config — which relations `with` may name, and what each one
 * returns — lives on the typed client, so it is read from there rather than
 * rebuilt: `database.query.order` already carries it.
 */
export type FullTableRepository<
	TDatabase,
	TName extends string,
	TTable extends Table,
	TRegistration = undefined,
	TTables = {},
> = TDatabase extends {
	query: infer Q
}
	? TName extends keyof Q
		? Q[TName] extends RelationalQueryBuilder<infer TSchema, infer TFields>
			? TableRepositoryMethods<
					TTable,
					TSchema,
					TFields,
					RegisteredEntity<TRegistration>,
					RegisteredSoftDelete<TRegistration>,
					TTables,
					RegisteredReaders<TRegistration>
				>
			: never
		: never
	: never
