import type {
	AttributeDefinition,
	DynamoDBClient,
	KeySchemaElement,
	TableDescription,
} from '@aws-sdk/client-dynamodb'

import type {
	DynamodbIndexDefinition,
	DynamodbKeyAttribute,
	DynamodbTableDefinition,
} from '@/migrate/dynamodb.definition.js'

/** What tells a table this sync created from the ones other tools own. */
export const DYNAMODB_MANAGED_TAG = {
	Key: 'turystack:managed-by',
	Value: 'nestjs-database',
} as const

const ATTRIBUTE_TYPES = {
	binary: 'B',
	number: 'N',
	string: 'S',
} as const

const UNSETTLED = [
	'CREATING',
	'DELETING',
	'UPDATING',
]

export type DynamodbSyncOptions = {
	/** Only `send` is used. */
	client: Pick<DynamoDBClient, 'send'>
	/** Says what would change, and changes nothing. */
	dryRun?: boolean
	log?: (line: string) => void
	/** Between two reads of a table being created or changed. */
	pollMilliseconds?: number
	tablePrefix: string
	tables: readonly DynamodbTableDefinition[]
	tags?: Readonly<Record<string, string>>
}

export type DynamodbSyncResult = {
	/** What was changed, or would be with `dryRun`. */
	changes: string[]
	/** What is on DynamoDB and no longer in the definition: left as it is. */
	leftovers: string[]
}

type TableState = {
	pointInTimeRecovery: boolean
	table: TableDescription
	ttlAttribute?: string
}

type Change = {
	apply: () => Promise<unknown>
	label: string
}

function attributeOf(key: DynamodbKeyAttribute): Required<AttributeDefinition> {
	return typeof key === 'string'
		? {
				AttributeName: key,
				AttributeType: 'S',
			}
		: {
				AttributeName: key.name,
				AttributeType: ATTRIBUTE_TYPES[key.type],
			}
}

function attributesOf(key: DynamodbIndexDefinition) {
	return [
		attributeOf(key.partitionKey),
		...(key.sortKey
			? [
					attributeOf(key.sortKey),
				]
			: []),
	]
}

function keySchemaOf(key: DynamodbIndexDefinition): KeySchemaElement[] {
	return attributesOf(key).map((attribute, position) => ({
		AttributeName: attribute.AttributeName,
		KeyType: position === 0 ? 'HASH' : 'RANGE',
	}))
}

function indexOf(name: string, key: DynamodbIndexDefinition) {
	return {
		IndexName: name,
		KeySchema: keySchemaOf(key),
		Projection: {
			ProjectionType: 'ALL' as const,
		},
	}
}

/** Each attribute once: the table's key and an index may share one. */
function attributeDefinitionsOf(keys: readonly DynamodbIndexDefinition[]) {
	return [
		...new Map(
			keys.flatMap(attributesOf).map((attribute) => [
				attribute.AttributeName,
				attribute,
			]),
		).values(),
	]
}

function declaredKey(key: DynamodbIndexDefinition): string {
	return attributesOf(key)
		.map(
			(attribute) => `${attribute.AttributeName} (${attribute.AttributeType})`,
		)
		.join(' + ')
}

function currentKey(
	table: TableDescription,
	keySchema: KeySchemaElement[] = [],
): string {
	return [
		'HASH',
		'RANGE',
	]
		.flatMap((keyType) =>
			keySchema.filter((element) => element.KeyType === keyType),
		)
		.map((element) => {
			const attribute = table.AttributeDefinitions?.find(
				(definition) => definition.AttributeName === element.AttributeName,
			)

			return `${element.AttributeName} (${attribute?.AttributeType})`
		})
		.join(' + ')
}

function isUnsettled(table: TableDescription): boolean {
	return [
		table.TableStatus,
		...(table.GlobalSecondaryIndexes ?? []).map((index) => index.IndexStatus),
	].some((status) => UNSETTLED.includes(status ?? ''))
}

/** What only a script may do: the sync changes nothing at all while one is there. */
function refusalsOf(
	definition: DynamodbTableDefinition,
	state: TableState | undefined,
): string[] {
	if (!state) {
		return []
	}

	const { table, ttlAttribute } = state
	const tableKey = currentKey(table, table.KeySchema)
	const refusals: string[] = []

	if (tableKey !== declaredKey(definition)) {
		refusals.push(
			`${table.TableName}: the key is ${tableKey}, the definition says ${declaredKey(definition)}. A key cannot change without a new table`,
		)
	}

	for (const index of table.GlobalSecondaryIndexes ?? []) {
		const declared = definition.indexes?.[index.IndexName ?? '']
		const indexKey = currentKey(table, index.KeySchema)

		if (declared && indexKey !== declaredKey(declared)) {
			refusals.push(
				`${table.TableName}: the index ${index.IndexName} is on ${indexKey}, the definition says ${declaredKey(declared)}. Declare the new one under another name`,
			)
		}

		if (declared && index.Projection?.ProjectionType !== 'ALL') {
			refusals.push(
				`${table.TableName}: the index ${index.IndexName} does not carry every attribute. Declare the new one under another name`,
			)
		}
	}

	if (
		ttlAttribute &&
		definition.ttlAttribute &&
		ttlAttribute !== definition.ttlAttribute
	) {
		refusals.push(
			`${table.TableName}: items expire by ${ttlAttribute}, the definition says ${definition.ttlAttribute}. DynamoDB takes up to an hour between turning one off and the other on`,
		)
	}

	return refusals
}

