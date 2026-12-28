/**
 * The PostgreSQL half of the package.
 *
 * A separate entry point because everything here imports `drizzle-orm` at
 * module scope. Re-exporting it from the package barrel would force every
 * consumer to install Drizzle, including an app that only ever registers
 * `adapter: 'dynamodb'` — which is how an optional peer quietly becomes a
 * required one.
 *
 * @example
 * ```ts
 * import {
 *   createSchemaBuilder,
 *   materializeSchema,
 * } from '@turystack/nestjs-database/postgresql'
 * ```
 */
export type { AdvisoryLockKeys } from '@/drizzle/advisory-lock.drizzle.js'
export {
	advisoryLock,
	tryAdvisoryLock,
} from '@/drizzle/advisory-lock.drizzle.js'
export { deletionOrder } from '@/drizzle/deletion-order.drizzle.js'
export { ID_SQL_TYPE, id, idRef } from '@/drizzle/id.column.drizzle.js'
export {
	createSchemaBuilder,
	materializeSchema,
} from '@/drizzle/schema-builder.drizzle.js'
export { i18nText } from '@/i18n/i18n.column.js'
export {
	I18N_EXTENSION_SQL,
	i18nConvertColumnSql,
} from '@/i18n/i18n.migration.js'
export {
	escapeLike,
	matchesTerm,
	searchCondition,
} from '@/repository/find-page.js'
export { TableRepository } from '@/repository/table-repository.js'
