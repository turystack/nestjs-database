import type { PrefixedId } from '@turystack/fields/id'

import type { IsTestIsDeclaredByTheBuilder } from '@/test-context.js'

/**
 * The attribute types DynamoDB stores. Deliberately a curated list rather than
 * a spread of a driver's namespace: what the schema can say has to be small
 * enough that the repository types can be derived from it.
 */
export type DynamoAttributeType =
	| 'binary'
	| 'boolean'
	| 'list'
	| 'map'
	| 'number'
	| 'string'

/** A declared attribute: a description, never a driver object. */
export type DynamoAttribute<
	TType extends DynamoAttributeType = DynamoAttributeType,
	TOptional extends boolean = false,
> = {
	readonly __optional: TOptional
	readonly __type: TType
}

/**
 * A string attribute holding ids of one prefix: `own` is the table's key,
 * made by the repository on insert; `ref` is another table's id.
 */
export type DynamoIdAttribute<
	TPrefix extends string = string,
	TRole extends 'own' | 'ref' = 'own' | 'ref',
	TOptional extends boolean = false,
> = DynamoAttribute<'string', TOptional> & {
	readonly __idPrefix: TPrefix
	readonly __idRole: TRole
}

export type DynamoAttributes = Record<
	string,
	DynamoAttribute<DynamoAttributeType, boolean>
>

/** Widens the declared type into the TypeScript value it carries. */
type AttributeValue<
	TAttribute extends DynamoAttribute<DynamoAttributeType, boolean>,
> = TAttribute extends {
	readonly __idPrefix: infer TPrefix extends string
}
	? PrefixedId<TPrefix>
	: TAttribute extends DynamoAttribute<infer TType, boolean>
		? TType extends 'binary'
			? Uint8Array
			: TType extends 'boolean'
				? boolean
				: TType extends 'list'
					? unknown[]
					: TType extends 'map'
						? Record<string, unknown>
						: TType extends 'number'
							? number
							: string
		: never

type RequiredKeys<TAttributes extends DynamoAttributes> = {
	[K in keyof TAttributes]: TAttributes[K]['__optional'] extends true
		? never
		: K
}[keyof TAttributes]

type OptionalKeys<TAttributes extends DynamoAttributes> = {
	[K in keyof TAttributes]: TAttributes[K]['__optional'] extends true
		? K
		: never
}[keyof TAttributes]

/** The row a table holds, inferred from the declared attributes. */
export type InferRow<TAttributes extends DynamoAttributes> = {
	[K in RequiredKeys<TAttributes>]: AttributeValue<TAttributes[K]>
} & {
	[K in OptionalKeys<TAttributes>]?: AttributeValue<TAttributes[K]>
}

/**
 * A read path: the pair that addresses an item.
 *
 * The base table has one, and every declared index is another. This is what
 * makes `REP-8` structural — a query names one of these or does not compile,
 * so an index cannot be reached for on a hunch.
 */
export type DynamoKey<TAttributes extends DynamoAttributes> = {
	partition: keyof TAttributes & string
	sort?: keyof TAttributes & string
}

export type DynamoIndexes<TAttributes extends DynamoAttributes> = Record<
	string,
	DynamoKey<TAttributes>
>

/**
 * The loose shape every declaration satisfies.
 *
 * The precise `DynamoTableDefinition<TAttributes, TIndexes>` is not assignable
 * to its own default arguments — `keyof TAttributes` narrows where the default
 * widens — so the containers constrain to this instead and keep the precise
 * type as their parameter.
 */
export type AnyDynamoTableDefinition = {
	attributes: DynamoAttributes
	indexes?: Record<
		string,
		{
			partition: string
			sort?: string
		}
	>
	key: {
		partition: string
		sort?: string
	}
}

export type DynamoTableDefinition<
	TAttributes extends DynamoAttributes = DynamoAttributes,
	TIndexes extends DynamoIndexes<TAttributes> = DynamoIndexes<TAttributes>,
	TKey extends DynamoKey<TAttributes> = DynamoKey<TAttributes>,
