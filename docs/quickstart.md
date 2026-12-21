# Quickstart

This guide goes from an empty project to one synced table: a board of
notes kept in a Durable Object, copied into a SQLite replica in each
browser, and written to optimistically. Every step mirrors a file of the
[notes example](../examples/notes/definition.ts), so you can read the whole
code beside each excerpt. Rowtide is alpha; expect the API to change.

Rowtide supplies the change log, visibility, snapshots, receipts, socket
delivery, the replica, the hub and the React hooks. The host keeps its
schema, methods, Durable Object, routes, sign-in and worker files. The
examples keep that part in [`examples/shared/`](../examples/shared/define.ts);
copy the folder as a starting point. [Architecture](./architecture.md)
explains how the pieces fit.

## 1. Install

```sh
pnpm add @rowtide/sync @sqlite.org/sqlite-wasm
pnpm add drizzle-orm react react-dom
pnpm add -D vite wrangler @cloudflare/workers-types
```

Rowtide imports no schema library; the examples use Drizzle. React is an
optional peer, needed only for `@rowtide/sync/react`.

## 2. Teach Rowtide your schema library

Mirrors [`shared/define.ts`](../examples/shared/define.ts). A
`SchemaReader` tells Rowtide how to read a table, and a SQL builder lets it
build row queries with bound values. Drizzle's functions fit as they are.

```ts
import { and, getTableColumns, getTableName, is, sql } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { SchemaReader } from "@rowtide/sync/core";

const drizzleTables: SchemaReader<SQLiteTable> = {
  isTable: (value): value is SQLiteTable => is(value, SQLiteTable),
  name: getTableName,
  primaryKey(table) {
    // The key's SQL column names, from getTableConfig(table); one key per table.
  },
  columns: getTableColumns,
};
export const drizzleSql = { sql, raw: sql.raw, join: sql.join, and };
```

The example's `defineSync` passes the schema, roles and rules to
`compileVisibility` with this reader, and its `schemaVersionOf` passes the
migration tags and compiled rules to `syncSchemaVersion`. See
[Schema and migrations](./schema-and-migrations.md).

## 3. Describe the object

Mirrors [`notes/definition.ts`](../examples/notes/definition.ts). One
definition holds the tables, migrations, visibility rules and methods. The
Durable Object and the browser both load it, so a write runs the same
handler on the server and in a replica.

```ts
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, migrations, text, visibility, type ObjectDefinition } from "../shared/define";

export const notes = sqliteTable("notes", { id: textColumn("id").primaryKey(), /* … */ });
export const schema = { notes };

export const notesDefinition: ObjectDefinition<typeof schema> = {
  kind: "notes",
  schema,
  migrations: migrations([{ tag: "0000_notes", sql: `CREATE TABLE notes (…)` }]),
  sync: defineSync(schema, {
    roles: ["writer"],
    roleOf: () => "writer",
    tables: { notes: visibility(notes, { roles: { writer: { rows: all } } }) },
  }),
  methods: {
    list: { type: "query", run: (ctx) => ctx.db.select().from(notes).all() },
    add: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        const id = text(args, "id", 40); // the tab chooses the ID
        ctx.db.insert(notes).values({ id, author: ctx.caller.userId, body: text(args, "body", 500), createdAt: ctx.now, updatedAt: ctx.now }).run();
        return id;
      },
    },
  },
};
```

`instant: true` lets a tab run the mutation in its replica first. A check
that needs what only the server knows runs behind `ctx.onServer`; the
server then refuses and the replica undoes the write.

## 4. Run the methods over a replica

Mirrors [`shared/device.ts`](../examples/shared/device.ts).
`createCopyRunner` turns the definition into a `CopyRunner`. A replica's
storage has the shape of a Durable Object's (`sql.exec` and
`transactionSync`), so Drizzle's `durable-sqlite` driver runs the handlers
unchanged. [`shared/tracking.ts`](../examples/shared/tracking.ts) records
which tables a handler read and wrote.

```ts
return createCopyRunner<Caller>({
  kind: definition.kind,
  schemaVersion: schemaVersionOf(definition),
  migrations: definition.migrations,
  verdict: (role, read) => {
    for (const table of read) if (!rules.tables.get(table)?.roles.has(role)) return "unruled";
    for (const table of read) if (rules.tables.get(table)!.history) return "history";
    return null;
  },
  query(name) { /* the query handler, reporting the tables it read */ },
  instant: ["add", "edit", "remove"], // the methods marked instant
  mutation(name) { /* the instant handler, reporting reads and writes */ },
  refusal: (error) => (error instanceof Refusal ? { code: error.code } : null),
});
```

A result stands for the server's only when every table the method touched
is sent to the replica's role. Anything else goes to the server.

## 5. The Durable Object

