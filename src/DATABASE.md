# Database

A typed database module for NestJS: define the schema once, inject one fully-typed repository per table with `@InjectRepository('order')`, plus a `@Transactional` decorator. PostgreSQL (Drizzle) and DynamoDB are the built-in adapters.

## The idea

The **app** (API or lambda handler) registers `DatabaseModule.register()` once at the root — it owns the connection. The **database package** owns the schema and the typing: it defines the tables and augments `DatabaseServiceRegistry`. Each **domain** registers the entity of the tables it owns, and its use-cases inject those tables' repositories by name — no module imports, no connection knowledge, and every table a class writes is named in its constructor. (Which domain may name which table is the item-02 gate's job, not the module's.) The `declare module` augmentations are global in TypeScript, so the typing works in any file of the monorepo regardless of who registered the module.

## Setup

### 1. `@repo/database` — schema + typing (single source of truth)

```ts
// packages/database/src/database.schema.ts
import {
  defineDatabaseRelations,
  defineDatabaseSchema,
  type InferDatabaseConfig,
} from '@turystack/nestjs-database'

export const databaseSchema = defineDatabaseSchema((schema) => ({
  order: schema.table({
    deleted_at: schema.timestamp(),
    order_id: schema.id('ord'),
    status: schema.text().notNull(),
  }),
  order_item: schema.table(
    {
      order_id: schema.idRef('ord').notNull(),
      order_item_id: schema.id('ori'),
      sku: schema.text().notNull(),
    },
    (table, tables) => [
      schema.foreignKey({
        columns: [table.order_id],
        foreignColumns: [tables.order.order_id],
        name: 'order_item_order_fk',
      }),
    ],
  ),
}))

export const databaseRelations = defineDatabaseRelations(
  databaseSchema,
  (tables, { relations }) => ({
    orderRelations: relations(tables.order, ({ many }) => ({
      items: many(tables.order_item),
    })),
  }),
)

declare module '@turystack/nestjs-database' {
  interface DatabaseServiceRegistry
    extends InferDatabaseConfig<
      ReturnType<typeof databaseSchema>,
      ReturnType<typeof databaseRelations>
    > {}
}
```

### 2. Domain — its tables' entity and soft delete

```ts
// domains/order/src/database.tables.ts
import {
  defineDatabaseTables,
  type InferDatabaseTables,
} from '@turystack/nestjs-database'
import { databaseSchema } from '@repo/database'

export const orderTables = defineDatabaseTables(databaseSchema, {
  order: { entity: OrderEntity, softDelete: 'deleted_at' },
  order_item: { entity: OrderItemEntity },
})

declare module '@turystack/nestjs-database' {
  interface DatabaseTableRegistry extends InferDatabaseTables<typeof orderTables> {}
}
```

Table names are singular `snake_case` (modeling `TAB-5`), and the field a repository is injected into carries the table's name. Reads and writes hydrate with `new OrderEntity(row)` — the constructor is the mapping. The relations a `with` asks for ride on the entity they belong to, at every depth and in one statement: `with: { items: { with: { product: true } } }` reads as `Order & { items: (OrderItem & { product: Product | null })[] }`. A relation that picks `columns` stays a plain row, and one named like a member of the entity is refused. A table without an entity (a pivot, a log) is allowed and returns the row. Each domain augments `DatabaseTableRegistry` for its own tables; the declarations merge.

A `one` relation reads as nullable: the key may be null, or the call's reader may not see the row. When the row always has it, say so and read it as never null, at any depth:

```ts
const invoices = await this.invoiceRepository.findMany({
  with: { buyer: { required: true, columns: { name: true } } },
})
invoices[0].buyer.name // no `?`, no helper
```

A read that finds a row without it fails with `DatabaseRelationMissingError` (a plain `Error`, `table` and `relation` on it): broken data, never a blank name on a screen. A list (`many`) takes no `required`: empty is an answer.

### 3. App root — connection, once

```ts
// apps/api/src/app.module.ts
@Module({
  imports: [
    ConfigModule.register({ schema: configSchema }),
    DatabaseModule.register(
      (config) => ({
        adapter: 'postgresql',
        postgresql: { url: config.get('DATABASE_URL') },
        relationsResolver: databaseRelations,
        schemaResolver: databaseSchema,
      }),
      { tables: { ...orderTables, ...productTables } },
    ),
  ],
})
export class AppModule {}
```

The module is global. Once a domain augments `DatabaseTableRegistry`, the second argument is required and typed by it: leaving out a registered table does not compile.

