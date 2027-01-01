<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-database</h1>
  <p>Typed repositories and transactions for NestJS, on PostgreSQL (Drizzle) or DynamoDB.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-database"><img src="https://img.shields.io/npm/v/@turystack/nestjs-database" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-database/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-database/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-database/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-database/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-database/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-database/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-database/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-database/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-database">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-database">npm</a> ·
    <a href="https://github.com/turystack/nestjs-database/issues">Issues</a>
  </p>
</div>

## What it solves

Typed database module for NestJS: a schema builder, one repository per table injected with `@InjectRepository('order')`, entity hydration, soft delete, `findPage` over `@turystack/query-dsl`, and a `@Transactional` decorator. PostgreSQL (Drizzle) and DynamoDB adapters.

- **One repository per table**, injected by its name and typed from the schema.
- **Rows as entities:** reads come back as the class of the domain, with soft delete applied.
- **Lists in one call:** `findPage` takes the filters, the sort and the pagination of `@turystack/query-dsl`.
- **Counts and sums in one query:** `aggregate` groups, counts and adds up in Postgres, instead of loading the rows to do it.
- **Transactions by decorator:** `@Transactional` wraps a use case.
- **Only the driver you use:** each one is an optional peer.

## Installation

```bash
pnpm add @turystack/nestjs-database
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @turystack/exceptions @turystack/nestjs-config @turystack/query-dsl reflect-metadata
```

Then the driver for the engine you chose, and only that one. Every driver is an
optional peer and is imported lazily, so the package's entry point loads with
neither installed:

```bash
# adapter: 'postgresql'
pnpm add drizzle-orm pg

# adapter: 'dynamodb'
pnpm add @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
```

The PostgreSQL schema builder lives at `@turystack/nestjs-database/postgresql`
rather than the root, for the same reason: everything it exports imports
`drizzle-orm` at module scope, and re-exporting it from the barrel would make
Drizzle required for a DynamoDB app.

```ts
import {
  createSchemaBuilder,
  materializeSchema,
} from '@turystack/nestjs-database/postgresql'
```

## Example

```ts
import { Injectable, Module } from '@nestjs/common'
import {
  DatabaseModule,
  defineDatabaseSchema,
  defineDatabaseTables,
  type InferDatabaseConfig,
  type InferDatabaseTables,
  InjectRepository,
  type PrefixedId,
  type Repository,
  Transactional,
} from '@turystack/nestjs-database'

const databaseSchema = defineDatabaseSchema((schema) => ({
  order: schema.table({
    order_id: schema.id('ord'),
    status: schema.text().notNull(),
  }),
}))

const tables = defineDatabaseTables(databaseSchema, { order: {} })

declare module '@turystack/nestjs-database' {
  interface DatabaseServiceRegistry
    extends InferDatabaseConfig<ReturnType<typeof databaseSchema>> {}
  interface DatabaseTableRegistry extends InferDatabaseTables<typeof tables> {}
}

@Injectable()
export class PlaceOrderUseCase {
  constructor(
    @InjectRepository('order') private readonly orderRepository: Repository<'order'>,
  ) {}

  @Transactional()
  async execute() {
    const { order_id } = await this.orderRepository.insert({ status: 'open' })

    return this.orderRepository.findById(order_id)
  }
}

@Module({
  imports: [
    DatabaseModule.register(
      {
        adapter: 'postgresql',
        postgresql: { url: process.env.DATABASE_URL! },
        schemaResolver: databaseSchema,
      },
      { tables },
    ),
  ],
  providers: [PlaceOrderUseCase],
})
export class AppModule {}
```

## Usage

```ts
@Injectable()
export class ListOrdersUseCase {
  constructor(
    @InjectRepository('order') private readonly order: Repository<'order'>,
  ) {}

  execute(organization_id: PrefixedId<'org'>, query: ListOrdersQuery) {
    return this.order.findPage({
      where: { organization_id },
      filter: { status: query.status, created_at: query.created_at },
      sort: query.sort,
      pagination: query.pagination,
      timeZone: query.tz,
    })
  }
}
```

`relatedSort` lets the list sort by a column of a to-one relation too, in the same
statement. Each entry gives a name of the API to a column of the relation:

```ts
return this.memberRepository.findPage({
  relatedSort: {
    expires_at: ({ subscription }) => subscription.expires_at,
    organization_name: ({ organization }) => organization.name,
  },
  sort: query.sort, // [{ field: 'expires_at', direction: 'asc' }]
  pagination: query.pagination, // by page or by cursor
})
```

