import type {
	CursorPagination,
	DateRange,
	PaginatedResponse,
	Presence,
	Range,
} from '@turystack/query-dsl'

import type { IS_TEST_COLUMN } from '@/test-context.js'

import type {
	AnyDynamoTableDefinition,
	DynamoTable,
	InferRow,
} from '@/dynamodb/schema-builder.types.dynamodb.js'

/** A condition on the sort key. The only place a range read is expressible. */
export type SortCondition =
	| {
			beginsWith: string
	  }
	| {
			between: [
				number | string,
				number | string,
			]
	  }
	| {
			equal: number | string
	  }
	| {
			greaterThan: number | string
	  }
	| {
			greaterThanOrEqual: number | string
	  }
	| {
			lessThan: number | string
	  }
	| {
			lessThanOrEqual: number | string
	  }

/**
 * One page of a query.
 *
 * There is no `page`, no `offset` and no `totalItems`, and that is the whole
 * point: the only honest way to produce them here is to walk the table, and a
 * number that costs a table walk is a trap rather than a number.
 */
export type DynamoPage<TRow> = {
	has_more: boolean
	items: TRow[]
	next_cursor?: string
}

type Row<TDefinition extends AnyDynamoTableDefinition> = InferRow<
	TDefinition['attributes']
>

/** The attributes that address one item, and only those. */
export type DynamoKeyInput<TDefinition extends AnyDynamoTableDefinition> = Pick<
	Row<TDefinition>,
	(
		| TDefinition['key']['partition']
		| Extract<TDefinition['key']['sort'], string>
	) &
		keyof Row<TDefinition>
>

/**
 * A list read.
 *
 * `index` accepts the names declared in the schema and nothing else, so
 * reaching for a read path that was never designed fails in the editor rather
 * than degrading into a table scan in production.
 */
export type DynamoQueryInput<TDefinition extends AnyDynamoTableDefinition> = {
	cursor?: string
	/** Ascending is the sort key's own order; descending walks it backwards. */
	direction?: 'asc' | 'desc'
	index?: keyof NonNullable<TDefinition['indexes']> & string
	limit?: number
	partition: number | string
	sort?: SortCondition
}

type IndexName<TDefinition extends AnyDynamoTableDefinition> =
	keyof NonNullable<TDefinition['indexes']> & string

/** The sort key of the path a read walks: the table's, or the index's. */
type SortKeyOf<
	TDefinition extends AnyDynamoTableDefinition,
	TIndex,
> = TIndex extends string
	? NonNullable<TDefinition['indexes']>[TIndex]['sort']
	: TDefinition['key']['sort']

/**
 * What a key condition can say about a sort key, in query-dsl's terms:
 * a `Range` on a number, a `DateRange` on a string holding
 * `toISOString()` instants. `empty`/`present` are out — every item on the
 * path has the key.
 */
type SortKeyFilter<TValue> = TValue extends number
	? Exclude<Range, Presence>
	: TValue extends string
		? Exclude<DateRange, Presence>
		: never

/**
 * A page read.
 *
 * `pagination` is query-dsl's `CursorPagination` and nothing wider: a page
 * mode input is a compile error, because its `total_items` would cost a walk
 * of the partition. `filter` names the sort key of the path read, or nothing.
 */
export type DynamoFindPageInput<
	TDefinition extends AnyDynamoTableDefinition,
	TIndex,
> = {
	/** Ascending is the sort key's own order. */
	direction?: 'asc' | 'desc'
	filter?: {
		[K in Extract<SortKeyOf<TDefinition, TIndex>, string> &
			keyof Row<TDefinition>]?: SortKeyFilter<Row<TDefinition>[K]> | undefined
	}
	index?: TIndex
	/** The `now` relative dates resolve from. Defaults to the current time. */
	now?: Date
	pagination: CursorPagination
	partition: number | string
	/** Zone `DateRange` filters resolve in. Defaults to `'UTC'`. */
	timeZone?: string
}

/**
 * What an insert or an upsert takes: the row without `is_test`, which the
 * repository stamps from the test context (and refuses from a caller at
 * runtime — a spread of a read item reaches the call without this type).
 */
export type DynamoWriteInput<TDefinition extends AnyDynamoTableDefinition> =
	Omit<Row<TDefinition>, typeof IS_TEST_COLUMN | OwnIdKey<TDefinition>> &
		Partial<
			Pick<Row<TDefinition>, OwnIdKey<TDefinition> & keyof Row<TDefinition>>
		>

/**
 * The attribute declared with `t.id(prefix)`: optional on a write, because
 * the repository makes it when the item leaves it out.
 */
type OwnIdKey<TDefinition extends AnyDynamoTableDefinition> = {
	[K in keyof TDefinition['attributes']]: TDefinition['attributes'][K] extends {
		readonly __idRole: 'own'
	}
		? K
		: never
}[keyof TDefinition['attributes']]

export type DynamoUpdateInput<TDefinition extends AnyDynamoTableDefinition> =
	Partial<
		Omit<
			Row<TDefinition>,
			keyof DynamoKeyInput<TDefinition> | typeof IS_TEST_COLUMN
		>
	>

/**
 * How one DynamoDB table is registered.
 *
 * Only `entity`: there is no `softDelete` here, because hiding removed items
 * from every read would need a filter on every query, and a filter in this
 * engine runs after the read is paid for — the cost of the hidden items stays.
 */
