/**
 * Table ids, engine-neutral: the prefixes the libraries keep for their own
 * tables, and the checks every schema of either engine runs at boot.
 *
 * The id itself — `<prefix>_<24 base62>`, time first — is
 * `@turystack/fields/id`'s; this package only decides which table owns
 * which prefix, and makes the id on insert.
 */
import { assertIdPrefix } from '@turystack/fields/id'

/**
 * Prefixes a library's own table owns, by prefix: the table allowed to use
 * it, and the library it comes from. A project table naming one of them is
 * refused at boot, so `obx_…` always means an outbox row in every project.
 * A prefix with no table today is held for the library that will need one.
 */
export const RESERVED_ID_PREFIXES: Readonly<
	Record<
		string,
		{
			library: string
			table: string
		}
	>
> = {
	idk: {
		library: '@turystack/nestjs-idempotency',
		table: 'idempotency_record',
	},
	npd: {
		library: '@turystack/nestjs-notifications',
		table: 'notification_push_device',
	},
	ntd: {
		library: '@turystack/nestjs-notifications',
		table: 'notification_delivery',
	},
	ntf: {
		library: '@turystack/nestjs-notifications',
		table: 'notification',
	},
	ntp: {
		library: '@turystack/nestjs-notifications',
		table: 'notification_preference',
	},
	obx: {
		library: '@turystack/nestjs-events',
		table: 'outbox_event',
	},
	tre: {
		library: '@turystack/nestjs-testing',
		table: 'test_run_entry',
	},
}

/** Where one table's id attribute or column was declared, for the checks. */
export type IdDeclaration = {
	/** The attribute or column name. */
	column: string
	prefix: string
	/** `own` — the table's key; `ref` — an id of another table (a foreign key). */
	role: 'own' | 'ref'
	table: string
}

/**
 * Every rule a schema's ids follow, checked once when it is materialized:
 *
 * - a prefix is 2 to 4 lowercase letters;
 * - one table owns a prefix — two tables declaring the same one are both
 *   named in the error;
 * - a reserved prefix (`RESERVED_ID_PREFIXES`) is owned only by its
 *   library's table;
 * - a reference names a prefix some table of the schema owns, or a reserved
 *   one — a typo would otherwise accept the ids of nothing. A DynamoDB schema
 *   skips this one (`knownReferencesOnly: false`): its tables mostly hold ids
 *   of the PostgreSQL tables (`organization_id`), which its schema cannot
 *   see.
 */
export function refuseIdDeclarations(
	declarations: IdDeclaration[],
	options: {
		knownReferencesOnly?: boolean
	} = {},
): void {
	const owners = new Map<string, string>()

	for (const declaration of declarations) {
		assertIdPrefix(declaration.prefix)

		if (declaration.role !== 'own') {
			continue
		}

		const reserved = RESERVED_ID_PREFIXES[declaration.prefix]

		if (reserved && reserved.table !== declaration.table) {
			throw new Error(
				`[DatabaseModule] table "${declaration.table}" declares the id prefix "${declaration.prefix}", which is reserved for "${reserved.table}" of ${reserved.library} — choose another prefix`,
			)
		}

		const owner = owners.get(declaration.prefix)

		if (owner !== undefined) {
			throw new Error(
				`[DatabaseModule] tables "${owner}" and "${declaration.table}" both declare the id prefix "${declaration.prefix}" — a prefix names one table; give one of them another`,
			)
		}

		owners.set(declaration.prefix, declaration.table)
	}

	if (options.knownReferencesOnly === false) {
		return
	}

	for (const declaration of declarations) {
		const isReference = declaration.role === 'ref'
		const isKnown =
			owners.has(declaration.prefix) ||
			Object.hasOwn(RESERVED_ID_PREFIXES, declaration.prefix)

		if (isReference && !isKnown) {
			throw new Error(
				`[DatabaseModule] column "${declaration.table}.${declaration.column}" holds ids of prefix "${declaration.prefix}", which no table of the schema owns — known prefixes: ${
					[
						...owners.keys(),
					]
						.sort()
						.join(', ') || 'none'
				}`,
			)
		}
	}
}
