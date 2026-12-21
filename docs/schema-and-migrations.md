# Schema and migrations

How a host declares its tables to Rowtide, what the schema version covers,
and what happens on a device and on the server when it changes. It ends
with how to add a table or column and ship it while old pages are open.

## Declaring the schema

Rowtide imports no schema library. The host hands it four things, all
built once per object kind and shared by the Durable Object and the
browser ([`shared/define.ts`](../examples/shared/define.ts)):

- **A `SchemaReader`** (core): whether a value is a table, its SQL name, its
  primary key's SQL column names (exactly one key per table) and its
  columns by key with their SQL names.
- **A `SqlBuilder`** (cloudflare): `sql`, `raw`, `join` and `and`, which
  build fragments with bound values. The server reads visible rows with it.
  Drizzle's `sql`, `sql.raw`, `sql.join` and `and` fit as they are.
- **Migrations** (`CopyMigrations`): a journal of `{ idx, tag }` entries and
  the SQL of each, keyed `m0000`, `m0001` and so on. Statements within one
  entry are separated by `--> statement-breakpoint`. This is drizzle-kit's
  layout; the examples build it with their `migrations([...])` helper.
- **Visibility rules**, compiled by `compileVisibility(schema, roles,
  entries, reader)`. Every table of the schema needs an entry: a rule, or
  `notSent(reason)`. Nothing is sent by default.

A rule names, per role, the rows (`all` or a condition), the columns (by
key; all when omitted), whether the role holds only its own rows
(`scoped`, with the rule's `scope` column) and columns sent as an
expression (`masked`). It may also name `dependsOn` tables, whose writes
change which rows are visible, and `history` rows kept out of replicas.
From [`workspace/definition.ts`](../examples/workspace/definition.ts):

```ts
documents: visibility(documents, {
  roles: {
    owner: { rows: all },
    member: { rows: () => eq(documents.shared, true), columns: ["id", "title", "shared"] },
  },
}),
assignments: visibility(assignments, {
  roles: { owner: { rows: all }, member: { rows: all, scoped: true } },
  scope: { column: assignments.userId, is: "userId" },
}),
```

`compileVisibility` throws at start-up for a table without an entry, an
unknown role or column, a masked key column, a dependency outside the
schema, or a ruled table whose name starts with `_`. Rowtide treats
tables whose names start with `_` as its own and never syncs them.

## The schema version

`syncSchemaVersion(tags, rules)` names the schema a replica is built for:

```ts
syncSchemaVersion(
  definition.migrations.journal.entries.map((entry) => entry.tag),
  definition.sync.tables.values(),
);
```

The result is `<number of migrations>.<hash>`. The hash covers:

- every migration tag, in order (tags only, not the SQL);
- each ruled table's name and key;
- each role, the SQL names of the columns it is sent, and its masked
  columns when it has any;
- the replica format Rowtide builds (`SYNC_COPY_FORMAT`).

Row conditions, `scope`, `dependsOn`, `history`, `notSent` tables and
method code are not part of it. Editing a migration that shipped without
changing its tag does not change the version either; add a new entry
instead. The device code and the server must compute the same string, so
both use the same definition.

A replica's label is `<schema version>:<role>` (`syncCopySchema`). The
device sends it with `sync`; the server compares it with its own.

## On a device

No migration ever runs over an existing replica. When a replica opens,
the store reads its header. If the person, object or schema version
differs from the device code's, the file is deleted and built again:

1. The device code's migrations run in order on an empty database, in one
   transaction. A statement containing `-- objects only` (`OBJECT_ONLY`) is
   skipped: use it for tables only the server has. A failing statement
   throws `CopyMigrationError` and the file is removed.
2. The fresh replica has no label, so its `sync` gets a snapshot.
3. If the snapshot's schema version matches the device code's, it is
   applied and the replica catches up as usual.
4. If it doesn't, the replica is emptied and stops in `schema-mismatch`.
   Its queries and instant writes answer `not-ready`, so the host reads and
   writes through its server. When the server's migration count is higher
   than the device's, the hub stops every replica with `reload` and the tab
   calls `onReload`; pass it to `startDeviceSync` to ask the person to
   reload. Otherwise the replica tries again after ten minutes.

Writes still waiting for the server when a replica stops settle with an
`unavailable` error.

## On the server

Rowtide keeps three tables in each Durable Object's SQLite, created by
`createSyncTables(sql)` (or from `SYNC_TABLES_SQL` in the host's own
migrations):

| Table | Holds |
| --- | --- |
| `_sync_version` | One row: the current version `v`, when it was raised, and `pruned`, the version through which the log may be gone |
| `_changes` | One entry per written row of a ruled table per version: table, row ID, deleted, time and scope |
| `_mutations` | Receipts: caller, mutation ID, result, time and version |

`reconcileTriggers(storage, rules)` runs on every start, after the
migrations and `createSyncTables`. It creates the three `_log_<table>_*`
triggers of each ruled table, replaces any whose SQL differs and drops
those of tables that lost their rule. It throws when a ruled table doesn't
exist or its key in SQLite differs from the schema's. It runs on every
start because a table rebuild drops a table's triggers silently.

## Adding a table or a column

1. Add a migration entry with a new tag. Never edit an entry that shipped.
2. Change the schema objects to match, and give a new table an entry in
   the rules: a rule or `notSent(reason)`.
3. For a column, decide which roles are sent it. A role without a
   `columns` list is sent every column. A NOT NULL column without a default
   that a role isn't sent gets a filler value in that role's replicas;
   nothing on the device should read it.
4. If a data migration writes ruled tables that already have triggers,
   call `raiseVersion` in its transaction first, as every write must.

The new tag changes the schema version, so every replica is rebuilt and
takes a snapshot, which includes any rows the migration wrote.

## Deploying while old pages are open

The source supports these cases:

- **Old page, new object.** The old replica's label no longer matches, so
  the server sends a snapshot whose schema the old code doesn't share. The
  replica stops in `schema-mismatch`, or asks for a reload when the server
  has more migrations. Until then the page reads and writes through the
  server, so the server's methods must accept what the old page sends.
- **New page, old object.** The snapshot carries the older schema. The
  replica stops and retries after ten minutes; it asks for no reload,
  since the server has fewer migrations.
- **Two builds of the hub.** A shared worker belongs to one build. Tabs
  of the old build keep the old hub. The holder lock is shared by every
  build, so only the hub whose tab holds it has replicas; tabs of the other
  build answer `not-ready` and read from the server. A tab whose
  `transportVersion` differs from its hub's sees `ended: "other-build"`.
- **Sync protocol.** A device below the server's oldest protocol gets
  `reload`. A device newer than the server gets `unavailable` and tries
  again later.

A change to rules only (same migrations) keeps the migration count, so
old pages stop their replicas without a reload prompt and read from the
server until they are reloaded.