Closing the application (`app.close()`, a testing module's `close()`) closes its connection once, after every other provider's `onModuleDestroy`: PostgreSQL ends the `pg` pool, DynamoDB destroys the `DynamoDBClient` under the document client (whose own `destroy()` does nothing). A second close is a no-op. The engine also leaves the registry `@Transactional` reads: each provider runs its transactions on its own application's engine, bound when the application initialises, so a process with several applications — a test suite, a worker beside an API — never sends one to another's connection, nor to a closed one.

### 4. Use-case — the tables it names

```ts
import { Injectable } from '@nestjs/common'
import {
  InjectRepository,
  type PrefixedId,
  type Repository,
  Transactional,
} from '@turystack/nestjs-database'

@Injectable()
export class CancelOrderUseCase {
  constructor(
    @InjectRepository('order') private readonly order: Repository<'order'>,
  ) {}

  @Transactional()
  async execute(order_id: PrefixedId<'ord'>) {
    const order = await this.order.findByIdOrThrow(order_id, () => new OrderNotFound(order_id))

    order.cancel()

    const dirty = order.isDirty()

    if (!dirty) {
      return order
    }

    return this.order.update(order)
  }
}
```

`Repository<'order'>` is derived from the schema and the registration — never written by hand. In a unit test, provide a fake under `getRepositoryToken('order')`.

## Ids

Every table's key is a prefixed id, Stripe style, and the repository makes it.

```
inv_00VdDB0dsU6VR8YL7XH7stf4
└┬┘ └───┬───┘└──────┬──────┘
prefix  time     random
```

- **Format** — `<prefix>_<body>`. The prefix is 2 to 4 lowercase letters, one per table (`inv`, `usr`), so an id says what it points at before anything is looked up. The body is 24 base62 characters (`0-9A-Za-z`, in ASCII order): the first 9 are the milliseconds since the epoch, zero padded, the last 15 are random (~89 bits from the platform's cryptographic generator).
- **Sort** — two ids compare as strings the way their creation instants compare, so the key ascending is creation order: a page with no sort, a cursor's tie-breaker, `ORDER BY` the key. Within one millisecond the order is the random part's — sortable by time, not monotonic; uniqueness never rests on order.
- **Collation** — the column is `text COLLATE "C"`: byte order, the order the ids are written to sort in. A database's default collation (`en_US.UTF-8`) folds case first and would put `a` before `B`, scrambling the order of the keys and of every page sorted by them. `schema.id` and `schema.idRef` carry the collation into the DDL drizzle-kit emits; a hand-written migration writes it too: `"invoice_id" text COLLATE "C" PRIMARY KEY NOT NULL`, and every foreign key `text COLLATE "C"`.

```ts
export const databaseSchema = defineDatabaseSchema((schema) => ({
  iam_organization: schema.table({
    organization_id: schema.id('org'),
  }),
  billing_invoice: schema.table(
    {
      invoice_id: schema.id('inv'),
      organization_id: schema.idRef('org').notNull(),
      total_cents: schema.integer().notNull(),
    },
    (table, tables) => [
      schema.foreignKey({
        columns: [table.organization_id],
        foreignColumns: [tables.iam_organization.organization_id],
        name: 'billing_invoice_organization_fk',
      }),
    ],
  ),
}))
```

- **`schema.id(prefix)`** is the table's own key — primary key and not null by itself, typed `PrefixedId<'inv'>`. **`schema.idRef(prefix)`** holds another table's id, typed `PrefixedId<'org'>`, nullable until `.notNull()`; the constraint itself is still `schema.foreignKey` in the table's callback. Handing a `usr_` id to an `org_` column, or to `findById` of another table, does not compile.
- **Generated on insert** — `insert`, `insertMany`, `upsert` and `upsertMany` make the key a row leaves out. The project never makes one by hand: `invoiceRepository.insert({ organization_id, total_cents })` answers `invoice_id: 'inv_…'`. `generateId(prefix)` exists for what has no row yet — a fixture, a mock, a test.
- **A provided key** — an import, a fixture, an upsert of a known row — is kept when it is a well-formed id of the table's prefix. Another table's id or a malformed one is refused before the statement: `insert on "billing_invoice" got "usr_…" as "invoice_id", which is not an id of prefix "inv" — leave it out and the repository makes one`.
- **In the entity schema** — `PrefixedIdSchema('inv')` of `@turystack/fields` validates the id at the API edge and types it `PrefixedId<'inv'>`; another table's well-formed id is `wrong_id_prefix`, a malformed one `invalid_id`. Its JSON Schema is `{ type: 'string', pattern: '^inv_[0-9A-Za-z]{24}$' }`, so a generated client checks the prefix too.

```ts
export const InvoiceSchema = z.object({
  invoice_id: PrefixedIdSchema('inv'),
  organization_id: PrefixedIdSchema('org'),
})
```

**Refused at boot.** The schema is checked when it is materialized, and the module does not start on any of these:

- a prefix that is not 2 to 4 lowercase letters (`schema.id('A1')`, `'i'`, `'abcde'`);
- two tables with the same prefix — the error names both;
- a reserved prefix on a table other than its owner;
- an `idRef` to a prefix no table of the schema owns, and that is not reserved — a typo would otherwise accept the ids of nothing;
- a single `uuid` key with no default: nothing fills it any more — declare it as `schema.id('<prefix>')`;
- a default on `schema.id` (`.default()`, `.$defaultFn()`): the repository would leave the key to it, and it would write whatever it makes;
- `schema.id` beside another key column, or inside a composite `schema.primaryKey` — it is the whole key; a join table keys on `schema.idRef` columns;
- `.array()` on an id column: Postgres cannot write `text COLLATE "C"[]`, and a list of ids is a join table (`REL-2`).

**Reserved prefixes** (`RESERVED_ID_PREFIXES`) belong to a library's own table, so `obx_…` means an outbox row in every project: `obx` — `outbox_event` (`@turystack/nestjs-events`), `tre` — `test_run_entry` (`@turystack/nestjs-testing`), `idk` — `idempotency_record` (`@turystack/nestjs-idempotency`, held for the table it will need), `ntf` — `notification`, `ntd` — `notification_delivery`, `ntp` — `notification_preference`, `npd` — `notification_push_device` (`@turystack/nestjs-notifications`). A project's `idRef('obx')` is accepted.

**A key built with `schema.idRef`** — a 1:1 extension keyed by its parent's id (`user_profile.user_id`) — is the caller's, like a natural key, and held to the parent's prefix on insert. An update that rewrites a key (`updateById(id, { invoice_id })`) is held to the key's prefix too.

**What the repository does not see.** A raw statement — `DatabaseService`'s client, `repository.query`, a migration — makes no id and checks none: it writes `generateId(prefix)` itself (the outbox and the test-run ledger do). An `upsert` whose `target` is the key, with the key left out, makes a new id and so never conflicts: an upsert by key names the key.

**Other keys** are left as they are. A natural key — a `text` key not built with `schema.id`, with no default (`oauth_store_record.key`, `test_run.run_id`) — is the caller's: an insert without it throws (`a key that is not schema.id('<prefix>') and has no default is a natural key, written by the caller`). A key with a database default (`serial`, `uuid().defaultRandom()`) is the database's. A composite key (`schema.primaryKey` in the table's callback) passes the boot checks as it is.

**DynamoDB** has the same pair: `t.id('inv')` is the table's own id — it must be the partition or the sort key, and a table declares one — made on `insert`, `insertMany` and `upsert` when the item leaves it out, and refused when the item carries one of another prefix. `t.idRef('org')` holds another table's id (`.optional()` when it may be absent). The prefixes follow the same boot checks — format, one table per prefix, reserved prefixes — except one: a DynamoDB `t.idRef` may name a prefix no DynamoDB table owns, because its tables mostly hold ids of the PostgreSQL tables (`organization_id: t.idRef('org')`), which its schema cannot see. `t.id` has no `.optional()`: a key is never absent. The write types leave the own id optional.

**Moving a schema off uuid keys.** drizzle-kit writes one `ALTER COLUMN … SET DATA TYPE text COLLATE "C"` per column, and Postgres refuses the first while a foreign key still joins a `uuid` to a `text` (`foreign key constraint … cannot be implemented`). The migration is hand-edited into one transaction: drop the foreign keys, alter every key and foreign key column, then decide what the existing values become — either new ids (a mapping table from each uuid to `generateId(prefix, { now })`, the uuidv7's own instant kept so the order survives, applied to the key and every column pointing at it) or an environment that is reset. Rows that keep a uuid are refused by the repository (a provided key must be an id of the prefix) and by `findPage` cursors (`not an id of prefix`), so no uuid stays behind. Recreate the foreign keys last. `drizzle-kit push` is not for these columns: its introspection reads no collation and would emit the `ALTER` on every run — use `generate` + `migrate`.

## Repositories

Every read and every write by `where` also takes `reader` — required on a table that declares readers, refused on one that does not ([Readers](#readers)).

| Method | Notes |
|---|---|
| `findByIdOrThrow(id, error, { columns?, with?, lock? })` | The row that must exist; `error` is an `Error` or a factory, so the code stays the domain's |
| `findById(id, { columns?, with?, lock? })` | By primary key, when `undefined` is an answer — never followed by a hand-written throw |
| `findFirst(config)` / `findFirstOrThrow(config, error)` | Drizzle relational config — `where`, `with`, `orderBy`; `lock: 'update'` ([Row lock](#row-lock)) |
| `findMany(config?)` / `findManyByIds(ids)` | Plus `limit`, `offset`, `lock: 'update'`. Order of `findManyByIds` is not guaranteed |
| `count({ where? })` / `exists({ where })` | Aggregates |
| `insert(data, { returning?, with? })` | Makes the `schema.id` key the row leaves out (see [Ids](#ids)); `RecordNotCreatedError` when nothing returns |
| `insertMany(data[], { chunkSize?, returning? })` | Chunks under the 65 535 bind-parameter limit by default |
| `update(entity, { touch? })` | Writes back an entity this repository loaded — only its dirty fields; nothing dirty, nothing written. See [Writing an entity back](#writing-an-entity-back) |
| `updateById(id, data, { returning?, with? })` | `RecordNotFoundError` when no row |
| `updateMany({ where, data, returning? })` | `where` required — a callback or a raw `SQL` |
| `upsert({ data, target, set?, targetWhere?, where?, returning?, with? })` | `INSERT … ON CONFLICT DO UPDATE`; `set` defaults to `data` minus the key and target; `targetWhere` names a partial unique index |
| `upsertMany({ data[], target, set?, targetWhere?, where?, returning? })` | `upsert` for many rows, in one statement — see below |
| `findPage({ where?, with?, filter?, search?, sort?, relatedSort?, pagination, timeZone?, now? })` | query-dsl in, query-dsl `PaginatedResponse` out — see below |
| `countBy({ by, where?, filter?, search?, timeZone?, now? })` | A list's slice counts in one `GROUP BY` → `{ total, by }`, every value a key — see below |
| `aggregate({ by?, count?, sum?, avg?, min?, max?, sort?, limit?, where?, filter?, search?, timeZone?, now? })` | Counts, sums, averages and extremes per group, in one statement — see [below](#aggregate) |
| `deleteById(id)` / `deleteMany({ where })` / `deleteManyByIds(ids)` | Tables **without** soft delete only |
| `softDeleteById(id)` / `softDeleteMany({ where })` / `restoreById(id)` | Tables **with** soft delete only |
| `purgeById(id)` / `purgeMany({ where })` | Physical removal on a soft-delete table; returns the count |
| `query()` / `query((columns) => fields)` | Drizzle select, already `from(<this table>)`, on the current transaction |
| ``raw(sql`…`)`` / `toEntity(row)` | SQL on the current transaction; hydrate what `query`/`raw` returned |

**`undefined` is skipped.** In every write — `insert`, `insertMany`, both
upserts, both updates, on Postgres and DynamoDB — a key whose value is
`undefined` is not written: the column keeps its value on an update and takes
its default on an insert. `null` is a value and clears the column. So an
optional input passes straight through, never key by key:

```ts
// ✅
return this.userRepository.updateById(input.user_id, {
  locale: input.locale,
  name: input.name,
})

// ❌ the key built around undefined by hand
return this.userRepository.updateById(input.user_id, {
  ...(input.name === undefined ? {} : { name: input.name }),
})
```

An update whose every key is `undefined` writes nothing and answers the rows
it would have reached, as they are.

Whole rows come back as the entity — related rows loaded with `with` too, by their own table's registration. `returning` or `columns` picking a subset keeps the partial row. `query` and `raw` return rows and add no soft-delete filter.

### Writing an entity back

Every entity a read or a write hands out carries a snapshot of the row it came
from, when its class extends `TrackedEntity` (`@turystack/entity`); any other
entity is handed out as before and pays no copy. The entity's edit methods only
assign fields; `update(entity)` writes what changed:

- **Only dirty fields.** A field compares to its loaded value by content — a
  `Date` by instant, a list or a json object at every depth, `null` the same as
  `undefined`; a field cleared to `undefined` is written `null`. Types are not
  coerced: a `numeric` read as `'10.50'` and set to `'10.5'` is a change —
  assign the form the column reads back. Nothing dirty:
  no statement, no `updated_at` bump, the entity back as it is. `touch: true`
  writes the version anyway — an aggregate changed through another table.
- **Optimistic, on `updated_at`.** The write is conditioned on the
  `updated_at` the entity was loaded with, to the millisecond. A row another
  write changed since is refused with `DatabaseStaleRecordError` (409,
  `database.stale_record`) and nothing is written, so `changes().before` is
  always what the row held. A column read in `string` mode is compared as the
  stored text. A table without `updated_at`, or an entity that does not carry
  it, cannot be checked and is last-writer-wins on its dirty fields.
- **Refusals.** The key or `updated_at` changed on the entity, a dirty field
  that is not a column, an entity of another table, or one no repository
  loaded — built with `new`, rebuilt by superjson (its state is unknown).
  A removed or missing row is `RecordNotFoundError`.
- **Same instance back**, refreshed from the written row (`updated_at`,
  `updated_by`, anything the database rewrote), with a fresh snapshot.
  Take `changes()` **before** the call. Only columns are refreshed: a relation
  the read carried keeps the rows it was read with — read again when the
  answer shows one the edit changed.

### `updated_at` is the repository's

On a table that declares `updated_at`, the repository stamps it on every write
and no caller does:

- **Insert** — the database clock rounded **up** to the millisecond, never
  before a `created_at` defaulting to `now()`, unless the insert passes a
  value (an import keeps its history).
- **Every update** — `updateById`, `updateMany`, `update(entity)`, an upsert's
  conflict set, soft delete and restore:
  `date_trunc('milliseconds', greatest(clock_timestamp(), updated_at + 1 ms))`.
  Postgres evaluates it on the locked row, so the value is strictly increasing
  per row even under concurrent writes, and exactly the millisecond the
  returned `Date` holds — `(id, updated_at)` names one write, which is what an
  event identifier is built from. A `timestamp` without zone takes the clock in
  UTC, as Drizzle reads it.
- **Refused on an update.** An `updated_at` in an update's data or an upsert's
  `set` throws; an upsert's default `set` leaves it out. A set that writes
  nothing (every key `undefined`) stamps nothing.

A `BEFORE UPDATE` trigger applying the same rule is harmless next to it: the
trigger's value wins and is still strictly increasing. A table whose
`updated_at` is stored below the millisecond (`precision` 0–2) is refused when
its repository is built: Postgres would round two writes into one value.

### upsertMany

One `INSERT … VALUES (…), (…) ON CONFLICT DO UPDATE` per call, so the rows land together or not at all.

- **Default `set`.** Each conflicting row takes its own values (`excluded.*`), minus the key, the target and the soft-delete column. Every row must then carry the same columns, or the call is refused: a column one row left out would reset the existing row to its default. With `set`, rows may differ.
- **Dedupe first.** Two rows with the same target are refused before the query, naming their positions, never their values. Postgres would refuse them anyway ("cannot affect row a second time"), and still does for keys only it sees as equal.
- **Nulls and left-out targets.** A null in the target passes, since a unique index keeps nulls apart — unless the target is a unique constraint or column declared `NULLS NOT DISTINCT`, where two nulls are the same key and are refused. Drizzle cannot declare that on an index; such an index made by hand is left to Postgres's error. A row that leaves a target column out is refused, because its default may repeat — except the primary key, whose default is a new key per row.
- **No chunking.** The parameters are counted on the built statement — every row's values (the stamped `is_test` among them), the set, `where`, `targetWhere`, the stamped `updated_by`. Past 65 535 the call is refused with this package's error, before it runs, never split: splitting would break the all-or-nothing and let a repeated key through. Split the rows yourself; each call is its own statement.
- **Skipped rows fail the call.** A conflict with a removed row, or one outside `where`, updates nothing. The call then throws `RecordNotCreatedError` and rolls the statement back — in a savepoint when a transaction is in flight.
- An empty `data` returns `[]` without a query. `created_by` is stamped on every row, `updated_by` on the set. There is no `with`, and the order of the result is not guaranteed: match it by key.

### Upserts on a tenant-scoped table

The repository does not know which column scopes a row. Without `set`, an upsert — `upsert` or `upsertMany` — updates every column of `data` but the key and the target, `organization_id` included. When the target is not unique per tenant (a global email, an external id), a conflict lands on another tenant's row and moves it into this one. Pass the scope as `where`:

```ts
await this.contact.upsertMany({
  data: rows,
  target: ['external_id'],
  where: (fields, { eq }) => eq(fields.organization_id, organizationId),
})
```

A conflict outside the scope then updates nothing and fails the call (`RecordNotCreatedError`; for `upsertMany` nothing is written). Putting the scope column in the target, with a unique index to match, does the same.

### Soft delete

On a table registered with `softDelete`, every read adds `deleted_at IS NULL`; `{ withDeleted: true }` opts out. Relations loaded through `with`: a `many` relation is a list and drops removed rows (unless `withDeleted`); a `one` relation always reads the row it points at, removed or not, because the record that references it still does — a product of a removed organization still names it. The filter is for what a read finds (the root and every list), not for what a found row points at; a removed root is still not found (`findById` → `undefined`, a 404 upstream). A `one` relation comes back `null` only on a nullable key or when the call's reader cannot see the row. Updates — `upsert` and `upsertMany` included — only reach live rows, and the soft-delete column is not part of their data type; restore first. `deleteById`/`deleteMany`/`deleteManyByIds` are absent from the type, so a physical delete is `purge*` or a compile error.

### A rule over another table

Every `where` callback — the reads, `count`, `exists`, `countBy`, `aggregate`, `findPage`, the writes by `where`, the `where` of an upsert and of a `many` relation in `with`, and the filters of [readers](#readers) — receives Drizzle's operators plus `related`, `never` and `addMinutes`.

`related` decides whether a row comes in by the rows of a table it has a relation to:

```ts
await this.invoiceLineRepository.findMany({
  where: (fields, { and, eq, related }) =>
    and(
      eq(fields.buyer_id, input.buyer_id),
      related.invoice.some((invoice, { eq }) => eq(invoice.status, 'paid')),
      related.organization.some(), // there is one, and it was not removed
      related.refund_request_lines.none((line, { and, eq, related }) => // the operators of the inner table
        and(
          eq(line.returns_item, true),
          related.refund_request.some((request, { eq }) => eq(request.status, 'refunded')),
        ),
      ),
    ),
})
```

- `some` is `exists (select 1 from <table> as <alias> where <the relation's join> and <condition>)`, `none` is `not exists (…)`. The plan is the one of the same `exists` written by hand, the rows are never multiplied, and a page and its count agree.
- The relations are the declared ones, `one` or `many`, by any number of fields and by `relationName`. An unknown relation, a wrong column or a value of the wrong type does not compile; a relation the client cannot resolve throws.
- **Fields of a level around it** are used as they are — each level has its own alias, the same table included:

```ts
// no payout was paid after this one failed
related.seller.none((_seller, { related }) =>
  related.payouts.some((after, { and, eq, gt }) =>
    and(eq(after.status, 'paid'), gt(after.created_at, fields.created_at)),
  ),
)
```

- **No condition**: a callback left out, or one that returns `undefined`, asks only whether a row exists.
- **A null key** has no related row: `some` leaves the row out, `none` keeps it.
- **Removed rows do not count**, in `some` or in `none`, at any level, in a `one` relation too — unlike `with`, which reads the row a `one` points at. `related.lines.some(undefined, { withDeleted: true })` counts them, for that relation alone: neither the levels inside it nor the read's own `withDeleted` carry over.
- **The `readers` of the related table are not applied.** `related` answers whether the row comes in and returns nothing of the other table, so the call needs no reader for it — but whether a row matched can tell the caller something about a row it cannot read. When that matters, write the scope in the callback.
- An i18n field of the related table is its column in the reader's locale, as in any `where`. Outside a test, its test rows do not count either, in `some` or in `none` — see [Test rows](#test-rows-is_test).
- `targetWhere` (the predicate of a partial index) takes Drizzle's operators alone: Postgres accepts no subquery there. DynamoDB has none of this.

`never()` is the condition no row meets, for the branch that must match nothing; `not(never())` matches every row, and inside an `or` it adds nothing. A write whose `where` is `never()` runs and reaches no row.

```ts
followerId === null ? never() : eq(fields.user_id, followerId)
```

`addMinutes(column, minutes)` moves a timestamp by a number, or by a numeric column of the row, for a comparison with a `Date` or another column — which is encoded as the column encodes it. It chains. **Null minutes count as 0**; a null date stays null and matches nothing. A `date` column has no time and is refused.

```ts
lt(addMinutes(fields.due_at, fields.return_tolerance_minutes), now)
gt(addMinutes(addMinutes(fields.starts_at, fields.duration_minutes), 24 * 60), now)
```

An index on the column does not serve the moved date: keep another condition that narrows the rows.

### findPage

```ts
return this.order.findPage({
  where: { organization_id: profile.organization_id }, // scope, never from the query
  filter: { status: query.status, total_cents: query.amount, created_at: query.created_at },
  search: query.search && { ...query.search, fields: query.search.fields.map((field) => COLUMN[field]) },
  sort: query.sort.map((term) => ({ ...term, field: COLUMN[term.field] })), // COLUMN: API name → column, as `amount` → `total_cents`
  pagination: query.pagination,
  timeZone: query.tz,
})
```

- `where` as an object ANDs column equalities; `null` is `IS NULL`. An `undefined` value throws naming the column — dropping it would widen the scope.
- `filter` is keyed by column, each value typed by its column: `Range`/`MoneyRange` on numbers (`integer`, `numeric`, `bigint`), `DateRange` on timestamps (resolved with `now` and `timeZone`, default `UTC`), `List`/`Ids` on text and uuid, `Tags` on text arrays (`&&`, `@>`, `NOT &&`), `boolean` on booleans, `empty`/`present` on any. `not_in` and tags `none` keep rows with no value. A `date` column takes no `DateRange`.
- `search` finds its term in any of the text columns, ignoring case and accents, always: `joao` finds `João` and `João` finds `joao`. Everything in the term is literal, `%`, `_` and `\` included. See [Search](#search).
- A list whose searched columns live in **another table** builds the same condition with `searchCondition(columns, search)` (`/postgresql`), inside an `exists` or a joined `query()`; `matchesTerm(value, term, mode)` is its rule for one value.
- `search.matchingValues` (`{ key: ['owner'] }`) ORs `column IN (values)` beside the term: the values the caller already resolved the term to — a shipped record's key whose words only the client holds, said in the reader's language. An empty list adds nothing; an unknown column throws like any other.
- `sort` takes columns with an order (not JSON, not arrays) and gets the primary key appended as the last tie-breaker; no sort means the key ascending (a `schema.id` key: creation order, see [Ids](#ids)). NULLs sort last. A column of another table goes through `relatedSort`, [below](#sorting-by-a-relation).
- **page**: `limit`/`offset` plus a `count(*)` of the same predicate → `{ limit, page, total_items, total_pages, mode: 'page' }`.
- **cursor**: keyset over the sort plus the key, one row past the page for `has_more`; `previous` walks back. Meta `{ limit, has_more, next_cursor?, previous_cursor?, mode: 'cursor' }`; `has_more` means a next page exists. The cursor is base64url JSON `{ version: 1, table, signature: "field:dir,…", values: [values] }` of the boundary row's sort values. A `date` or `timestamp`, in either mode, travels as `to_char` text: ISO, microseconds kept, a `timestamptz` in UTC, the same under any session `DateStyle` or `TimeZone`. On the way back it is checked against the table, the sort and each column's type (an id of the column's prefix, uuid, integer range, numeric, enum, date, timestamp — an id key is `text` and travels as a string); a value that still reaches the database and is refused (SQLSTATE class 22) is the same `BadRequestError` with code `database.invalid_cursor`; a cursor issued for another sort is `database.cursor_sort_mismatch`. Not signed: forging one only moves the boundary inside the same scope and filters.
- **a cursor never exceeds query-dsl's `maxCursorLength`** (4096, imported from `@turystack/query-dsl`), so every cursor `findPage` issues passes `CursorPaginationSchema`. A text sort value has no length bound: when the value cursor — with room for a later `inclusive: 1` — would pass the cap, it becomes a reference cursor `{ version: 1, table, signature, reference: key }` that names the boundary row by its primary key alone. On the way back the row's sort values are read by that key under the same `where` scope and soft-delete rule as the page (`withDeleted` included; `filter` and `search` are not applied, as a value cursor ignores them too), then the read continues exactly like a value cursor. A reference follows its row: if the row's sort value changed, the walk resumes from where the row is now. That is the trade-off for a bounded cursor: edited between pages, a row moved back serves the rows between again, and one moved forward skips them. A value cursor keeps the old values and does neither.
- **`database.cursor_expired`** — a `BadRequestError` with that `code` — answers a reference cursor whose row is gone: deleted, soft deleted (without `withDeleted`), or outside the `where` scope. All three get the same message, so a key from another tenant reveals nothing, not even that the row exists. The client restarts from the first page. A value cursor never expires. A key or sort signature too long even for a reference cursor throws at issue time, never handing out a cursor the API would refuse.
- **an empty cursor page** — the rows past its boundary were removed since — hands back the other way a cursor marked `inclusive: 1`, which includes its boundary row, so turning around returns exactly the page the caller came from, and says that page is the end on that side.
- Every column a call names — scope, filter, search or sort — is checked before any statement starts; an unknown one throws `[TableRepository] <purpose> names "x", which is not a column of this table`.

#### Sorting by a relation

`relatedSort` declares the names `sort` may use for a column of a **to-one** relation of the table:

```ts
return this.invoiceRepository.findPage({
  where: { status: 'open' },
  with: { organization: true },
  relatedSort: {
    organization_name: ({ organization }) => organization.name,
  },
  sort: query.sort, // 'organization_name', or any column of the invoice
  pagination: query.pagination,
})
```

- The value is read by a subquery over the relation's join, in the page's own statement: no row is multiplied or lost, `total_items` is the same, and the relation does not have to be in `with`.
- The callback picks from the declared relations. A to-many relation, a JSON or array column, a string, or a name in `sort` that `relatedSort` does not declare does not compile, and is refused before any statement. One level: the relation of a relation is not offered.
- A name that is also a column of the table means the related one. Declaring names costs nothing until `sort` uses one.
- **No value is NULL, and NULLs sort last**: a null key, no related row, or a related row the call may not see. That is a removed one (unless the call has `withDeleted`), a test one outside a test, and one hidden from the call's reader. The row being listed stays. Unlike `with`, which still reads the removed row a `one` points at.
- **Readers**: a related table that declares them needs the call's `reader`, of a kind it declares, as in `with`. A table without readers takes the `reader` for its `relatedSort` alone.
- **Cursor**: the related value travels in it like any other sort value, and the signature names it (`organization.name:asc`). NULLs and ties resume by the primary key. An i18n field sorts in the reader's locale. Changing the related row between two pages moves the rows it sorts, as changing a column of their own would.
- **A `one` declared from the other side** (the key is in the related table) may find several rows when nothing makes it unique; the first by primary key counts.
- **Cost**: one index lookup per row the `where` leaves, and up to four from the second cursor page on, since no index serves an order that lives in another table (200 000 rows on a local Postgres 17: 0.2 s, and 0.5 s from a cursor). Narrow the list with its scope, and index the foreign key when it is on the other side.

### Search

One rule for every free-text search, `findPage`, `countBy`, `aggregate`, `searchCondition` and `matchesTerm` alike: case and accents never count, in the term or in the row, and there is no option to turn that off.

```ts
import { matchesTerm } from '@turystack/nestjs-database/postgresql'

// A condition of its own, over any SQL that reads as text; the mode defaults to 'contains'
where: (fields, { sql }) =>
  sql`exists (select 1 from member where member.member_id = ${fields.member_id} and ${matchesTerm(sql`member.name`, term, 'starts_with')})`,

// The closest first
orderBy: (fields, { sql }) =>
  sql`case when ${matchesTerm(fields.name, term, 'exact')} then 0 when ${matchesTerm(fields.name, term, 'starts_with')} then 1 else 2 end`,
```

- **How**: `<column>::text ~* <pattern>`, twice for a term over 12 characters. The pattern lists the accented variants of each letter of the term (`n` → `[nÑñŃń…]`) and escapes the rest. The column is read as it is, so there is no extension, function or migration to add.
- **What counts as an accent**: the letters of Latin-1 and Latin Extended-A, plus the Romanian `ș` and `ț` — the languages of Europe written in Latin letters. A letter that is not a base plus an accent stays itself: `ß` is not `ss`, `ø` is not `o`, `ł` is not `l`. One outside those ranges (the Vietnamese `ễ`) finds only itself.
- **The term** may arrive composed or decomposed (NFD). **A stored text** is expected composed, as keyboards and browsers send it: a row written decomposed is not found by its accented letters.
- **Index**: a trigram GIN on the plain column (`gin (name gin_trgm_ops)`, what `i18nText(…, { search: true })` creates) serves the search. `pg_trgm` drops a term whose every three letters in a row have more than 256 spellings, and Postgres then reads the table: 8 of 145 common words measured (`iniciação`, `aula`, `escuela`). A btree does not serve it, in any mode.
- **Cost** (Postgres 16, 200 000 rows, two columns, no parallelism): `gonçalves` over the whole table 220 ms, against 194 ms for the accent-sensitive `ILIKE`; 26 ms against 23 ms over an organization of 20 000 rows. Removing the accents from the column instead took 1133 ms. A term over 12 characters is tried by its first 12 before the whole, which holds a full name to the same cost; 56 characters whose beginning a fifth of the rows share cost 1.8 times.
- `escapeLike(term)` is for a hand-written `like` over text that has no accents, such as a phone. A name goes through `matchesTerm`.

### countBy

The counts beside a list — a badge per status tab, a KPI card per state — in one statement, under the list's own predicate:

```ts
const counts = await this.order.countBy({
  by: COLUMN[query.by],                                  // 'status'
  where: { organization_id: profile.organization_id },   // the list's scope
  filter: { status: query.status, total_cents: query.amount, created_at: query.created_at },
  search: query.search && { ...query.search, fields: query.search.fields.map((field) => COLUMN[field]) },
  timeZone: query.tz,
})
// { total: 42, by: { pending: 30, paid: 10, cancelled: 2 } }
```

- Takes `findPage`'s `where`, `filter`, `search`, `timeZone`, `now` and `withDeleted`, read the same way — no `sort`, `pagination` or `with`. A count matches the list it labels: same scope, same soft-delete rule, same filter grammar.
- **The filter on `by` itself is left out**, so every tab keeps its number while one of them is selected. `total` is the rows matching every other filter — the "All" tab; `by[value]` is the `total_items` that `findPage` answers with `filter[by]` set to that value.
- **`by` is a closed set or a boolean**: a Postgres enum, a `text`/`varchar` declared with `enum`, or a `boolean`. Anything else — free text, a uuid, a number — is refused, at the type and at run time (`countBy names "x", which is neither an enum nor a boolean column`), before any statement: it has no set of values to key, and counts over free text are a search's facets.
- **Every value is a key**, zero included: an enum's declared values, a boolean's `'true'` and `'false'`. The result is typed `{ total: number; by: Record<value, number> }`, so the controller returns it under its `field` without filling anything in. A row whose column is NULL counts in `total` and under no key.
- One `SELECT <by>, count(*) … GROUP BY <by>`; `total` is the sum of its groups, so the numbers never disagree with each other.
- PostgreSQL only. A DynamoDB repository has no `countBy`: a count there walks the partition, and a list on DynamoDB is cursor-only with no total either.

### aggregate

Counts, sums, averages, minimums and maximums per group, in one statement. It replaces loading rows with `findMany` to count or add them up in memory, and one `count` per item of a list:

```ts
// conversations per organization, how many wait for an answer, and the last one
const rows = await this.conversation.aggregate({
  by: ['organization_id'],
  count: { total: true, unanswered: (fields, { isNull }) => isNull(fields.answered_at) },
  max: ['started_at'],
  where: (fields, { inArray }) => inArray(fields.organization_id, organizationIds),
})
// [{ by: { organization_id: 'org_…' }, count: { total: 42, unanswered: 3 }, max: { started_at: Date } }, …]

// paid per day of the business and per origin
const days = await this.invoice.aggregate({
  by: { day: { column: 'paid_at', unit: 'day' }, origin: 'origin' },
  sum: ['total_cents'],
  timeZone: 'America/Sao_Paulo',
  where: { organization_id, status: 'paid' },
})
// [{ by: { day: '2026-01-31', origin: 'site' }, sum: { total_cents: 12900 } }, …]
```

- Takes `findPage`'s `where`, `filter`, `search`, `timeZone`, `now`, `reader` and `withDeleted`, read the same way: same scope, soft delete, readers and test rows as the list.
- **`by`** is a list of columns, or an object that names each one and may place a timestamp in a calendar period. Any column but JSON and arrays. NULL is a group of its own. Left out, the answer is exactly one row — `const [total] = await …` —, there even when nothing matches.
- **A group with no row is not in the answer**: an id with no conversation, a day with no payment. Fill it in where the ids or the days are listed. For the tabs of an enum, `countBy` keys every value.
- **A period** (`day`, `week` from Monday, `month`, `year`) comes back as its first day, text `YYYY-MM-DD`, on the calendar of the call's `timeZone` — required then, at the type and at run time, and the same one the `DateRange` filters use. A timestamp without a zone is read as UTC.
- **`count`** is `true`, or an object of names: `true` counts every row of the group, a condition — as in `where`, `related` included — the ones it matches. One with no condition is refused.
- **`sum`** answers in the column's own type: a `numeric` as exact text, a `bigint` in mode `bigint` as a bigint, the others as a number — refused, never rounded, when an integer total does not fit one. Nothing to add is zero.
- **`avg`** is a number. **`min`** and **`max`** come as the column reads: a timestamp is a `Date`. The three are `null` over no value. `min`/`max` take no boolean, `uuid`, JSON or array.
- **`sort`** takes any value the call reads (`'count'`, `'count.unanswered'`, `'sum.total_cents'`, `'by.day'`), NULLs last, and ties go by the groups; without it, the groups in order. **`limit`** keeps the first groups.
- An unknown column, or a type a measure does not take, does not compile and throws before any statement.
- PostgreSQL only, over the columns of the repository's own table.

### Clearing tables

`deletionOrder(tables)` from `/postgresql` returns the table names children first, read from the foreign keys — the order a test cleanup or a retention job empties them in.

## Test rows (`is_test`)

Every table has an `is_test` column, and nobody declares it. The schema builder adds it to each table at `materializeSchema` / `materializeDynamoSchema` — so the migrations drizzle-kit generates carry it too:

| Engine | What the table gets | A row written before |
|---|---|---|
| PostgreSQL | `is_test boolean not null default false`, the last column | `false`, from the default |
| DynamoDB | a required `boolean` attribute `is_test` | an item without it is read as `false` (`toEntity`, so every read) |

The row type has `is_test: boolean`. Constraint callbacks see the column, so a partial index can name it (``.where(sql`is_test`)``).

**Declaring it by hand is refused**, not merged. The type is a compile error, and `materialize*` throws at boot: `table "organization" declares "is_test", which every table gets from the schema builder … — delete the declaration`. Two places spelling one column drift: a hand-written nullable `is_test`, or one defaulting to `true`, would quietly change what every sweeper and cleanup reads.

### What an operation reaches

Whether an operation is a test comes from `@turystack/nestjs-context`: `ContextModule` registers the answer at boot, and `runInTest(scope, work)` opens it. **Outside a test, a test row does not exist**, in every environment:

| | Reads | Writes to an existing row |
|---|---|---|
| Outside a test | `is_test = false` only | `is_test = false` only |
| Inside a test | both — a test uses the real catalog | `is_test = true` only |

- **By id included.** `findById` of a test row is `undefined`, its `updateById` is a `RecordNotFoundError`, and an upsert that conflicts with it fails with `RecordNotCreatedError`. No option opts out, `withDeleted` included.
- **Every read**: `findPage`, its total and the relation it sorts by, `count`, `countBy`, `aggregate`, `exists`, `lock`, the rows of a `many` relation in `with`, `related`, and the translation queue. A `one` relation reads the row it points at, as with soft delete.
- **`query()`** carries the rule for its root and for every table it joins, whatever is chained after; a side an outer join leaves empty stays. A subquery written by hand is the caller's. **`raw` and `DatabaseService.raw` do not**: SQL written by hand names the column itself — ``and ${fields.is_test} = false``.
- **DynamoDB** filters queries — a `query()` page may come short, or empty with `has_more`, where test items were left out; `findPage` reads on until it is full — and conditions every write; `deleteManyByKeys` reads the items first, since a batch takes no condition.
- **No reader, no test.** Without `ContextModule`, every operation is a real one.

**A caller's raw `or`** never reaches past the rule, the soft delete or the [readers](#readers): a condition that carries one is parenthesised before the filters are added.

### What arrives with no mark

An event, a schedule run by a test and a stream record carry the mark. A provider's webhook does not, so it asks whose the row is, then does its work on that side:

```ts
const isTest = await this.invoiceRepository.isTestRow({
  where: (fields, { eq }) => eq(fields.provider_payment_id, payment.id),
})

if (isTest) {
  return runInTest({}, () => this.confirmPayment.execute(input))
}
```

`isTestRow` is the one read that crosses the mark, its `related` included, and it answers nothing else of the row: `true`, `false`, or `undefined` when no row matches. PostgreSQL only; on DynamoDB the stream record brings the mark.

### Who writes the mark

- **Insert.** `insert`, `insertMany`, `upsert` and `upsertMany` stamp `is_test` on every row: `true` inside a test, `false` outside. DynamoDB `updateById` stamps it on the item it creates.
- **Never after.** Updates, soft delete, restore and an upsert's conflict keep the mark the first insert gave. One exception: DynamoDB `insertMany` is a batch put, which overwrites the whole item, mark included.
- **Around the repository, nothing is stamped.** A write through `raw` or `DatabaseService.raw` gets the column default, `false`, even inside a test.
- **A caller value is refused.** An `is_test` in `data` or `set` throws before any query: `"order" was given is_test, which no caller writes …`. The write types leave it out too, and the runtime check catches a spread of a read row, which the type does not see. An `undefined` value counts as absent. It is refused rather than dropped: a caller writing it believes it is marking a row, and a silent drop would let that belief ship.

For a lib: `isInTestContext()` is what the repository asks, `registerTestContextReader(reader)` is how `ContextModule` answers it (`undefined` removes it), and `IS_TEST_COLUMN` is `'is_test'`.

## Transactions

`@Transactional(isolationLevel?)` wraps the method in a transaction via `AsyncLocalStorage`: every repository call (and `DatabaseService.raw`) inside the call tree uses the transaction automatically, and nested `@Transactional` methods reuse the surrounding transaction instead of opening a new one.

### Row lock

A check that reads rows and then writes on what it read — "another owner remains", "the balance covers it" — lets two concurrent callers both read the old rows, both pass and both write. `lock: 'update'` on `findByIdOrThrow`, `findFirst`, `findFirstOrThrow` or `findMany` serializes them on the rows themselves:

```ts
@Transactional()
async execute(input: RemoveMemberInput) {
  await this.membershipRepository.findMany({
    columns: { membership_id: true },
    lock: 'update',
    where: (fields, { and, eq, isNull }) =>
      and(eq(fields.organization_id, input.organization_id), isNull(fields.workspace_id)),
  })
  // every read from here sees what the previous holder committed
}
```

- One `SELECT <key> … FOR UPDATE` runs first, on **every** live row the `where` matches (`withDeleted` widens it as it widens the read; `limit`, `orderBy` and `with` do not narrow it), in primary-key order, so two transactions locking the same rows queue instead of deadlocking. Then the read runs as written, in its own statement: under `READ COMMITTED` it sees what the transaction it waited for committed.
- The rows stay locked until the transaction ends. Outside a transaction the lock would end with its own statement and hold nothing, so it throws there — read it inside a `@Transactional()` method. A strength other than `'update'` throws too.
- Lock the rows the check counts, not a stand-in. A write whose only data is `updated_at`, made to hold a row, is the dummy this replaces: it bumps the column every reader trusts and, when its use-case publishes, announces a change that never happened.
- DynamoDB has no row lock: its repository has no `findFirst`/`findMany`, and a `lock` that reaches `query` or `findPage` around the type throws. Guard the write with a condition, or serialize with `@turystack/nestjs-lock`.
- With a `reader` ([Readers](#readers)), the lock statement carries the reader's filter too: a row the reader cannot see is never locked.

### Advisory lock

What has no row yet — the next number of a sequence, the first booking of a slot — cannot be locked by `lock: 'update'`. `advisoryLock(...keys)` from `@turystack/nestjs-database/postgresql` serializes the transactions that take the same keys:

```ts
import { advisoryLock, tryAdvisoryLock } from '@turystack/nestjs-database/postgresql'

@Transactional()
async execute(input: BookSlotInput) {
  await advisoryLock('custody_slot', input.slot_id) // the next caller waits here until this commits
}

@Transactional()
async run(organizationId: string) {
  if (!(await tryAdvisoryLock('payout_run', organizationId))) return // held: skip, do not wait
}
```

- `pg_advisory_xact_lock(hashtextextended(<keys>, 0))` — the keys, each prefixed by its length (`12:custody_slot6:slot_1`, so `('ab','c')` and `('a','bc')` never meet), hashed to one 64-bit `bigint` (PostgreSQL 11 or later). `tryAdvisoryLock` is `pg_try_advisory_xact_lock`: `true` when taken, `false` at once when held.
- Transaction-level only: released when the transaction ends (a savepoint ending does not release it), never unlocked by hand, and correct behind PgBouncer in transaction mode — a session lock would outlive the transaction on a pooled connection.
- Outside a transaction it throws, as `lock: 'update'` does; on another engine's transaction too. One or two non-empty string keys; anything else throws.
- At 64 bits two different keys sharing a lock is negligible, not impossible. For `advisoryLock` it would only serialize more than needed; for `tryAdvisoryLock` it is a false "held" — the caller skips work that was free.


## Readers

A table read by more than one audience declares, once, which rows each kind of reader sees (`defineReaders`), and the repository filters every call by the reader it is given. What a reader cannot see never comes back: one row is `undefined` (so `findByIdOrThrow` throws the caller's 404), a list is `[]`, a page is empty. A use-case takes the reader in its options — `execute(input, { reader })` — and never checks visibility on the entity.

The reader is `Reader` from `@turystack/nestjs-context` (`operator`, `system`, `team` with `organization_id`, `person` with `user_id`, `public`). A request builds it with `readerFromContext(context, audience)`, which throws rather than invent one; a job writes `systemReader()` itself. The declaration lives in the database package, next to the schema. **Declaring it with `defineReaders` is enough** — the readers travel with the table; registering them in `defineDatabaseTables` too is optional, and makes the readers' kinds part of the repository's type:

```ts
// packages/database — next to the schema and its materialized `tables`
export const invoiceReaders = defineReaders(billing_invoice, {
  operator: () => undefined, // undefined: no filter
  system: () => undefined,
  team: (fields, reader, { eq }) => eq(fields.seller_organization_id, reader.organization_id),
  person: (fields, reader, { eq }) => eq(fields.buyer_user_id, reader.user_id),
})

// the domain
export const billingTables = defineDatabaseTables(databaseSchema, {
  billing_invoice: { entity: InvoiceEntity, readers: invoiceReaders },
})

// a use-case — its reader is one of the kinds the table declares; invoice
// declares no `public`, so a public reader does not compile here
type InvoiceReader = ReaderOf<'operator' | 'system' | 'team' | 'person'>

async execute(input: GetInvoiceInput, options: { reader: InvoiceReader }) {
  // another organization's invoice is not found: the 404, with no check on the entity
  return this.invoice.findByIdOrThrow(input.invoice_id, InvoiceNotFound, {
    reader: options.reader,
  })
}

// a controller — readerFromContext(…, 'team') is ReaderOf<'team'>, which fits
const reader = readerFromContext(this.context.get(), 'team')
await this.getInvoice.execute(input, { reader })
```

Each entry receives the table's columns, the reader typed by its kind, and the `where` operators. A rule that depends on another table is a [`related`](#a-rule-over-another-table) over its relation, the table itself included:

```ts
public: (fields, _reader, { and, eq, related }) =>
  and(eq(fields.status, 'published'), related.members.some()),

team: (fields, reader, { and, eq, related }) =>
  and(
    eq(fields.organization_id, reader.organization_id),
    related.parent.some((parent, { eq }) => eq(parent.organization_id, reader.organization_id)),
  ),
```

`related` is typed there by the relations the app's `DatabaseServiceRegistry` declares for the table; without the augmentation it offers none. The registrations are not read in this one place (they carry the readers), so `withDeleted` is offered on every relation.

A rule no relation declares is still an `exists` written by hand, `` exists(sql`(select 1 from …)`) ``: keep the parentheses, add the `deleted_at is null` yourself, and give a subquery over the table itself an alias — without one its columns name the inner row and the correlation is lost.

The filter is sealed against Drizzle's relational query, which rewrites every column of a `where` to the root table's alias — another table's too. Sealed, the root's columns render as the query hands them, every other table's as written.

A reader carries its ids as plain strings; against an `idRef` column compare with a cast — `eq(fields.organization_id, reader.organization_id as PrefixedId<'org'>)`.

Where the filter applies — ANDed with the call's own `where`, as a callback or an object, under the soft-delete filter and with i18n fields in the reader's locale:

| Calls | |
|---|---|
| `findFirst`, `findFirstOrThrow`, `findMany`, `findById`, `findByIdOrThrow`, `findManyByIds`, `count`, `exists`, `countBy`, `aggregate` | the read |
| `findPage` | the page, its count and the cursor's boundary: the filter is in the `where` before the keyset, so a page never ends on, nor counts, a row outside. A table reached by `relatedSort` is read by its own filter: a row the reader cannot see sorts as NULL |
| `lock: 'update'` | the lock statement: only the rows the reader sees are locked |
| `with` | every relation whose table declares readers, by that table's filter for the **same** reader, at any depth: a `many` relation in its `where`; a `one` relation — which takes no `where` in Drizzle's relational query — by a sealed extra the same statement computes, its visibility, after which a row the reader cannot see comes back **`null`**, even on a `NOT NULL` key (the type says `\| null`) |
| `updateMany`, `deleteMany`, `softDeleteMany`, `purgeMany` | the write; a `where` that evaluates to nothing is still refused — the reader narrows a write, it never stands in for its predicate |
| `updateById`, `update(entity)`, `deleteById`, `deleteManyByIds`, `softDeleteById`, `restoreById`, `purgeById` | the key, ANDed with the filter: another tenant's row is `RecordNotFoundError`, the same as a key that matches nothing — `update(entity)` never calls it stale |
| `updateById`, `update(entity)`, … `deleteManyByIds` | with a reader, all or nothing: the ids are deduplicated, removed in a savepoint, and one the reader cannot see — or that does not exist — is `RecordNotFoundError` with nothing removed |
| `upsert`, `upsertMany` | the `DO UPDATE … WHERE`: a conflict with a row the reader cannot see — another tenant's, on a target unique across tenants — updates nothing and the call fails (`RecordNotCreatedError`); nothing is written. Then a `WITH CHECK`: every row written is read back under the filter, in a savepoint, and one the reader could not read undoes the write (`RecordNotCreatedError`) |
| `insert`, `insertMany` | `reader` is **required**, as on every other write, with the same `WITH CHECK` as an upsert: a row the reader could not read is undone. A seed or a data migration writes without one by saying so: `{ unscoped: true }`, which checks nothing. A table without readers inserts as it always did |

The guarantees, at runtime:

- A table that declares readers refuses every call above without a `reader`, and a reader whose kind it does not declare — never read as "no filter". A malformed reader (`team` without `organization_id`, `person` without `user_id`, an unknown kind) is refused too.
- A table that declares none runs exactly as before, and **refuses** a `reader` — the call would look filtered and read every row — except alongside a `with`: there the reader filters **only the relations** that reach tables with readers; the root itself is not filtered.
- A `with` reaching a table that declares readers is refused, never left unfiltered, when the call has no reader or when that table does not declare the reader's kind. A write checks its `with` **before** it writes, so a refusal never follows a row that already landed.
- `extras` is the caller's SQL, which no reader filters: on a table that declares readers — the root or a relation's — it is refused unless the call says `unscoped: true`.
- Readers travel with their table. `defineReaders` marks its declaration with `Symbol.for('@turystack/nestjs-database/readers')` on the table object it was given and, by the table's unique name, in a map on `globalThis` (`Symbol.for('@turystack/nestjs-database/readers-by-name')`) — the boot materializes its own table objects, and a second installed copy of the package reads the same marks. The repository of a table a register did not name with readers takes the declared ones, and so does every relation into it: a table with readers declared is never read unfiltered, whatever each `DatabaseModule.register` names. A register that passes readers other than the declared ones is refused at boot (a conflicting declaration), and so is a table with two different declarations for its name and none registered. What no mark can see is a declaration in a module the process never imported — the one limit.
- Once any table declares readers, a `with` naming a relation the client cannot resolve is refused rather than read unchecked — which includes a repository built by hand over a client double without relational metadata (a unit test). `fakeRepository` is not one: its methods are plain mocks and take `reader`, `with` and `unscoped` as they come.
- Names starting with `__reader` are the repository's (a `one` relation's visibility travels as `__reader_visible`): a column, or an extra, named so is refused.
- `query()` and `raw()` apply no reader: on a table that declares readers they are refused unless the call says `{ unscoped: true }` — `query({ unscoped: true })`, `query(fields, { unscoped: true })`, ``raw(sql`…`, { unscoped: true })``.
- Readers declared for another table, a kind that is not one, or a filter that is not a function are refused at boot.
- The type narrows the `reader` to the declared kinds — and `readerFromContext(context, 'team')` is typed `ReaderOf<'team'>`, so a table declares only the kinds it has a use for: passing an undeclared one does not compile. A table without readers takes `never` on the calls that have no `with`. The `reader` is optional in the type; the refusal of a missing one is at runtime.
- `systemReader()` and `readerSchema` (every kind) never belong in a controller: a request reads through `readerFromContext`, and a value from outside is parsed with `externalReaderSchema`.

The repository's refetch after a write with `with` reads the root by the key it just wrote, unfiltered, and filters its relations by the call's reader. DynamoDB tables declare no readers: the registration and a `reader` on `query`, `findPage` or `count` are refused — scope the key path by its partition instead.

### Workspaces

A `team` reader may carry the workspaces it reads: `workspace_id`, the
workspace the session acts in (`readerFromContext` sets it from the context's
`actor.workspaceId`), or, for a session of the whole organization,
`workspace_ids`, the workspaces where the person holds a live link (from
`actor.workspaceIds`). On a table with a `workspace_id` column,
`defineReaders` joins the declared `team` filter with `workspace_id is null or
workspace_id in (<the reader's workspaces>)`, at the root and through every
relation: another workspace's rows never come back, and a row of no workspace
belongs to the organization and does. A reader with neither reads every
workspace. A table whose `workspace_id` is not the row's scope opts out with
`defineReaders(table, filters, { confineToWorkspace: false })`. The column name
is `WORKSPACE_SCOPE_COLUMN`.

An operation that opens a workspace and links the person to it in the same
transaction reads on with `admitWorkspace(reader, workspaceId)` from
`@turystack/nestjs-context`: the new workspace joins the reader's ones.

## i18n — content in every locale

User-written text — a name, a description, terms — is kept in every locale the product serves and read in the reader's. There is no default locale and the writer declares none: what was typed is the **reference**, the translator detects its language and fills every other locale (`@turystack/nestjs-database/translation`, see `TRANSLATION.md`).

### Declaring a field

```ts
// packages/database/src/database.schema.ts
export const LOCALES = ['pt-br', 'en', 'es', 'fr', 'de'] as const

export const databaseSchema = defineDatabaseSchema((schema) => ({
  partner_product: schema.table({
    partner_product_id: schema.id('ptp'),
    organization_id: schema.idRef('org').notNull(),
    name: schema.i18nText(LOCALES, { search: true }).notNull(), // sorted, filtered, searched
    description: schema.i18nText(LOCALES, { queryable: false }), // only read
  }),
}))

// domains/partner/src/database.tables.ts — what the text is, for the translator
export const partnerTables = defineDatabaseTables(databaseSchema, {
  partner_product: {
    entity: PartnerProductEntity,
    i18n: { name: { context: 'Name of a product — may be a brand' }, description: { format: 'markdown' } },
  },
})
```

The schema owns how the text is stored; the domain owns what it means (`context`, `format`). Hints may only name `i18nText` fields — a compile error and a boot error otherwise. Locales are written lower case (`pt-br`); anything else is refused when the schema is built.

| Option | Default | Effect |
|---|---|---|
| `queryable` | `true` | A generated column per locale, so the field can be sorted, filtered and searched. `false` for long text only ever read: no column, no index per locale. |
| `sort` | `true` when queryable | A btree `(<field>_<locale>, <pk>)` per locale — sort and keyset pages. |
| `search` | `false` | A trigram GIN per locale (`pg_trgm`). Opt-in: five GIN indexes cost every write. |

### What the schema builder adds

For `name` above, beside the `jsonb` column itself — the builder adds them like `is_test`, and a declaration naming one is refused:

| Column | What |
|---|---|
| `name` | `jsonb`: `{ "$ref": <reference as typed>, <locale>: <text>, … }` |
| `name_source_locale` | `text`, the reference's language as the translator detected it; `null` until then |
| `name_<locale>` (`name_pt_br`, `name_fr`, …) | `text GENERATED ALWAYS AS (coalesce(name->>'<locale>', name->>'$ref')) STORED` |
| `name_reference` | `text GENERATED ALWAYS AS (name->>'$ref') STORED` — what a query with no locale reads |
| `i18n_revision` | `integer not null default 0`, once per table — bumped when any reference changes |
| check `<table>_name_i18n_check` | a present field holds `$ref`; a detected locale is a locale tag |
| indexes `<table>_name_<locale>_idx` / `_trgm_idx` | per locale and for `reference`, as the options say |

drizzle-kit emits all of it from the schema. A field marked `search: true` needs `CREATE EXTENSION IF NOT EXISTS pg_trgm` once (`I18N_EXTENSION_SQL` of `/postgresql`). A `text` column that already has rows is converted with `i18nConvertColumnSql({ table, column })` in place of drizzle-kit's `SET DATA TYPE jsonb` (the existing text becomes the reference), then `I18nService.requestTranslations(table)` once.

**Why generated columns.** Measured on 1 M rows × 5 locales (Postgres 16): a sort, an equality, a keyset page and a trigram search on `name_fr` cost what they cost on a plain `text` column (index-only scans, 0.05–1 ms; contains-search ~7–12 ms), with untranslated rows sorted by their reference through the same index. An expression index on `coalesce(name->>'fr', …)` matched only when the query repeats the expression with a literal locale — a bound `$1` turned every page into a 200 ms seq scan — and gave no index-only scans (page 101: 4.3 ms vs 0.4 ms). The price is the stored copies: +60 % heap for a short name, a table rewrite when a locale is added.

### Writing

A write takes the text as typed — `insert({ name: 'École du Vent' })` — with no locale: the reader's locale never decides what the reference is.

- **Insert**: `name = { "$ref": text }`, `name_source_locale = null`.
- **Update / upsert**: the same reference changes nothing (translations and detected locale stay); another text replaces the field with the new reference, drops every translation and the detected locale, and bumps `i18n_revision` — in one statement, against the row as it is. `null` clears a nullable field.
- **Translation request**: every written row that still misses a locale (or a detected locale) publishes `i18n.translation_requested` `{ table, row_id, revision }` — after the outermost commit, never on a rollback, at once outside a transaction. The text is not on the bus: the worker reads the row as it is when the event arrives.
- The app needs `PublisherService` (`PublisherModule` in the API, `WorkersModule` in the workers): an i18n write without one is refused before it reaches the database. A write naming no i18n field needs none.
- `name_source_locale`, the generated columns and `i18n_revision` are the repository's: a write naming them is refused, and the write types leave them out. An upsert cannot target an i18n field.

### Curated content — a seed in every locale

Content the product itself ships — a plan name, a shipped role, a platform policy — is not left to the translator: a seed writes it in every locale, with its reference declared. The row goes in through the repository with the reference text (so it is audited and stamped like any write), then `I18nService.writeCuratedTexts` fills the locales in the same transaction. Typing the texts over the product's locales (`CuratedText<ContentLocale>`, `Record<ContentLocale, string>`) makes a missing language a compile error; the service refuses one at run time too. The translation request the insert publishes finds the row complete and ends there.

```ts
@Transactional()
async seedPolicy(seed: PolicySeed) {
  const policy = await this.policyRepository.insert({ name: seed.name['pt-br'], rules: seed.rules })

  await this.i18nService.writeCuratedTexts('event_cancellation_policy', policy.event_cancellation_policy_id, {
    name: { sourceLocale: 'pt-br', texts: seed.name }, // { 'pt-br': 'Flexível', en: 'Flexible', es: 'Flexible', fr: 'Flexible', de: 'Flexibel' }
  })
}
```

Run again, it converges: the same texts write nothing; a changed one is rewritten and the revision moves.

### Reading

The locale of the operation comes from the request context — `x-locale`, else the signed-in person's locale, else `Accept-Language` (`@turystack/nestjs-server` `locales`, `@turystack/nestjs-context` `currentLocale()`). Outside a request, `runInLocale(locale, work)`.

- **Every read** — `findById`, `findMany`, `findPage`, writes that return the row, relations at any depth — hands each i18n field back as a plain string in the reader's locale, the reference standing in until the translation lands. API schemas do not change.
- **Which locale it came back in**: `contentLocales(entity)` → `{ name: { locale, source_locale, translated } }` (snake_case, for a response's per-field meta). `locale` is the reader's when translated, else the detected locale (`null` before detection); `translated` says it is a machine translation.
- **Edit forms** read and save the reference: `readReference(() => repository.findByIdOrThrow(id, notFound))` returns what was typed, whatever the reader's locale.
- With no locale at all, a read returns the reference.
- **Sort, filter, search** name the field (`sort: [{ field: 'name' }]`, `filter: { name }`, `search.fields: ['name']`, and `fields.name` inside a `where` / `orderBy` callback): the repository reads `name_<locale>`, the indexed column — or `name_reference` with no locale, in a locale the field is not kept in, and inside `readReference`: the same text a read shows. On a `queryable: false` field it is an error naming why.
- A cursor carries the locale's column in its sort signature: a cursor issued in `fr` is refused in `en` (`database.cursor_sort_mismatch`) — the order differs.
- `query()` and `raw` return what is stored — the `{ "$ref": …, <locale>: … }` object — like they skip soft delete; `toEntity` projects it.

### `I18nService`

Infrastructure, like `DatabaseService` — the translation handler, backfill jobs and seeds use it, a use-case never does.

| Method | |
|---|---|
| `translationSource(table, rowId)` | What a live row still needs: per field the reference, its detected locale (or `null`), the missing locales and the domain's hints. `undefined` for a removed or complete row |
| `applyTranslations(table, rowId, revision, { name: { sourceLocale, texts } })` | Writes the translations and the detected locale only while the revision is `revision`. The detected locale takes the reference itself — the translator never rewrites it. A language the product does not serve keeps the reference only. Returns whether the row took them |
| `requestTranslations(table, { batch? })` | Re-publishes a request for every live row still missing a locale — after adding a locale, converting a column, or re-driving a DLQ |
| `writeCuratedTexts(table, rowId, { name: { sourceLocale, texts } })` | Writes texts a person wrote in **every** locale — the platform content a seed ships — so none of it waits on the translator: `{ "$ref": texts[sourceLocale], <locale>: text, … }`, the source locale set. Every kept locale is required and none other; the reference is one of them. The reference itself goes through the repository first: a row holding another reference is left alone. Writes only when the row differs, then bumps `i18n_revision` (a translation in flight for the old texts is discarded). Not an edit; reaches a soft-deleted row. Returns whether the row changed |

## Seeds that apply once

A seed runs on every release. One that rewrites its rows each time undoes what people changed since; `SeedService.applyOnce` runs it only when **its content** changed.

Spread the table into the schema and generate the migration:

```ts
export const databaseSchema = defineDatabaseSchema((schema) => ({
  ...seedTables(schema), // applied_seed
}))
```

Then wrap the writing in the seed:

```ts
for (const plan of PLAN_SEEDS) {
  await this.seedService.applyOnce(`platform_plan:${plan.code}`, plan, () => this.writePlan(plan))
}
```

- **Same content**: nothing runs, and what people edited stays. **New or changed content**: `apply` runs once, and the code wins.
- The content is plain data, exactly what `apply` writes. A field people own after the first write stays out of it. The order of an object's keys does not count; the order of a list does.
- The key is stable, in English, lowercase `snake_case` parts joined by `:` — never the row's name, which people edit. Another shape is refused.
- The record and the work are one transaction: a failed `apply` records nothing and the next run tries again. Two processes at once: one applies, the other waits and skips.
- It returns whether `apply` ran. PostgreSQL only; a schema without `applied_seed` is refused with what to add. Seeds only, never a use-case.

## `DatabaseService` is infrastructure only

`DatabaseService.raw` is the engine client on the transaction in flight, typed, and it reaches every table. It exists for code that is about the database rather than a domain: migration runners, health probes, and cleanup jobs that walk `deletionOrder()`. A use-case, orchestrator, controller or handler never injects it — it names its tables with `@InjectRepository`, so what it can write is what its constructor says, and a gate refuses `DatabaseService` there.

## API

Three entry points. The barrel is engine-neutral; each engine's factories sit
behind its own path, so an application that registers one adapter never resolves
the other's types and never installs the peer behind it.

### `@turystack/nestjs-database`

| Export | Description |
|---|---|
| `DatabaseModule.register(options \| (config) => options, { tables })` | Global registration — connects and builds the repositories; the factory form injects `ConfigService` |
| `@InjectRepository(name)` / `Repository<'name'>` / `getRepositoryToken(name)` | One table's repository, its derived type, its DI token |
| `DatabaseService` / `DATABASE_SERVICE` | The engine client (`raw`, transaction-aware) + DI token — no tables. Infrastructure only: migrations, health, cleanup jobs; never a use-case |
| `defineDatabaseSchema(resolver)` / `defineDatabaseRelations(schema, resolver)` | Inference-preserving helpers for the package that owns the schema |
| `defineDatabaseTables(schema, tables)` | A domain's table registrations, checked against the schema |
| `defineDynamoDatabaseSchema(resolver)` / `defineDynamoDatabaseTables(schema, tables)` | The DynamoDB counterparts |
| `InferDatabaseConfig<Schema, Relations?>` / `InferDynamoDatabaseConfig<Schema>` | Registry augmentation payload |
| `DatabaseTableRegistry` / `InferDatabaseTables<typeof tables>` | Per-table registration, augmented by each domain |
| `DatabaseModuleOptions` | The options union, for a factory extracted to a variable |
| `@Transactional(isolationLevel?)` / `IsolationLevel` | Method decorator — one transaction per call tree |
| `onBeforeCommit` / `onAfterCommit` / `getCurrentTransaction` / `transactionState` | Transaction hooks |
| `outsideTransaction(work)` | Runs `work` on the connection, apart from the transaction in flight — a write that must survive its rollback (a failed attempt counted) |
| `registerAuditActor` / `currentAuditActor` / `AuditActorReader` | Who the write is attributed to |
| `isInTestContext()` / `registerTestContextReader(reader)` / `TestContextReader` / `IS_TEST_COLUMN` | Whether the operation is a test, as `@turystack/nestjs-context` answers it — see [Test rows](#test-rows-is_test) |
| `RecordNotFoundError` / `RecordNotCreatedError` | Typed repository errors (`code`: `record_not_found` / `record_not_created`) |
| `generateId(prefix)` / `isId(value, prefix?)` / `idPrefixOf(value)` / `idTimestamp(id)` / `PrefixedId<'inv'>` | The id format of `@turystack/fields/id`, re-exported — `generateId` for fixtures, mocks and tests; the repository makes a row's key. See [Ids](#ids) |
| `RESERVED_ID_PREFIXES` | The prefixes a library's own table owns, with that table and library |
| `I18nService` | Translation sources, `applyTranslations`, `requestTranslations` — see [i18n](#i18n--content-in-every-locale) |
| `SeedService` / `seedTables(schema)` / `APPLIED_SEED_TABLE` | Runs a seed only when its content changed, and the table that records it — see [Seeds that apply once](#seeds-that-apply-once) |
| `runInLocale(locale, work)` / `currentLocale()` / `registerLocaleReader(reader)` / `normalizeLocale(tag)` | The operation's locale — the request context pushes its reader in |
| `readReference(work)` | Reads i18n fields as their reference text — edit forms |
| `contentLocales(value)` / `ContentLocale` | Per-field `{ locale, source_locale, translated }` of a read row or entity |
| `I18N_REFERENCE_KEY` / `I18N_REVISION_COLUMN` / `I18N_FIELD` | `'$ref'`, `'i18n_revision'`, the builder brand |
| `violatesUnique(error, constraint)` | Whether a write lost to that unique index, below |
| `DatabaseRelationMissingError` | A `required` relation the row lacks |
| `DatabaseCursorError` / `DatabaseDuplicateKeyError` / `DatabaseTransactionConflictError` | The API errors below |

#### A write that loses the race to a unique index

Two requests read that a name is free and both write. `violatesUnique(error, constraint)` tells the loser's error, on what Postgres raised or on anything wrapped around it, from every other failure:

```ts
try {
  return await this.roleRepository.insert(role)
} catch (error) {
  if (violatesUnique(error, 'role_organization_id_name_key')) {
    throw new iamExceptions.roleNameTaken()
  }
  throw error
}
```

#### Errors a client can receive

The repositories throw subclasses of the `@turystack/exceptions` categories, each with a stable code prefixed by the module and a fixed sentence; `AppErrorTransform` answers `{ status_code, code, message, ...metadata }`. The body carries only what the caller can act on. The body is snake_case, like the rest of the wire. The table, the item key, the engine's reasons and why a cursor was refused are plain fields of the error: `AppErrorTransform` logs them (`warn` below 500), and they never reach the body.

| `code` | HTTP | Class | When | Body beyond code/message | On the error (log only) |
|---|---|---|---|---|---|
| `database.invalid_cursor` | 400 | `DatabaseCursorError` | A cursor this table did not issue, or one whose values the column refuses | — | `detail` |
| `database.cursor_sort_mismatch` | 400 | `DatabaseCursorError` | A cursor issued for another sort (DynamoDB: table, index, order, partition or filter) | — | `detail` |
| `database.cursor_expired` | 400 | `DatabaseCursorError` | A reference cursor whose row is gone, soft deleted or out of scope | — | — |
| `database.duplicate_key` | 409 | `DatabaseDuplicateKeyError` (a `ConflictError`) | DynamoDB `insert` on a key that exists | — | `table`, `key` (the item key in full, logged `key`) |
| `database.transaction_conflict` | 409 | `DatabaseTransactionConflictError` (a `ConflictError`) | A DynamoDB transaction cancelled by a failed condition | — | `reasons` |

`key` is the item key in full — its attribute names and values as written (`{ pk: 'USER#bia@acme.com', sk: 'PROFILE' }`) — and the log line writes it as `key`.

`RecordNotFoundError` / `RecordNotCreatedError` / `DatabaseRelationMissingError` carry no status: a use-case passes its domain's own `notFound` to `findByIdOrThrow`, and one that reaches the filter answers 500 `INTERNAL_SERVER_ERROR`.

### `@turystack/nestjs-database/postgresql`

| Export | Description |
|---|---|
| `createSchemaBuilder()` / `materializeSchema(result)` | Turn a resolver into Drizzle tables, for migrations |
| `id(prefix)` / `idRef(prefix)` / `ID_SQL_TYPE` | The id columns (also `schema.id` / `schema.idRef`) and their SQL type, `text COLLATE "C"` — see [Ids](#ids) |
| `deletionOrder(tables)` | Table names children first, from the foreign keys |
| `i18nText(locales, options?)` | The i18n column (also `schema.i18nText`) |
| `I18N_EXTENSION_SQL` / `i18nConvertColumnSql({ table, column, hasRevision? })` | Migration helpers — see [i18n](#i18n--content-in-every-locale) |
| `searchCondition(columns, search)` | `findPage`'s search as a condition, for columns of another table — see [Search](#search) |
| `matchesTerm(value, term, mode?)` | The search rule for one value: ignores case and accents, takes the term literally |
| `escapeLike(term)` | Makes a term literal inside a hand-written `like` |
| `TableRepository` | The runtime repository class (for `instanceof` checks / extension) |

### `@turystack/nestjs-database/dynamodb`

| Export | Description |
|---|---|
| `createDynamoSchemaBuilder()` / `materializeDynamoSchema(result)` | Turn a resolver into table definitions |
| `DynamoRepository` | The runtime repository class |

### `@turystack/nestjs-database/translation`

The LLM half: `TranslationModule`, `TranslationHandler` and `TranslationRequested`. A role of `AiModule` (`@turystack/nestjs-ai`, an optional peer) makes the call. Loaded only by the workers app — see `TRANSLATION.md`.

### `@turystack/nestjs-database/testing`

For a product's specs. Imports `vitest`, an optional peer only this subpath
needs; the root never loads it.

| Export | Description |
|---|---|
| `fakeRepository<'user'>(methods)` | Only the table's methods; a value becomes `vi.fn().mockResolvedValue(value)`, a function stays |
| `readQuery(query)` | A `where` / `orderBy` / `withDeleted` read back as data, with every repository operator; `related.seller.some(…)` reads as `{ some: ['seller', <condition>] }`, the inner fields by their path (`'seller.status'`); a search reads as `{ searchCondition: { fields, mode, term } }` or `{ matchesTerm: ['name', 'joao', 'contains'] }` |

```ts
const userRepository = fakeRepository<'user'>({ findFirst: mockUser() })
const [query] = vi.mocked(userRepository.findFirst).mock.calls[0] ?? []

expect(readQuery(query).where).toEqual({ equal: ['email', 'ada@example.com'] })
```

A one-operand operator reads as its operand (`{ isNull: 'deleted_at' }`), the
rest as their operands; `and`/`or` drop `undefined` like drizzle.

### `@turystack/nestjs-database/migrate`

| Export | Description |
|---|---|
| `defineDynamodbMigration(config)` | The default export of `dynamodb.config.ts` |
| `dynamodbTablesOf(databaseSchema)` | The tables of a `defineDynamoDatabaseSchema`, as the sync reads them |
| `syncDynamodbTables({ client, tablePrefix, tables, dryRun?, log? })` | The sync itself; answers `{ changes, leftovers }` |
| `migratePostgres({ config, directory, log? })` | The SQL migrations; answers the files applied |

See [Migrations](#migrations).

### What is not exported, on purpose

The type machinery — `CreateInput`, `WhereCallback`, `ReturningColumns`,
`DynamoQueryInput`, `PgSchemaBuilder` and the rest — is not nameable through an
import. It still types every call: `order.findById(id)` returns the row or the entity
without a name, because inference does not need one. `Repository<'order'>` is
the exception, and it only asks for the table's name.

What the absence prevents is an application writing its own signatures against
this package's internals. A repository whose method signature mentions
`WhereCallback<TTable>` is a repository coupled to how this package models a
predicate today, and that is a coupling neither side asked for.

## Migrations

A table's definition in code is its only source; the migration brings an
environment to it, on a developer machine and in the deploy, before the API
starts. `turystack-database` has one command per engine, run from the package
that holds the schema:

| Command | Reads | Does |
|---|---|---|
| `turystack-database postgres` | `drizzle.config.ts` | Applies the SQL files `drizzle-kit generate` wrote and the database lacks |
| `turystack-database dynamodb [--dry-run]` | `dynamodb.config.ts` | Creates and updates the DynamoDB tables; `--dry-run` only says the plan |

`--config <file>` reads another file. A `.ts` file needs Node 22.18 or later.

**Postgres** runs drizzle's own migrator over the journal `drizzle-kit migrate`
uses (`drizzle.__drizzle_migrations`, or `migrations` of the config), so a
database migrated before continues from where it is. `dbCredentials` takes a
`url`.

**DynamoDB** compares each table with its definition:

```ts
// dynamodb.config.ts
export default defineDynamodbMigration({
  tablePrefix: `${STAGE}-acme-`,
  tables: [
    IDEMPOTENCY_TABLE,                    // of @turystack/nestjs-idempotency/table
    ...dynamodbTablesOf(databaseSchema),  // of an adapter 'dynamodb', when there is one
    {
      indexes: { by_actor: { partitionKey: 'actor_id' } },
      name: 'audit_event',
      partitionKey: 'organization_id',
      pointInTimeRecovery: true,
      sortKey: { name: 'position', type: 'number' },
      ttlAttribute: 'expires_at',
    },
  ],
})
```

| Difference | What happens |
|---|---|
| A missing table | Created, on demand, tagged `turystack:managed-by` |
| A new index, provisioned billing, the expiry on or off, point-in-time recovery | Changed in place |
| Another key, on the table or on an index; another expiry attribute | Refused, before anything is written on any table |
| An index, or a table this command created, that left the definition | Reported and kept |

A change that would lose data is a script of its own, outside the project,
run alongside the deploy. Two runs at once are harmless. `endpoint` is the
local emulator's, with test credentials; on a stage, leave it out.

A table has one owner. The workers' `<stage>-<project>-idempotency-table`
belongs to `nestjs-events deploy` and never goes here.

## Adapters

`adapter` is a discriminated union: each engine brings its own config block and
its own schema builder, so choosing one and passing the other's schema does not
compile. Adding an engine is an entry in the record in `database.module.ts`,
never an edit to the branch that already serves the others.

Each engine's driver is an optional peer, imported only when that engine is the
one registered — the package's entry point loads with neither installed. The
PostgreSQL schema builder lives at `@turystack/nestjs-database/postgresql`
rather than the root for the same reason: everything it exports imports
`drizzle-orm` at module scope.

| Adapter | Driver peers | Notes |
|---|---|---|
| `'postgresql'` | `drizzle-orm`, `pg` | Drizzle `node-postgres` client — lazy pool, full pg column builder set via `schema.*` |
| `'dynamodb'` | `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb` | AWS SDK v3 document client — declared key paths, cursor pagination, a deliberately smaller repository |

### `'dynamodb'`

The peers are optional and loaded lazily: an app on PostgreSQL never installs
`@aws-sdk/client-dynamodb` or `@aws-sdk/lib-dynamodb`.

```ts
export const databaseSchema = defineDynamoDatabaseSchema((t) => ({
  audit_event: t.table({
    attributes: {
      actor_id: t.string(),
      audit_event_id: t.id('aud'), // made on insert; sorts by creation time
      metadata: t.map().optional(),
      occurred_at: t.string(),
      organization_id: t.string(),
    },
    key: { partition: 'organization_id', sort: 'audit_event_id' },
    indexes: { by_actor: { partition: 'organization_id', sort: 'actor_id' } },
  }),
}))

declare module '@turystack/nestjs-database' {
  interface DatabaseServiceRegistry
    extends InferDynamoDatabaseConfig<ReturnType<typeof databaseSchema>> {}
}
```

```ts
DatabaseModule.register((config) => ({
  adapter: 'dynamodb',
  dynamodb: {
    region: config.get('AWS_REGION'),
    tablePrefix: config.get('DYNAMODB_TABLE_PREFIX'),
    endpoint: config.get('DYNAMODB_ENDPOINT'), // DynamoDB Local, in tests
  },
  schemaResolver: databaseSchema,
}))
```

**A smaller repository, on purpose.** In PostgreSQL you declare columns and
query whatever you like; here you declare access paths and can only query
those. What the engine would merely simulate — by scanning — is absent from the
type instead of present and expensive.

Every read and every write by `where` also takes `reader` — required on a table that declares readers, refused on one that does not ([Readers](#readers)).

| Method | Notes |
|---|---|
| `findByIdOrThrow(key, error)` / `findById(key)` / `exists(key)` | `key` is the declared partition (and sort) attributes, nothing else |
| `findManyByKeys(keys)` | `BatchGetItem`, 100 per call; order not guaranteed |
| `findPage({ partition, index?, direction?, filter?, pagination, timeZone?, now? })` | Cursor mode only — page mode does not compile. `filter` reaches the sort key of the path read, as a key condition. Reads on past the 1 MB stop; the cursor is bound to table, index, order, partition and filter. It is base64url JSON `{ version: 1, signature, key }`: `signature` is a SHA-256 digest of those five, not a copy, and `key` is the resume key without the path's partition, which the request puts back — so neither a long partition nor a long filter can push it past query-dsl's `maxCursorLength`. What remains is bounded by DynamoDB (a sort key ≤ 1024 bytes, a partition key ≤ 2048). On a table read that fits (about 3200 characters at worst), unless the sort key holds over ~450 control characters, which JSON writes six bytes each. An index read also carries the table key (up to about 5900 characters). An item whose cursor still passes the cap throws at issue time instead of handing out a cursor the API would refuse. Each `key` value must have its attribute's declared type, and a key the engine still refuses on a read from a cursor (`ValidationException`, e.g. outside the filter's range) is a `BadRequestError` with `invalid_cursor`; a digest that does not match is `cursor_sort_mismatch`. An empty page hands back an edge cursor (`{ version: 1, signature, edge: 1 }`, no key) that reads from the end of the path, so turning around returns exactly the page before |
| `query({ index?, partition, sort?, direction?, limit?, cursor? })` | The native Query → `{ items, has_more, next_cursor? }`, snake_case like every other envelope. `index` accepts declared index names only. The cursor is `findPage`'s `{ version: 1, signature, key }`, its digest over table, index, order, partition and `sort`, so it stays within `maxCursorLength` and is refused like one (`invalid_cursor`, `cursor_sort_mismatch`) |
| `count({ index?, partition, sort? })` | Within one partition. There is no table-wide count |
| `insert` / `upsert` | `insert` fails with `ConflictError` (`database.duplicate_key`; in a transaction, `database.transaction_conflict`) on an existing key. `upsert` is one `UpdateItem`: every declared attribute set or removed as a put would, but `created_by` and `is_test` kept from the first write (`if_not_exists`) and `updated_by` stamped. A declared `updated_at` moves strictly forward, as below; a caller's `updated_at` is written only on a new key and restamped over an existing one. Inside a transaction it reads the version first (one consistent read) and conditions the queued update on it, so a write landing in between cancels the batch (`database.transaction_conflict`) |
| `insertMany` | `BatchWriteItem`, 25 per call — takes no condition, so it overwrites (the `is_test` mark included), and its `updated_at` (the clock, or the caller's) is not checked against the item it replaces: it is the seed/import path, not one to run beside `update(entity)` |
| `updateById(key, data)` | One `UpdateItem` `SET`, `updated_by` stamped, `is_test` refused — a missing key is created, with the mark of the operation. A declared `updated_at` moves strictly forward, as below, and a caller's `updated_at` is refused, as on PostgreSQL |
| `update(entity, { touch? })` | Writes back a loaded `TrackedEntity`, as on PostgreSQL — see below |
| `deleteById(key)` / `deleteManyByKeys(keys)` | The item it removed / nothing — a batch delete cannot say what existed |
| `toEntity(item)` | Hydrates with the registered entity, as every read and write does |

The three batch methods resend what the engine returns unprocessed, with
jittered backoff, for up to 30 s per batch call; past that they throw and say how much is left.
A key repeated in their input is sent once (the last item, for `insertMany`, at
the first one's position).

**`update(entity)`** follows [Writing an entity back](#writing-an-entity-back):
every read and write snapshots a `TrackedEntity`, and the update is one
`UpdateItem` that `SET`s the dirty attributes and `REMOVE`s the ones cleared to
`null`/`undefined`. Nothing dirty means no call, unless `touch: true`. The
write is conditioned on `attribute_exists` of the key, so a missing item is
`RecordNotFoundError` and is never created. When the table declares
`updated_at` and the entity carries it, the write is also conditioned on the
loaded `updated_at`, and a changed item is `DatabaseStaleRecordError` (409,
`database.stale_record`). Without one, the update is last-writer-wins. The
version is a `number` (epoch ms) or a `string` (`toISOString()`), stamped from
the application clock, and compared as the item stored it: an entity holding a
`Date` is conditioned on the raw value it was hydrated from, so an item
written in another ISO form (`+00:00`, no milliseconds) is not a false stale.
On `update(entity)` it is `max(now, loaded + 1 ms)`: the condition makes it
strictly increasing. `updateById`, `upsert`, and `update(entity)` of an entity
that does not carry the version, have no loaded value: they write the clock
conditioned on the stored version being older
(`attribute_not_exists(updated_at) OR updated_at < :now`), and on a refusal —
a write in the same millisecond, a writer whose clock is ahead — read it
again (consistently) and retry with `max(now, stored + 1 ms)` conditioned on
exactly what was read, up to 5 times, then `DatabaseStaleRecordError`. So
every update moves the version past the stored one, and an entity loaded
before it is always refused. A `string` version's fast path compares text, so
it orders correctly only in `toISOString()` form; one in another form costs
the retry, never a wrong write. `insert` stamps the clock on a new key when
the data leaves it out. Entity field names must be the attribute names, key
included. It throws inside `@Transactional`.

An unindexed filter cannot be asked for: `filter`'s keys are typed to the sort key of the path read, the key paths themselves are checked against the declared attributes at boot, and a call that reaches around the type is refused before any read.

A date filter on the sort key compares `toISOString()` text, so it holds only
when the key is stored in that exact form. A number range with both ends must
be inclusive on both (`>=10;<=20`) — `>=10;<20` has no key condition and is
refused.
Tables register `entity` only — `softDelete` is refused, because a filter here
is paid for after the read.

Absent, and why: `findMany`/`findFirst` (an arbitrary relational read),
`update`/`delete` by predicate (the engine has no write-by-predicate), a
table-wide `count`, and `upsertMany` (`upsert` keeps `created_by` through
`UpdateItem`, which has no batch form; the bulk path is `insertMany`, which
overwrites).

Pagination is cursor-only. There is no `page`, no `offset` and no `total_items`,
because the only honest way to produce them is to walk the table — pair
`findPage` with `CursorPaginationSchema` from `@turystack/query-dsl`.

**Transactions are a batch, not an open handle.** `@Transactional` collects the
writes and sends one `TransactWriteItems` before it returns. Three things it
refuses rather than approximates:

- a read inside the operation does not see the buffered writes, so `updateById`,
  `update(entity)` and `deleteById` throw inside a transaction — their contract is to return the
  resulting item, and there is none until the flush;
- more than 100 buffered writes fails, because splitting the batch would stop
  being atomic;
- `@Transactional('serializable')` throws — this engine has no isolation levels,
  and ignoring the argument would be worse than refusing it.