Mirrors [`shared/sync-object.ts`](../examples/shared/sync-object.ts) and
[`notes/worker.ts`](../examples/notes/worker.ts). On start it runs the
migrations, creates Rowtide's tables and brings the change-log triggers in
line with the rules:

```ts
void ctx.blockConcurrencyWhile(async () => {
  ctx.storage.transactionSync(() => {
    this.#migrate();
    createSyncTables(ctx.storage.sql);
    reconcileTriggers(ctx.storage, definition.sync);
  });
});
```

A mutation answers a retry from its receipt, then runs in one transaction
that raises the version, runs the handler and records the receipt. After
the commit, `afterCommit` sends each synced socket what its role may see:

```ts
const recorded = readReceipt(sql, caller.identity, id);
if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
({ version, value } = this.ctx.storage.transactionSync(() => {
  const raised = raiseVersion(sql, serverNow);
  const result = method.run(this.#context(caller, now), args);
  recordReceipt(sql, caller.identity, id, result, raised, serverNow, RECEIPT_MS);
  return { version: raised, value: result };
}));
this.#sync.afterCommit(new Map(written.map((table) => [table, { table }])), version, written.sort());
```

The notes Worker binds one class per object kind:

```ts
export class NotesObject extends SyncObject<typeof schema, Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, notesDefinition);
  }
}
```

## 6. Routes and Wrangler

Mirrors [`shared/worker.ts`](../examples/shared/worker.ts) and
[`notes/wrangler.jsonc`](../examples/notes/wrangler.jsonc). The Worker
forwards four routes to the object: `GET /live/<kind>/<name>` (the socket),
`GET …/snapshot`, `POST …/catch-up` and `POST /api/<kind>/<name>/call` (one
query or confirmed write). [Setup](./setup.md#cloudflare-workers) covers the
config.

## 7. The two browser workers

The SQLite worker holds the replicas; the shared worker runs the hub, one
per origin. Mirrors [`notes/src/device.ts`](../examples/notes/src/device.ts),
[`notes/src/sqlite-worker.ts`](../examples/notes/src/sqlite-worker.ts) and
[`notes/src/shared-worker.ts`](../examples/notes/src/shared-worker.ts):

```ts
// device.ts: device code by kind, loaded on first use
export const loaders: DeviceCodeLoaders<"notes", Caller> = {
  notes: async () => {
    const [{ deviceRunner }, { notesDefinition }] = await Promise.all([import("../../shared/device"), import("../definition")]);
    return deviceRunner(notesDefinition);
  },
};
// sqlite-worker.ts
serveHolder(self, appNames("rowtide-notes"), loaders);
// shared-worker.ts
serveHub(self, appNames("rowtide-notes"));
```

[`serveHolder`](../examples/shared/browser/holder.ts) wraps `CopyHolder`
and `serveRpc`. [`serveHub`](../examples/shared/browser/hub.ts) wraps
`SyncHub` with the host's `HubApp`: its names, socket protocol
([`wire.ts`](../examples/shared/browser/wire.ts)), URLs and what a token
says.

## 8. Start the tab client

Mirrors [`shared/browser/tab.ts`](../examples/shared/browser/tab.ts) and
[`notes/src/app.ts`](../examples/notes/src/app.ts). The host names both
worker files, so its bundler emits them:

```ts
workers: {
  shared: () => new SharedWorker(new URL("./shared-worker.ts", import.meta.url), { type: "module", name: names.sharedWorker }),
  sqlite: () => new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module", name: names.sqliteWorker }),
},
```

`startSync` passes them to `startDeviceSync` with the person, a token
source and `signOuts(names.signOut)`.

## 9. Read and write in React

Mirrors [`shared/browser/react.tsx`](../examples/shared/browser/react.tsx)
and [`notes/src/main.tsx`](../examples/notes/src/main.tsx):

```tsx
const sync = useSync(app, person); // starts sync in an effect, by dynamic import
const replica = useReplica(app, sync, "notes", "board"); // sync.open(spec), copyReader(handle)
const notes = useLiveQuery<Note[]>(app.session, BOARD, replica, "list", {});
const outcome = await write(app.session, BOARD, replica, "add", { id: crypto.randomUUID(), body });
```

`useLiveQuery` reads the replica with `useCopyQuery` and asks the server
while the answer isn't local. `write` calls `reader.write`; an answer that
isn't local becomes a confirmed write over HTTP, followed by
`reader.reached(version)`.

## Run the notes example

From the repository root:

```sh
pnpm install
pnpm pack:candidate
```

Copy `examples/` and the tarball to a directory outside the repository,
point the `@rowtide/sync` dependency in its `package.json` at the tarball's
file name, then:

```sh
pnpm install
pnpm dev:notes
```

Open the address `wrangler dev` prints and sign in with any short lowercase
name in two browser profiles. `pnpm verify:examples` does all of this in a
temporary directory and runs both examples in Chromium.