A member with no subscription stays in the list and comes last. A to-many
relation does not compile. See [`src/DATABASE.md`](src/DATABASE.md#sorting-by-a-relation).

### A record by id

`findByIdOrThrow` reads the row that must exist and throws the error you pass,
so the not-found code stays the domain's. It takes `with`, `columns`, `reader`
and `lock: 'update'`.

```ts
const order = await this.order.findByIdOrThrow(
  input.order_id,
  () => new OrderNotFoundError(input.order_id),
  { reader: options.reader },
)
```

`findById` answers `undefined`: use it when absence is a valid answer. An id
plus another condition is `findFirstOrThrow`.

`deleteById` and `softDeleteById` return the deleted record.

### Counts and sums

`aggregate` counts, adds up, averages and finds the first and last per group, in
one statement. It replaces reading the rows with `findMany` to count or sum them
in memory, and one `count` per item of a list.

```ts
// how many conversations each organization has, the largest first
const rows = await this.conversationRepository.aggregate({
  by: ['organization_id'],
  count: true,
  max: ['last_message_at'],
  sort: [{ field: 'count', direction: 'desc' }],
  where: (fields, { inArray }) => inArray(fields.organization_id, organizationIds),
})
// [{ by: { organization_id: 'org_…' }, count: 42, max: { last_message_at: Date } }, …]

// what was paid per day, on the calendar of the business, and per origin
const days = await this.invoiceRepository.aggregate({
  by: { day: { column: 'paid_at', unit: 'day' }, origin: 'origin' },
  sum: ['total_cents'],
  timeZone: 'America/Sao_Paulo',
  where: { organization_id, status: 'paid' },
})
// [{ by: { day: '2026-01-31', origin: 'site' }, sum: { total_cents: 12900 } }, …]
```

It takes the `where`, `filter`, `search` and `reader` of `findPage`, so it counts
the rows the list shows. A group with no row is not in the answer. See
[`src/DATABASE.md`](src/DATABASE.md#aggregate).

### Ids

Every key is a prefixed id, `<prefix>_<24 base62>` (`inv_00VdDB0dsU6VR8YL7XH7stf4`),
whose first 9 characters are the creation time: the key ascending is creation
order. Declare it with `schema.id('inv')` (a `text COLLATE "C"` primary key, so
Postgres sorts it byte by byte) and a reference with `schema.idRef('org')`; the
repository makes the key on insert, refuses one of another prefix, and the
module refuses a duplicated or reserved prefix — and a `uuid` key with no
default — at boot. `generateId` is for fixtures and tests only. See
[`src/DATABASE.md`](src/DATABASE.md#ids).

```ts
billing_invoice: schema.table({
  invoice_id: schema.id('inv'),
  organization_id: schema.idRef('org').notNull(),
})

const invoice = await this.invoice.insert({ organization_id, total_cents }) // invoice.invoice_id === 'inv_…'
```

### Test rows

Every table gets an `is_test` column (`boolean not null default false`; on
DynamoDB an attribute, absent read as `false`) from the schema builder —
declaring it by hand is refused. The repository stamps it on insert and it never
changes after. Outside a test, a test row does not exist: no read returns it and
no write lands on it, by id included, in every environment. Inside one —
`runInTest` of `@turystack/nestjs-context` — everything is read and only test
rows are written. `raw` SQL filters by hand; a provider's webhook asks
`isTestRow` first. See
[`src/DATABASE.md`](src/DATABASE.md#test-rows-is_test).

### A rule over another table

Every `where` also receives `related` — the declared relations of the table,
as `some` and `none` —, `never()` and `addMinutes(column, minutes)`:

```ts
where: (fields, { addMinutes, and, lt, related }) =>
  and(
    related.organization.some(),
    related.lines.none((line, { eq }) => eq(line.returns_item, true)),
    lt(addMinutes(fields.due_at, fields.tolerance_minutes), now),
  )
```

What they cannot say stays in `sql`, with typed columns: in `where` and `orderBy`
a column of another table — or of an `alias()` — stays on the table it names.

Removed rows do not count, and the `readers` of the related table are not
applied. See [`src/DATABASE.md`](src/DATABASE.md#a-rule-over-another-table).

### Readers

A table read by more than one audience declares once, next to the schema,
which rows each kind of reader sees. The repository then ANDs the filter of
the call's `reader` into every read and every write by `where` — what a reader
cannot see never comes back, is never locked, never updated. The reader is
`Reader` from `@turystack/nestjs-context` — `operator`, `system`, `team`
(`organization_id`), `person` (`user_id`), `public` — typed here by its shape,
so this package does not depend on that one.

```ts
// packages/database — beside the schema and its materialized tables
import type { PrefixedId } from '@turystack/nestjs-database'
import { defineReaders } from '@turystack/nestjs-database'

import { billing_invoice, partner } from './database.migration.js'

export const partnerReaders = defineReaders(partner, {
  operator: () => undefined, // undefined: no filter, every row
  system: () => undefined,
  team: (fields, reader, { eq }) =>
    eq(fields.organization_id, reader.organization_id as PrefixedId<'org'>),
  // A rule over another table, through the relation the schema declares.
  public: (fields, _reader, { and, eq, related }) =>
    and(eq(fields.status, 'published'), related.members.some()),
})

export const invoiceReaders = defineReaders(billing_invoice, {
  system: () => undefined, // the scheduler that marks invoices overdue
  team: (fields, reader, { eq }) =>
    eq(fields.seller_organization_id, reader.organization_id as PrefixedId<'org'>),
  person: (fields, reader, { eq }) =>
    eq(fields.buyer_user_id, reader.user_id as PrefixedId<'usr'>),
})

// declaring is enough — the readers travel with the table; registering them
// too is optional, and puts their kinds in the repository's type
export const partnerTables = defineDatabaseTables(databaseSchema, {
  partner: { entity: PartnerEntity, readers: partnerReaders, softDelete: 'deleted_at' },
})
export const billingTables = defineDatabaseTables(databaseSchema, {
  billing_invoice: { entity: InvoiceEntity, readers: invoiceReaders },
})

// the controller builds the reader from the session; the use-case passes it on
const reader = readerFromContext(this.context.get(), 'team')
const invoice = await this.getInvoice.execute({ invoice_id }, { reader })

// inside the use-case — another organization's invoice is simply not found
return this.invoice.findByIdOrThrow(input.invoice_id, InvoiceNotFound, {
  reader: options.reader,
})

// a consumer or a scheduler reads as the system, said out loud
await this.invoice.updateMany({
  data: { status: 'overdue' },
  reader: systemReader(), // from @turystack/nestjs-context
  where: (fields, { lt }) => lt(fields.due_at, now),
})
```

- **Where it applies:** `findFirst*`, `findMany`, `findById*`, `findManyByIds`,
  `count`, `exists`, `countBy`, `aggregate`, `findPage` (before the cursor: a page never
  ends on, nor counts, a row outside), the lock of `lock: 'update'`, every
  relation of `with` whose table declares readers (same reader; a `one`
  relation the reader cannot see comes back `null`, even on a `NOT NULL`
  key),
  `updateMany`, `deleteMany`, `softDeleteMany`, `purgeMany`, the writes by
  key (`updateById`, `update(entity)`, `deleteById`, `deleteManyByIds`,
  `softDeleteById`, `restoreById`, `purgeById` — another tenant's row is not
  found) and `upsert`/`upsertMany` (a conflict with a row the reader cannot
  see updates nothing and fails). The call's own `where` — callback or
  object — keeps working, ANDed; so do soft delete and i18n fields.
- **Refused, never degraded:** a table with readers refuses a call without a
  `reader`, a kind it does not declare, and a malformed reader. A table
  without readers runs as before and **refuses** a `reader` — it would filter
  nothing and look safe. A write's `where` of nothing stays refused; the
  reader narrows it, never replaces it.
- **Refused instead of unfiltered:** a `with` into a table with readers when
  the call has no reader or for a kind that table does not declare (checked
  before a write writes); `query()`/`raw()` and `extras` on a table with
  readers, unless the call passes `unscoped: true`; a register that passes
  readers other than the declared ones, at boot. DynamoDB tables declare no
  readers — a `reader` there is refused.
- **Readers travel with the table:** `defineReaders` is enough. A register
  that does not name the table still reads it — and every relation into it —
  by the declared readers. The one limit: a declaration in a module the
  process never imported.
- **Writes check what they wrote:** `insert`/`insertMany`/`upsert` take the
  `reader` (required on a table with readers; a seed says
  `{ unscoped: true }`); a written row the reader could not read is undone
  (`WITH CHECK`). `deleteManyByIds` with a reader is all or nothing.
- **Reserved:** names starting with `__reader`, for a column or an extra.
- **A root without readers** takes a `reader` only alongside `with`: it
  filters the relations, never the root.
- **Only the declared kinds:** `readerFromContext(context, 'team')` is typed
  `ReaderOf<'team'>`, so a table declares only the kinds it reads by.
  `systemReader()` and `readerSchema` never go in a controller.
- **A subquery over the table itself** takes an alias, or it names the outer
  row — see [`src/DATABASE.md`](src/DATABASE.md#readers).

The full contract is in [`src/DATABASE.md`](src/DATABASE.md#readers).

### Advisory locks

For what has no row to lock yet — the next number of a sequence, the first
booking of a slot — `@turystack/nestjs-database/postgresql` exports
`advisoryLock(...keys)` and `tryAdvisoryLock(...keys)`:

```ts
import { advisoryLock, tryAdvisoryLock } from '@turystack/nestjs-database/postgresql'

@Transactional()
async execute(input: BookSlotInput) {
  // pg_advisory_xact_lock(hashtextextended('12:custody_slot<n>:<slot_id>', 0)):
  // the next transaction on this slot waits here until this one ends
  await advisoryLock('custody_slot', input.slot_id)
}

@Transactional()
async run(organizationId: string) {
  // pg_try_advisory_xact_lock: false at once when another run holds it
  if (!(await tryAdvisoryLock('payout_run', organizationId))) return
}
```

Transaction-level only (`_xact_`): released with the transaction, never by
hand, and safe behind PgBouncer in transaction mode. Refused outside a
transaction, like `lock: 'update'`. One or two string keys, length-prefixed
and hashed to 64 bits (`hashtextextended`, PostgreSQL 11+). A collision is
negligible but not impossible: `advisoryLock` would serialize more than
needed, `tryAdvisoryLock` would answer a false "held". See
[`src/DATABASE.md`](src/DATABASE.md#advisory-lock).

### Seeds

A seed runs on every release. `SeedService.applyOnce` runs it only when its
content changed, so what people edited since stays:

```ts
await this.seedService.applyOnce('platform_plan:provider', plan, () =>
  this.writePlan(plan),
)
```

It needs the `applied_seed` table: spread `seedTables(schema)` into the schema.
See [`src/DATABASE.md`](src/DATABASE.md#seeds-that-apply-once).

### Migrations

The package ships one command, `turystack-database`, with one migration per
engine:

```bash
turystack-database postgres              # apply the generated SQL files the database lacks
turystack-database dynamodb [--dry-run]  # bring the DynamoDB tables to their definitions
```

The first does what `drizzle-kit migrate` does, over the same journal table;
the second creates what is missing, updates in place what loses nothing and
refuses the rest. See [`src/DATABASE.md`](src/DATABASE.md#migrations).

### Specs

`@turystack/nestjs-database/testing` gives a product's specs `fakeRepository`
and `readQuery`. It needs `vitest` (an optional peer); the root never loads it.

```ts
import { fakeRepository, readQuery } from '@turystack/nestjs-database/testing'
```

A library that ships tables and no migration creates them in its own suite with
`schemaStatements(databaseSchema)`, from the same entry: the statements in
order, or an error on what it cannot write.

The full contract — registration, entities, soft delete, the repository
methods per engine — is in [`src/DATABASE.md`](src/DATABASE.md).

## Architecture

`defineDatabaseTables` and `defineDatabaseRelations` also record their schema
for the project's architecture document. `@turystack/nestjs-database/architecture`
materializes it when asked — never at boot — into a summary per PostgreSQL
table: its SQL name, its columns (name, SQL type, nullable), its primary key,
the entity and soft-delete column it is registered with, and the relations
(`one`/`many`, to which table). The data modelling pages stay the detail.

```ts
import { describeArchitecture } from '@turystack/nestjs-database/architecture'

describeArchitecture() // [{ section: 'database', items: [{ id: 'order', columns: […], relations: […] }] }]
```

Only what the app imports when it boots is recorded: a declaration no module
imports never runs, and stays out. The entry point needs `drizzle-orm`, as
`/postgresql` does; DynamoDB tables are not described. The record lives on
`globalThis` (`Symbol.for('@turystack/nestjs-database:architecture')`).

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-database**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-database/blob/main/LICENSE) © Turystack
