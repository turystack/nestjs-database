import { assertIdPrefix } from '@turystack/fields/id'

import { type IdDeclaration, refuseIdDeclarations } from '@/id.js'
import { IS_TEST_COLUMN } from '@/test-context.js'

import type {
	AnyDynamoTableDefinition,
	DynamoAttribute,
	DynamoAttributeType,
	DynamoIdAttribute,
	DynamoSchemaBuilder,
	DynamoSchemaResolverResult,
	DynamoTable,
	DynamoTableDefinition,
	DynamoTableMap,
	MaterializeDynamoSchema,
} from '@/dynamodb/schema-builder.types.dynamodb.js'

function attribute<TType extends DynamoAttributeType>(type: TType) {
	return {
		__optional: false as const,
		__type: type,
		optional(): DynamoAttribute<TType, true> {
			return {
				__optional: true,
				__type: type,
			}
		},
	}
}

function idAttribute<TRole extends 'own' | 'ref'>(prefix: string, role: TRole) {
	assertIdPrefix(prefix)

	const attribute = {
		__idPrefix: prefix,
		__idRole: role,
		__optional: false as const,
		__type: 'string' as const,
	}

	// A key is never optional: only a reference gets `.optional()`.
	if (role === 'own') {
		return attribute
	}

	return {
		...attribute,
		optional() {
			return {
				...attribute,
				__optional: true as const,
			}
		},
	}
}

export function createDynamoSchemaBuilder(): DynamoSchemaBuilder {
	return {
		binary: () => attribute('binary'),
		boolean: () => attribute('boolean'),
		id: (prefix) => idAttribute(prefix, 'own') as never,
		idRef: (prefix) => idAttribute(prefix, 'ref') as never,
		list: () => attribute('list'),
		map: () => attribute('map'),
		number: () => attribute('number'),
		string: () => attribute('string'),
		table: (definition) =>
			({
				__definition: definition,
			}) as DynamoTableMap<typeof definition>,
	}
}

/**
 * Checks a declaration against itself before anything is stored.
 *
 * A key naming an attribute that was never declared is the kind of typo that a
 * key-value store answers with an empty page rather than an error, so it is
 * caught here, at boot, where it is still cheap.
 */
function assertKeysExist(
	tableName: string,
	definition: DynamoTableDefinition,
): void {
	const declared = new Set(Object.keys(definition.attributes))
	const paths: Array<
		[
			string,
			{
				partition: string
				sort?: string
			},
		]
	> = [
		[
			'key',
			definition.key,
		],
		...Object.entries(definition.indexes ?? {}),
	]

	for (const [label, key] of paths) {
		for (const attributeName of [
			key.partition,
			key.sort,
		]) {
			if (attributeName === undefined) {
				continue
			}

			const isDeclared = declared.has(attributeName)

			if (!isDeclared) {
				throw new Error(
					`[DatabaseModule] table "${tableName}" declares "${attributeName}" in ${label}, but no such attribute exists`,
				)
			}
		}
	}
}

/**
 * Adds `is_test` to the declared attributes. Required, not optional: the
 * repository writes it on every insert, and reads an item without it — one
 * written before, or by something else — as `false`.
 *
 * A declaration that names it is refused, as on PostgreSQL: one attribute
 * spelled in two places drifts, and the refusal names the line to delete.
 */
function withIsTestAttribute(
	tableName: string,
	definition: DynamoTableDefinition,
): DynamoTableDefinition {
	if (Object.hasOwn(definition.attributes, IS_TEST_COLUMN)) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" declares "${IS_TEST_COLUMN}", which every table gets from the schema builder (boolean, absent read as false) — delete the declaration`,
		)
	}

	return {
		...definition,
		attributes: {
			...definition.attributes,
			[IS_TEST_COLUMN]: {
				__optional: false,
				__type: 'boolean',
			},
		},
	}
}

/** The attribute a table's own id is kept in, when it declares one. */
export function ownIdAttributeOf(definition: AnyDynamoTableDefinition):
	| {
			attribute: string
			prefix: string
	  }
	| undefined {
	for (const [name, attribute] of Object.entries(definition.attributes)) {
		const declared = attribute as Partial<DynamoIdAttribute>

		if (declared.__idRole === 'own' && declared.__idPrefix !== undefined) {
			return {
				attribute: name,
				prefix: declared.__idPrefix,
			}
		}
	}

	return undefined
}

/**
 * The ids of one table: at most one own id, and it is the partition or sort
 * key — an own id anywhere else would be made on insert and addressed by
 * nothing.
 */
function idDeclarationsOf(
	tableName: string,
	definition: AnyDynamoTableDefinition,
): IdDeclaration[] {
	const declarations: IdDeclaration[] = []

	for (const [name, attribute] of Object.entries(definition.attributes)) {
		const declared = attribute as Partial<DynamoIdAttribute>

		if (declared.__idPrefix === undefined || declared.__idRole === undefined) {
			continue
		}

		declarations.push({
			column: name,
			prefix: declared.__idPrefix,
			role: declared.__idRole,
			table: tableName,
		})
	}

	const own = declarations.filter((declaration) => declaration.role === 'own')

	if (own.length > 1) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" declares ${own.length} own ids (${own.map((declaration) => declaration.column).join(', ')}) — a table has one, and the others are t.idRef`,
		)
	}

	const [ownId] = own
	const isKey =
		ownId === undefined ||
		ownId.column === definition.key.partition ||
		ownId.column === definition.key.sort

	if (!isKey) {
		throw new Error(
			`[DatabaseModule] table "${tableName}" declares its own id "${ownId?.column}" outside its key — t.id is the partition or the sort key`,
		)
	}

	return declarations
}

export function materializeDynamoSchema<
	TResult extends DynamoSchemaResolverResult,
>(resolverResult: TResult): MaterializeDynamoSchema<TResult>
export function materializeDynamoSchema(
	resolverResult: DynamoSchemaResolverResult,
): Record<string, DynamoTable> {
	refuseIdDeclarations(
		Object.entries(resolverResult).flatMap(([tableName, tableMap]) =>
			idDeclarationsOf(tableName, tableMap.__definition),
		),
		{
			knownReferencesOnly: false,
		},
	)

	return Object.fromEntries(
		Object.entries(resolverResult).map(([tableName, tableMap]) => {
			assertKeysExist(tableName, tableMap.__definition)

			return [
				tableName,
				{
					...withIsTestAttribute(tableName, tableMap.__definition),
					name: tableName,
				},
			]
		}),
	)
}