/**
 * Brings the environment's DynamoDB tables to their definitions: creates what
 * is missing and changes in place what loses nothing (a new index, on-demand
 * billing, the expiry, point-in-time recovery). A change that would lose data
 * is refused before anything is written, and what left the definition is
 * reported, never deleted.
 *
 * Two runs at once are harmless: a write another run made first is read back,
 * and counts as done.
 */
export async function syncDynamodbTables(
	options: DynamodbSyncOptions,
): Promise<DynamodbSyncResult> {
	const {
		client,
		dryRun = false,
		log = () => {},
		pollMilliseconds = 2000,
		tablePrefix,
		tables,
	} = options
	const sdk = await import('@aws-sdk/client-dynamodb')
	const changes: string[] = []

	const describe = async (
		tableName: string,
	): Promise<TableDescription | undefined> => {
		try {
			const { Table } = await client.send(
				new sdk.DescribeTableCommand({
					TableName: tableName,
				}),
			)

			return Table
		} catch (error) {
			if (error instanceof sdk.ResourceNotFoundException) {
				return undefined
			}

			throw error
		}
	}

	const readState = async (
		definition: DynamodbTableDefinition,
		isCreated = false,
	): Promise<TableState | undefined> => {
		const tableName = `${tablePrefix}${definition.name}`
		let table = await describe(tableName)

		while (table ? isUnsettled(table) : isCreated) {
			await new Promise((resolve) => setTimeout(resolve, pollMilliseconds))
			table = await describe(tableName)
		}

		if (!table) {
			return undefined
		}

		const { TimeToLiveDescription: timeToLive } = await client.send(
			new sdk.DescribeTimeToLiveCommand({
				TableName: tableName,
			}),
		)
		const { ContinuousBackupsDescription: backups } =
			definition.pointInTimeRecovery
				? await client.send(
						new sdk.DescribeContinuousBackupsCommand({
							TableName: tableName,
						}),
					)
				: {}
		const isExpiring =
			timeToLive?.TimeToLiveStatus === 'ENABLED' ||
			timeToLive?.TimeToLiveStatus === 'ENABLING'

		return {
			pointInTimeRecovery:
				backups?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus ===
				'ENABLED',
			table,
			...(isExpiring
				? {
						ttlAttribute: timeToLive?.AttributeName,
					}
				: {}),
		}
	}

	const createChange = (definition: DynamodbTableDefinition): Change => {
		const tableName = `${tablePrefix}${definition.name}`
		const indexes = Object.entries(definition.indexes ?? {})

		return {
			apply: () =>
				client.send(
					new sdk.CreateTableCommand({
						AttributeDefinitions: attributeDefinitionsOf([
							definition,
							...indexes.map(([, index]) => index),
						]),
						BillingMode: 'PAY_PER_REQUEST',
						...(indexes.length > 0
							? {
									GlobalSecondaryIndexes: indexes.map(([name, index]) =>
										indexOf(name, index),
									),
								}
							: {}),
						KeySchema: keySchemaOf(definition),
						TableName: tableName,
						Tags: [
							...Object.entries(options.tags ?? {}).map(([Key, Value]) => ({
								Key,
								Value,
							})),
							DYNAMODB_MANAGED_TAG,
						],
					}),
				),
			label: `create ${tableName}, key ${declaredKey(definition)}${indexes.map(([name, index]) => `, index ${name} on ${declaredKey(index)}`).join('')}`,
		}
	}

	const updatesOf = (
		definition: DynamodbTableDefinition,
		state: TableState | undefined,
	): Change[] => {
		const tableName = `${tablePrefix}${definition.name}`
		const table = state?.table
		const updates: Change[] = []

		// A table that never left provisioned capacity has no billing summary.
		if (
			table &&
			table.BillingModeSummary?.BillingMode !== 'PAY_PER_REQUEST' &&
			(table.ProvisionedThroughput?.ReadCapacityUnits ?? 0) > 0
		) {
			updates.push({
				apply: () =>
					client.send(
						new sdk.UpdateTableCommand({
							BillingMode: 'PAY_PER_REQUEST',
							TableName: tableName,
						}),
					),
				label: `${tableName}: bill on demand`,
			})
		}

		for (const [name, index] of Object.entries(definition.indexes ?? {})) {
			const isThere = table?.GlobalSecondaryIndexes?.some(
				(current) => current.IndexName === name,
			)

			if (table && !isThere) {
				updates.push({
					apply: () =>
						client.send(
							new sdk.UpdateTableCommand({
								AttributeDefinitions: attributeDefinitionsOf([
									definition,
									index,
								]),
								GlobalSecondaryIndexUpdates: [
									{
										Create: indexOf(name, index),
									},
								],
								TableName: tableName,
							}),
						),
					label: `${tableName}: add the index ${name} on ${declaredKey(index)}`,
				})
			}
		}

		if (state?.ttlAttribute !== definition.ttlAttribute) {
			const isDeclared = definition.ttlAttribute !== undefined

			updates.push({
				apply: () =>
					client.send(
						new sdk.UpdateTimeToLiveCommand({
							TableName: tableName,
							TimeToLiveSpecification: {
								AttributeName: definition.ttlAttribute ?? state?.ttlAttribute,
								Enabled: isDeclared,
							},
						}),
					),
				label: isDeclared
					? `${tableName}: expire items by ${definition.ttlAttribute}`
					: `${tableName}: stop expiring items by ${state?.ttlAttribute}`,
			})
		}

		if (definition.pointInTimeRecovery && !state?.pointInTimeRecovery) {
			updates.push({
				apply: () =>
					client.send(
						new sdk.UpdateContinuousBackupsCommand({
							PointInTimeRecoverySpecification: {
								PointInTimeRecoveryEnabled: true,
							},
							TableName: tableName,
						}),
					),
				label: `${tableName}: turn on point-in-time recovery`,
			})
		}

		return updates
	}

	const changesOf = (
		definition: DynamodbTableDefinition,
		state: TableState | undefined,
	): Change[] => [
		...(state
			? []
			: [
					createChange(definition),
				]),
		...updatesOf(definition, state),
	]

	const syncTable = async (
		definition: DynamodbTableDefinition,
		planned: TableState | undefined,
	): Promise<void> => {
		const applied = new Set<string>()
		let state = planned
		let failure:
			| {
					error: unknown
					label: string
			  }
			| undefined

		for (;;) {
			const [change] = changesOf(definition, state).filter(
				(candidate) => !applied.has(candidate.label),
			)

			if (failure && failure.label === change?.label) {
				throw failure.error
			}

			if (!change) {
				return
			}

			failure = undefined

			try {
				await change.apply()
				applied.add(change.label)
				changes.push(change.label)
				log(change.label)
			} catch (error) {
				// Another run may have made this very change: the next read tells.
				failure = {
					error,
					label: change.label,
				}
			}

			// Created by this run or by another, it may not be readable yet.
			const isCreated =
				state === undefined &&
				(!failure || failure.error instanceof sdk.ResourceInUseException)

			state = await readState(definition, isCreated)
		}
	}

	const leftoversOf = async (
		states: ReadonlyMap<string, TableState | undefined>,
	): Promise<string[]> => {
		const leftovers = tables.flatMap((definition) =>
			(states.get(definition.name)?.table.GlobalSecondaryIndexes ?? []).flatMap(
				(index) =>
					definition.indexes?.[index.IndexName ?? '']
						? []
						: [
								`${tablePrefix}${definition.name}: the index ${index.IndexName} left the definition`,
							],
			),
		)
		const declared = new Set(
			tables.map((definition) => `${tablePrefix}${definition.name}`),
		)
		let startTableName: string | undefined

		do {
			const page: {
				LastEvaluatedTableName?: string
				TableNames?: string[]
			} = await client.send(
				new sdk.ListTablesCommand({
					ExclusiveStartTableName: startTableName,
				}),
			)
			const others = (page.TableNames ?? []).filter(
				(name) => name.startsWith(tablePrefix) && !declared.has(name),
			)

			for (const name of others) {
				const table = await describe(name)
				const { Tags } = await client.send(
					new sdk.ListTagsOfResourceCommand({
						ResourceArn: table?.TableArn,
					}),
				)
				const isManaged = Tags?.some(
					(tag) =>
						tag.Key === DYNAMODB_MANAGED_TAG.Key &&
						tag.Value === DYNAMODB_MANAGED_TAG.Value,
				)

				if (isManaged) {
					leftovers.push(`${name}: the table left the definition`)
				}
			}

			startTableName = page.LastEvaluatedTableName
		} while (startTableName)

		return leftovers
	}

	const states = new Map<string, TableState | undefined>()

	for (const definition of tables) {
		states.set(definition.name, await readState(definition))
	}

	const refusals = tables.flatMap((definition) =>
		refusalsOf(definition, states.get(definition.name)),
	)

	if (refusals.length > 0) {
		throw new Error(
			[
				'DynamoDB tables were not changed. These changes lose data or need a pause, so they take a script of their own, run alongside the deploy:',
				...refusals.map((refusal) => `- ${refusal}`),
			].join('\n'),
		)
	}

	const leftovers = await leftoversOf(states)

	for (const definition of tables) {
		const state = states.get(definition.name)

		if (dryRun) {
			for (const change of changesOf(definition, state)) {
				changes.push(change.label)
				log(`plan · ${change.label}`)
			}
		} else {
			await syncTable(definition, state)
		}
	}

	for (const leftover of leftovers) {
		log(`${leftover}: left as it is, only a script removes it`)
	}

	return {
		changes,
		leftovers,
	}
}