export type DynamoTableRegistration<
	TDefinition extends AnyDynamoTableDefinition = AnyDynamoTableDefinition,
> = {
	entity?: new (row: Row<TDefinition>) => object
	softDelete?: never
}

/** An item comes back as the entity when the table registered one. */
type Out<TDefinition extends AnyDynamoTableDefinition, TEntity> = [
	TEntity,
] extends [
	undefined,
]
	? Row<TDefinition>
	: TEntity

/**
 * What a table backed by DynamoDB offers, and no more.
 *
 * Missing on purpose, because the engine has no cheap answer for them:
 * `findMany`/`findFirst` (an arbitrary relational read), `update`/`delete` by
 * predicate (there is no write-by-predicate), a table-wide `count`, and
 * `upsertMany` — `upsert` keeps `created_by` through `UpdateItem`, which has no
 * batch form, and a batch put would overwrite it: the bulk path that
 * overwrites is `insertMany`.
 */
export interface DynamoRepositoryMethods<
	TDefinition extends AnyDynamoTableDefinition,
	TEntity = undefined,
> {
	/** One item by its full key, or `undefined`, for when absence is an answer. */
	findById(
		key: DynamoKeyInput<TDefinition>,
	): Promise<Out<TDefinition, TEntity> | undefined>

	/** The item, or the error the caller passes — the one way to read an item that must exist. */
	findByIdOrThrow(
		key: DynamoKeyInput<TDefinition>,
		error: Error | (() => Error),
	): Promise<Out<TDefinition, TEntity>>

	/**
	 * Reads many items by their keys, a hundred per `BatchGetItem`.
	 *
	 * Order is not guaranteed and keys that match nothing are simply absent.
	 * Keys the engine left unprocessed are asked for again, with backoff,
	 * until none remain or the deadline passes.
	 */
	findManyByKeys(
		keys: DynamoKeyInput<TDefinition>[],
	): Promise<Out<TDefinition, TEntity>[]>

	/** Reads a page along a declared key path — the engine's native Query. */
	query(
		input: DynamoQueryInput<TDefinition>,
	): Promise<DynamoPage<Out<TDefinition, TEntity>>>

	/** One page in query-dsl's envelope, cursor mode only. */
	findPage<TIndex extends IndexName<TDefinition> | undefined = undefined>(
		input: DynamoFindPageInput<TDefinition, TIndex>,
	): Promise<PaginatedResponse<Out<TDefinition, TEntity>>>

	/** Counts within one partition. There is no table-wide count. */
	count(input: DynamoQueryInput<TDefinition>): Promise<number>

	exists(key: DynamoKeyInput<TDefinition>): Promise<boolean>

	/** Fails with `ConflictError` when an item with this key exists. */
	insert(
		data: DynamoWriteInput<TDefinition>,
	): Promise<Out<TDefinition, TEntity>>

	/**
	 * Twenty-five per `BatchWriteItem`, unprocessed items sent again. A batch
	 * write takes no condition, so this overwrites — the bulk path, not a
	 * uniqueness check. A key repeated in the input keeps its last item.
	 */
	insertMany(
		data: DynamoWriteInput<TDefinition>[],
	): Promise<Out<TDefinition, TEntity>[]>

	/**
	 * Writes the item whether its key exists or not. Keeps `created_by` from
	 * the first write and stamps `updated_by`; every other declared attribute
	 * is replaced, as a put would.
	 */
	upsert(
		data: DynamoWriteInput<TDefinition>,
	): Promise<Out<TDefinition, TEntity>>

	updateById(
		key: DynamoKeyInput<TDefinition>,
		data: DynamoUpdateInput<TDefinition>,
	): Promise<Out<TDefinition, TEntity>>

	/**
	 * Writes back an entity this repository loaded — only its dirty
	 * attributes, as one conditional `UpdateItem`. Nothing dirty: no write,
	 * no `updated_at` bump, the entity as it is (`touch: true` writes the
	 * version anyway). Conditioned on the item existing and on the loaded
	 * `updated_at`: an item changed since is refused with
	 * `DatabaseStaleRecordError`, a missing one with `RecordNotFoundError`.
	 * Resolves to the same instance, refreshed from the written item with a
	 * fresh snapshot. Refused inside `@Transactional`.
	 */
	update<TValue extends Exclude<TEntity, undefined>>(
		entity: TValue,
		options?: {
			touch?: boolean
		},
	): Promise<TValue>

	deleteById(
		key: DynamoKeyInput<TDefinition>,
	): Promise<Out<TDefinition, TEntity>>

	/**
	 * Removes many items, twenty-five per `BatchWriteItem`.
	 *
	 * Returns nothing: a batch delete does not say whether an item existed,
	 * and a count of keys sent would read as a count of items removed.
	 */
	deleteManyByKeys(keys: DynamoKeyInput<TDefinition>[]): Promise<void>

	/** Hydrates an item read some other way. */
	toEntity(row: Row<TDefinition>): Out<TDefinition, TEntity>
}

/** The repository of one DynamoDB table, given what it was registered with. */
export type DynamoRepositoryFor<
	TTable extends DynamoTable,
	TRegistration = undefined,
> =
	TTable extends DynamoTable<infer D>
		? DynamoRepositoryMethods<
				D,
				TRegistration extends {
					entity: new (...args: never[]) => infer TEntity
				}
					? TEntity
					: undefined
			>
		: never