> = {
	attributes: TAttributes
	indexes?: TIndexes
	key: TKey
}

/**
 * Opaque container produced by `schema.table({ … })`.
 *
 * Same two-phase shape the PostgreSQL builder uses: the declaration is carried
 * and the table is only built once the module knows the name, which is the
 * object key.
 */
export type DynamoTableMap<
	TDefinition extends AnyDynamoTableDefinition = AnyDynamoTableDefinition,
> = {
	readonly __definition: TDefinition
}

/** A materialized table: the declaration plus the name it was keyed under. */
export type DynamoTable<
	TDefinition extends AnyDynamoTableDefinition = AnyDynamoTableDefinition,
> = TDefinition & {
	readonly name: string
}

export type DynamoSchemaResolverResult = Record<string, DynamoTableMap>

/** The attribute the schema builder adds to every table. */
export type IsTestAttributes = {
	is_test: DynamoAttribute<'boolean'>
}

/**
 * A declaration with `is_test` added to its attributes, which is what every
 * table is once materialized: the row has `is_test: boolean` (an item without
 * it is read as `false`), and the writes leave it out.
 */
export type WithIsTestAttribute<TDefinition extends AnyDynamoTableDefinition> =
	Omit<TDefinition, 'attributes'> & {
		attributes: TDefinition['attributes'] & IsTestAttributes
	}

export type MaterializeDynamoSchema<
	TResult extends DynamoSchemaResolverResult,
> = {
	[K in keyof TResult & string]: TResult[K] extends DynamoTableMap<infer D>
		? DynamoTable<WithIsTestAttribute<D>>
		: never
}

/**
 * The builder handed to `schemaResolver` when the adapter is `dynamodb`.
 *
 * Every helper returns a description, and `.optional()` is the only modifier —
 * there is no `.primaryKey()`, because in DynamoDB the key is a property of the
 * table and not of a column.
 */
export type DynamoSchemaBuilder = {
	binary(): DynamoAttribute<'binary'> & Optionalable<'binary'>
	boolean(): DynamoAttribute<'boolean'> & Optionalable<'boolean'>
	list(): DynamoAttribute<'list'> & Optionalable<'list'>
	map(): DynamoAttribute<'map'> & Optionalable<'map'>
	number(): DynamoAttribute<'number'> & Optionalable<'number'>
	string(): DynamoAttribute<'string'> & Optionalable<'string'>
	/**
	 * The table's own id, `<prefix>_<24 base62>`, made by the repository on
	 * insert. It has to be the table's partition or sort key, and a table
	 * has one.
	 */
	id<const TPrefix extends string>(
		prefix: TPrefix,
	): DynamoIdAttribute<TPrefix, 'own'>
	/** The id of the table whose prefix is `prefix`. */
	idRef<const TPrefix extends string>(
		prefix: TPrefix,
	): DynamoIdAttribute<TPrefix, 'ref'> & {
		optional(): DynamoIdAttribute<TPrefix, 'ref', true>
	}
	/**
	 * `TKey` is its own parameter so the key keeps the attribute names it was
	 * written with. Typed as `DynamoKey<TAttributes>` it widened to "any
	 * attribute", and everything derived from it — the key a read takes, the
	 * sort key a page filters — widened with it.
	 */
	table<
		TAttributes extends DynamoAttributes,
		const TKey extends DynamoKey<TAttributes>,
		const TIndexes extends DynamoIndexes<TAttributes> = {},
	>(
		definition: DynamoTableDefinition<TAttributes, TIndexes, TKey> & {
			attributes: {
				/** Added by the builder to every table; a declaration may not name it. */
				is_test?: IsTestIsDeclaredByTheBuilder
			}
		},
	): DynamoTableMap<DynamoTableDefinition<TAttributes, TIndexes, TKey>>
}

type Optionalable<TType extends DynamoAttributeType> = {
	optional(): DynamoAttribute<TType, true>
}
