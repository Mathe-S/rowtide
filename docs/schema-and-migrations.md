# Schema and migrations

How a host declares its tables to Rowtide, what the schema version covers,
and what happens on a device and on the server when it changes. It ends
with how to add a table or column and ship it while old pages are open.

## Declaring the schema

With [the kit](./kit.md#describe-the-object), `defineObject` takes your Drizzle
tables, their migrations and who sees what, and the Durable Object and the browser
both import the result. The rest of this section is what it hands to the engine.

The engine imports no schema library. A host without the kit gives it these four
things itself, best from one module that both sides import:

- **A `SchemaReader`** (core): whether a value is a table, its SQL name, its
  primary key's SQL column names (exactly one key per table) and its
  columns by key with their SQL names.
- **A `SqlBuilder`** (cloudflare): `sql`, `raw`, `join` and `and`, which
  build fragments with bound values. The server reads visible rows with it.
  Drizzle's `sql`, `sql.raw`, `sql.join` and `and` fit as they are.
- **Migrations** (`ReplicaMigrations`): a journal of `{ idx, tag }` entries and
  the SQL of each, keyed `m0000`, `m0001` and so on. Statements within one
  entry are separated by `--> statement-breakpoint`. This is drizzle-kit's
  layout. `defineObject` takes it as drizzle-kit wrote it, or as a list of
  `{ tag, sql }`. The
  device code carries them too, so put no private data in one.
- **Visibility rules**, compiled by `compileVisibility(schema, roles,
  entries, reader)`. Every table of the schema needs an entry: a rule, or
  `notSent(reason)`. Nothing is sent by default.

A rule names, per role, the rows (`all` or a condition), the columns (by
key; all when omitted), whether the role holds only its own rows
(`scoped`, with the rule's `scope` column) and columns sent as an
expression (`masked`). It may also name `dependsOn` tables, whose writes
change which rows are visible, and `history` rows kept out of replicas
([visibility rules](./auth-and-visibility.md#visibility-rules)). Two of the
rules in [the workspace example](../examples/workspace/workspace.ts), written out
with the kit's `visibility`:

<!-- excerpt: examples/excerpts/worker/auth-and-visibility.ts#some-rules -->
```ts
documents: visibility(documents, {
  roles: {
    owner: { rows: all },
    // `owner_note` is never sent to a member.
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

<!-- excerpt: examples/excerpts/worker/schema-and-migrations.ts#version -->
```ts
import { syncSchemaVersion } from "@rowtide/sync/core";

const version = syncSchemaVersion(
  definition.migrations.journal.entries.map((entry) => entry.tag),
  definition.sync.tables.values(),
);
```

The result is `<number of migrations>.<hash>`. The hash covers:

- every migration tag, in order (tags only, not the SQL);
- each ruled table's name and key;
- each role, the SQL names of the columns it is sent, and its masked
  columns when it has any;
- the replica format Rowtide builds (`SYNC_REPLICA_FORMAT`).

Row conditions, `scoped`, `scope`, `dependsOn`, `history`, a masked
column's expression, `notSent` tables and method code are not part of it.
After such a change, replicas keep the rows they hold until those rows are
written or their table is reconciled, unless you name it
([changing a rule](#changing-a-rule)). To replace every replica, add a
migration entry with a new tag. Editing a migration that shipped without
changing its tag does not change the version either; add a new entry
instead. The device code and the server must compute the same string, so
both use the same definition.

A replica's label is `<schema version>:<role>` (`syncReplicaSchema`). The
device sends it with `sync`; the server compares it with the one for the
caller's role now, and answers a different one with a snapshot.

## On a device

No migration ever runs over an existing replica. When a replica opens,
the store reads its header. If the person, object or schema version
differs from the one being opened, the replica is built again. The
same goes for a file that is damaged, that the disk failed to read three times
in a row, or that has a replica format this build can't upgrade. When only the
schema version differs, the writes saved in it are put into the new replica
([below](#writes-that-wait-across-a-deploy)), and the change happens in the same
file and in one transaction: until it is whole, the old replica and its writes are
there. A full disk, or a write to it that fails, deletes nothing: the replica
stays as it was, and is opened again later.

1. The device code's migrations run in order on an empty database, in one
   transaction. A statement containing `-- objects only` (`OBJECT_ONLY`) is
   skipped: use it for tables only the server has. Every other statement
   runs, so it must work on an empty database. A failing statement throws
   `ReplicaMigrationError` and the file is removed.
2. The fresh replica has no label, so its `sync` gets a snapshot.
3. If the snapshot's schema version matches the device code's, it is
   applied and the replica catches up as usual.
4. If it doesn't, the replica is emptied and stops in `schema-mismatch`.
   Its queries and instant writes answer `not-ready`, so the host reads and
   writes through its server. When the server's migration count is higher
   than the device's, the hub stops every replica with `reload` and the tab
   calls `onReload`; pass it to `startDeviceSync` to ask the person to
   reload. Otherwise the replica tries again after ten minutes.

### Triggers, CHECKs and generated columns

A replica has everything your migrations make, but the object's rows arrive
finished: its triggers and CHECKs have been over them.

- **Triggers** of yours run on a device only while an instant write runs
  there, each time it runs. They don't run when a snapshot or a change from
  the server is applied, or when a waiting write is undone. What a trigger
  writes comes from the server as rows, like any other. So a table that only a
  trigger fills has rows on a device when it has a rule, and otherwise only
  what waiting writes put there.
- **CHECKs** hold for an instant write too: one that breaks a CHECK isn't
  local and goes to the server, which decides. The server's rows aren't
  checked again. A CHECK over a column the role isn't sent sees that column's
  filler value ([below](#adding-a-table-or-a-column)), and SQLite looks at it
  when a write inserts a row or changes a column the CHECK names. Such a write
  may run on the server only.
- **Generated columns** (`GENERATED ALWAYS AS`) are worked out by the device's
  own SQLite; the value the server sends is left out. When one is made of a
  column that a role isn't sent, it is made of the filler there and differs
  from the server's. Leave it out of that role's `columns` too. Otherwise the
  device shows the wrong value, and [a check](./recovery.md#a-replica-that-differs-from-the-server)
  finds a difference that no snapshot mends.
- **Foreign keys** aren't enforced on a device, and don't cascade there.
- **Virtual tables** (FTS5, say) can't have a rule, and nothing fills them from
  the server's rows or takes back what a trigger put in them. Mark their
  statements, and those of their triggers, `-- objects only`.

## Writes that wait across a deploy

Someone writes on a train, you deploy, and they come back online. Their page
has the old code, the server the new. No write goes out then: the link waits
for the server to name its schema version, and the page is asked to reload. The
tab that made the writes hears `kept`, so there is nothing to warn about.

The reloaded page has the new code. Before it runs a waiting write it hands it
to `migrateWrite`, in the runner you give `createReplicaRunner`:

<!-- excerpt: examples/excerpts/browser/writes.tsx#migrate-write -->
```ts
export const migrateWrite: MigrateWrite = ({ method, args }, from) => {
  // The fourth migration came with `items.rename` taking `name` instead of `title`.
  if (method === "items.rename" && (from.migrations ?? 0) < 4) {
    const { id, title } = args as { id: string; title: string };
    return { method, args: { id, name: title } };
  }
  // Pins are gone: there is nothing to do any more.
  if (method === "items.pin") return null;
  return { method, args };
};
```

- **It gets the write and `from`**: the `schemaVersion` it was made for and how
  many `migrations` that had (null when the version isn't one Rowtide made). A
  page may skip releases, so compare with `<`, and handle every release whose
  writes may still wait.
- **It returns the method and arguments the server takes now.** The ID and the
  time stay. So a write that had already run is answered from its receipt, and
  doesn't run again in its new form.
- **After a rollback it is the older code that gets the newer code's writes.**
  `from.migrations` is then more than its own. It can't know what changed since,
  so a write that goes on as it was may be refused by the server, and the person
  is told.
- **It returns null when the write means nothing any more.** The write is undone
  and the person is told: a late outcome, `refused` with `too_old_schema`. If it
  may have been sent, the server is asked first whether it ran.
- **Without it**, every write goes on as it was. That is right as long as your
  methods still take what they took. When you change a method's arguments
  without a migration, the schema version stays the same and `migrateWrite`
  isn't asked: keep taking the old form, or add a migration entry.
- **It must not throw.** One that does leaves the replica closed and the writes
  in it, and the page reads from the server until a build comes that can. The
  same holds while the device code can't be loaded. You hear of both in
  `onProblem`.

Keep the cases for as long as you accept old writes (`savedWrites.maxAgeMs`,
seven days), and test them with arguments as the old code made them.

## On the server

Rowtide keeps its own tables in each Durable Object's SQLite, created by
`createSyncTables(sql)` (or from `SYNC_TABLES_SQL` in the host's own
migrations; `reconcileTriggers` creates the last one, for rules with a
revision):

| Table | Holds |
| --- | --- |
| `_sync_version` | One row: the current version `v`, when it was raised, and `pruned`, the version through which the log may be gone |
| `_changes` | One entry per written row of a ruled table per version: table, row ID, deleted, time, and scope before and after |
| `_mutations` | Receipts: caller, mutation ID, result, time and version |
| `_sync_meta` | The object's life, the rules' revision it last ran and, with the kit, the SQL of its rules |

The first version is the time in milliseconds, not 0, and versions rise by
one from there. An object whose storage is deleted and used again is then
past every version a device holds from before, as long as it had fewer than
one commit per millisecond, and that device drops the rows of the first
life. Don't start `_sync_version` at 0 in migrations of your own, and
don't read anything but order into a version.

The kit's object makes these tables by itself, and keeps which of your migrations have
run in a table `_migrations`.

Call `reconcileTriggers(storage, rules)` on every start, after the
migrations and `createSyncTables`. It creates the three `_log_<table>_*`
triggers of each ruled table, replaces any whose SQL differs and drops
those of tables that lost their rule. It throws when a ruled table doesn't
exist or its key in SQLite differs from the schema's. Every start needs it
because a table rebuild drops a table's triggers silently, and because it
turns `recursive_triggers` on, which lasts only as long as the object's
connection. Without it SQLite runs no delete trigger for the row that
`INSERT OR REPLACE` takes away, and the person who held that row would keep
it. Triggers of your own run by the same setting: one that writes the table
it watches now runs itself, and without a `WHEN` that ends it every such
write fails ("too many levels of trigger recursion"). An `updated_at`
trigger needs `WHEN NEW.updated_at IS OLD.updated_at`, say. It makes no
difference to the log whether your triggers run before Rowtide's or after.
A table whose writes can set off another write of it, through a trigger of
yours or a foreign key that acts, gets longer triggers for that. So add your
triggers in a migration, before `reconcileTriggers` looks for them.

## Changing a rule

A change to which columns a role is sent, or which it is sent masked, changes
the schema version, and replicas are replaced. A change to a row condition,
`scoped`, `scope`, `history` or the expression of a mask doesn't. Give the
rules a `revision`, any text, and change it with every such change:

<!-- excerpt: examples/excerpts/worker/schema-and-migrations.ts#revision -->
```ts
/** Any text; another one after each change of what a rule lets through. */
const rules = { ...definition.sync, revision: "members see shared documents only" };

export const start = (storage: DurableObjectStorage) => reconcileTriggers(storage, rules);
```

(`rulesRevision` in the kit, whose object also
[notices when you forget it](./kit.md#when-you-change-a-rule).) The first time an object
starts with another revision, `reconcileTriggers` raises the version and has
every device compare its rows with the ones it may hold at its next `sync`:
rows no longer allowed leave the replica, and the rest are fetched again,
with their masks as they are now. That costs each device about as much as a
snapshot, once. The first revision you set counts as a change too.

After rolling back to a build from before the change, deploy it again with a
new text. The devices were sent rows under the old rules in between, and a
build on 0.2.0-beta.0 or older can't leave a note of that.

A device hears of it when it next connects. After a deploy that is at once,
since a deploy closes every socket.

## Adding a table or a column

1. Add a migration entry with a new tag. Never edit an entry that shipped.
2. Change the schema objects to match, and give a new table an entry in
   the rules: a rule or `notSent(reason)`.
3. For a column, decide which roles are sent it. A role without a
   `columns` list is sent every column. A NOT NULL column without a default
   that a role isn't sent gets a filler value in that role's replicas, and
   any other its default or null; nothing on the device should read it. A
   column that holds a blob can't be sent: reading its rows throws.
4. If a data migration writes ruled tables that already have triggers,
   call `raiseVersion` in its transaction first, as every write must.

The new tag changes the schema version, so every replica is rebuilt and
takes a snapshot, which includes any rows the migration wrote.

## Deploying while old pages are open

Each case, and what happens:

- **Old page, new object.** The old replica's label no longer matches, so
  the server sends a snapshot whose schema the old code doesn't share. The
  replica stops in `schema-mismatch`, or asks for a reload when the server
  has more migrations. Until it reloads, the page reads and writes through
  the server, so the server's methods must accept what the old page sends.
- **New page, old object.** The snapshot carries the older schema. The
  replica stops and tries again after ten minutes. It asks for no reload,
  since the server doesn't have more migrations.
- **Two builds on one hub.** When the deploy leaves the shared worker's URL as
  it was, as one that only adds a migration may, tabs of both builds share the
  hub. The replica is of the version the server names. The tabs with that code
  have it, and [only older ones](./recovery.md#two-schema-versions-on-one-hub)
  are asked to reload.
- **Two builds of the hub.** When the new build's shared worker has another
  URL (a hashed file name does that), tabs of the old build keep the old hub.
  The holder lock must be the same in every build, so only the hub whose tab holds it
  has replicas; in tabs of the other build, queries answer `not-ready` and
  the host reads from the server. The page opened last
  [gets them for its build](./recovery.md#two-builds-open-at-once). A tab whose `transportVersion` differs
  from its hub's sees `ended: "other-build"`.
- **Sync protocol.** A device below the server's oldest protocol gets
  `reload`. A device newer than the server asks again in the protocol before
  its own ([the table](./protocol.md#which-protocol)).

A rules change that changes the version but adds no migration keeps the
migration count, so old pages stop their replicas without a reload prompt
and read from the server until they are reloaded. Pages of the new build have
the replicas meanwhile, on the same hub too.
