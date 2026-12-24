# Quickstart

This guide goes from an empty folder to one synced table: a board of
notes kept in a Durable Object, copied into a SQLite replica in each
browser, and written to optimistically. The files are those of the
[notes example](../examples/notes/definition.ts), with a shorter page.
Rowtide is in beta; expect the API to change.

Rowtide supplies the change log, visibility, snapshots, receipts, socket
delivery, the replica, the hub and the React hooks. The host keeps its
schema, methods, Durable Object, routes, sign-in and worker files. The
examples keep the part an application writes once in
[`examples/shared/`](../examples/shared/define.ts), and this guide copies
that folder as a starting point. [Architecture](./architecture.md)
explains how the pieces fit.

## 1. Install

You need Node, pnpm and git. In an empty folder:

```sh
pnpm add @rowtide/sync @sqlite.org/sqlite-wasm@3.54.1-build1
pnpm add drizzle-orm react react-dom
pnpm add -D vite wrangler typescript @cloudflare/workers-types @types/react @types/react-dom
pnpm pkg set type=module
```

Keep the SQLite version: it is the one Rowtide 0.2.0-beta.8 depends on, and
3.55 doesn't type-check beside it. pnpm may warn that it ignored the build
scripts of `esbuild` and `workerd`; this guide works without them.

Rowtide imports no schema library; the examples use Drizzle. React is an
optional peer, needed only for `@rowtide/sync/react`.

## 2. Copy the shared files

The package doesn't hold the examples, so take them from the repository, at
the tag of the version you installed. Still in your folder:

```sh
git clone --depth 1 --branch v0.2.0-beta.8 https://github.com/Mathe-S/rowtide.git ../rowtide
cp -R ../rowtide/examples/shared ../rowtide/examples/tsconfig*.json .
mkdir -p notes/src
cp ../rowtide/examples/notes/index.html ../rowtide/examples/notes/vite.config.ts ../rowtide/examples/notes/wrangler.jsonc notes/
```

You now have `shared/` and three TypeScript configs, and in `notes/` a
page, a Vite config and a Wrangler config. [Setup](./setup.md) explains
both configs. The steps below write the rest of `notes/`: `definition.ts`,
`worker.ts` and five files in `src/`. Steps 4 and 5 have no file to
write: they show what `shared/` does.

[`shared/define.ts`](../examples/shared/define.ts) teaches Rowtide your
schema library. A `SchemaReader` tells it how to read a table, and a SQL
builder lets it build row queries with bound values. Drizzle's functions
fit almost as they are:

<!-- excerpt: examples/shared/define.ts#quickstart-schema-reader -->
```ts
const drizzleTables: SchemaReader<SQLiteTable> = {
  isTable: (value): value is SQLiteTable => is(value, SQLiteTable),
  name: getTableName,
  primaryKey(table) {
    const config = getTableConfig(table);
    const single = config.columns.filter((column) => column.primary).map((column) => column.name);
    const composite = config.primaryKeys.map((key) => key.columns.map((column) => column.name));
    if (single.length + composite.length !== 1) throw new Error(`Table ${config.name} needs exactly one primary key`);
    return composite[0] ?? single;
  },
  columns: getTableColumns,
};

/** Rowtide builds its row queries with these. */
export const drizzleSql = { sql, raw: sql.raw, join: sql.join, and };
```

The example's `defineSync` passes the schema, roles and rules to
`compileVisibility` with this reader, and its `schemaVersionOf` passes the
migration tags and compiled rules to `syncSchemaVersion`. See
[Schema and migrations](./schema-and-migrations.md).

## 3. Describe the object

Write `notes/definition.ts`. One definition holds the tables, migrations,
visibility rules and methods. The Durable Object and the browser both load
it, so a write runs the same handler on the server and in a replica.

<!-- excerpt: examples/notes/definition.ts#quickstart-definition -->
```ts
import { asc, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, migrations, Refusal, text, visibility, type MethodContext, type ObjectDefinition } from "../shared/define";

export const notes = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  author: textColumn("author").notNull(),
  body: textColumn("body").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const schema = { notes };
type NotesSchema = typeof schema;
type Ctx = MethodContext<NotesSchema>;

export type Note = { id: string; author: string; body: string; createdAt: number; updatedAt: number };

const NOTE_ID = /^[a-z0-9-]{8,40}$/;

/**
 * Words the board refuses. Only the server has the list (here: one word),
 * so a replica accepts the note at once and the server's refusal undoes it.
 */
function moderate(ctx: Ctx, body: string) {
  if (ctx.onServer && /\bspam\b/i.test(body)) throw new Refusal("invalid_args", "The board doesn't take that word.");
}

export const notesDefinition: ObjectDefinition<NotesSchema> = {
  kind: "notes",
  schema,
  migrations: migrations([
    {
      tag: "0000_notes",
      sql: `CREATE TABLE notes (
  id TEXT PRIMARY KEY NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
    },
  ]),
  sync: defineSync(schema, {
    roles: ["writer"],
    // Everyone with a valid token writes on the board.
    roleOf: () => "writer",
    tables: { notes: visibility(notes, { roles: { writer: { rows: all } } }) },
  }),
  methods: {
    list: {
      type: "query",
      run: (ctx) => ctx.db.select().from(notes).orderBy(asc(notes.createdAt), asc(notes.id)).all(),
    },
    add: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        // The tab chooses the ID, so the replica's row and the server's are the same row.
        const id = text(args, "id", 40);
        if (!NOTE_ID.test(id)) throw new Refusal("invalid_args", "id must be a note ID");
        const body = text(args, "body", 500);
        moderate(ctx, body);
        ctx.db.insert(notes).values({ id, author: ctx.caller.userId, body, createdAt: ctx.now, updatedAt: ctx.now }).run();
        return id;
      },
    },

  },
};
```

`instant: true` lets a tab run the mutation in its replica first. A check
that needs what only the server knows runs behind `ctx.onServer`; the
server then refuses and the replica undoes the write. The
[example's file](../examples/notes/definition.ts) also has `edit` and
`remove`, which use the `eq` import.

## 4. How the methods run over a replica

[`shared/device.ts`](../examples/shared/device.ts) turns the definition
into a `CopyRunner` with `createCopyRunner`. A replica's storage has the
shape of a Durable Object's (`sql.exec` and `transactionSync`), so
Drizzle's `durable-sqlite` driver runs the handlers unchanged.
[`shared/tracking.ts`](../examples/shared/tracking.ts) records which
tables a handler read and wrote.

<!-- excerpt: examples/shared/device.ts#quickstart-copy-runner -->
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
  query(name) {
    const method = Object.hasOwn(definition.methods, name) ? definition.methods[name] : undefined;
    if (method?.type !== "query") return undefined;
    return (storage, input) => {
      const { outcome, read } = run(storage, input, Date.now(), method.run);
      return { outcome, tables: read };
    };
  },
  instant: methods
    .filter(([, method]) => method.type === "mutation" && method.instant)
    .map(([name]) => name)
    .sort(),
  mutation(name) {
    const method = Object.hasOwn(definition.methods, name) ? definition.methods[name] : undefined;
    if (method?.type !== "mutation" || !method.instant) return undefined;
    return (storage, input) => run(storage, input, input.now, method.run);
  },
  refusal: (error) => (error instanceof Refusal ? { code: error.code, ...(error.message !== error.code ? { data: error.message } : {}) } : null),
});
```

A result stands for the server's only when every table the method touched
is sent to the replica's role. Anything else goes to the server.

## 5. How the Durable Object keeps the rows

[`shared/sync-object.ts`](../examples/shared/sync-object.ts) is the
Durable Object. On start it runs the migrations, creates Rowtide's tables
and brings the change-log triggers in line with the rules:

<!-- excerpt: examples/shared/sync-object.ts#quickstart-start -->
```ts
void ctx.blockConcurrencyWhile(async () => {
  this.#name ||= (await ctx.storage.get<string>("name")) ?? "";
  ctx.storage.transactionSync(() => {
    this.#migrate();
    createSyncTables(ctx.storage.sql);
    reconcileTriggers(ctx.storage, definition.sync);
  });
});
```

A mutation answers a retry from its receipt and refuses a write older than
the receipts are kept. It then runs in one transaction that raises the
version, runs the handler and records the receipt. After the commit,
`afterCommit` sends each synced socket what its role may see:

<!-- excerpt: examples/shared/sync-object.ts#quickstart-mutate -->
```ts
const recorded = readReceipt(sql, caller.identity, id);
if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
const serverNow = Date.now();
// Older than the receipts are kept: it may have run already, and its receipt would be gone.
if (writeTooOld(deviceNow, serverNow, RECEIPT_MS)) throw new Refusal("conflict");
// An instant write keeps the time the person made it, when the device's clock is believable.
const now = method.instant && deviceNow !== undefined && Math.abs(deviceNow - serverNow) <= CLOCK_TRUST_MS ? deviceNow : serverNow;
({ version, value } = this.ctx.storage.transactionSync(() => {
  const raised = raiseVersion(sql, serverNow);
  this.#tracked = tracked;
  try {
    const result = method.run(this.#context(caller, now), args);
    recordReceipt(sql, caller.identity, id, result, raised, serverNow, RECEIPT_MS);
    return { version: raised, value: result };
  } finally {
    this.#tracked = null;
  }
}));

const written = [...tracked.written].filter((table) => this.#tables.includes(table));
this.#sync.afterCommit(new Map(written.map((table) => [table, { table }])), version, written.sort());
```

## 6. The Worker

Write `notes/worker.ts`, with one Durable Object class per object kind:

<!-- excerpt: examples/notes/worker.ts#quickstart-worker -->
```ts
import { SyncObject, type ObjectEnv } from "../shared/sync-object";
import { route } from "../shared/worker";
import { notesDefinition, type schema } from "./definition";

type Env = ObjectEnv & { NOTES: DurableObjectNamespace };

export class NotesObject extends SyncObject<typeof schema, Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, notesDefinition);
  }
}

export default {
  fetch: (request, env) => route(request, env, { notes: (bindings) => bindings.NOTES }),
} satisfies ExportedHandler<Env>;
```

`route`, in [`shared/worker.ts`](../examples/shared/worker.ts), forwards
four routes to the object: `GET /live/<kind>/<name>` (the socket),
`GET …/snapshot`, `POST …/catch-up` and `POST /api/<kind>/<name>/call` (one
query or confirmed write). It answers `POST /api/login` itself: a demo
sign-in that gives a token to any name. Replace it before you deploy, with
the `TOKEN_SECRET` in `wrangler.jsonc`.

## 7. The two browser workers

The SQLite worker holds the replicas; the shared worker runs the hub, one
for all tabs of a schema version. Write `notes/src/device.ts`, the device code
by object kind:

<!-- excerpt: examples/notes/src/device.ts#quickstart-device -->
```ts
import type { DeviceCodeLoaders } from "@rowtide/sync/browser";
import type { Caller } from "../../shared/tokens";

/** The device code by object kind, each loaded on first use. A second kind is a second entry. */
export const loaders: DeviceCodeLoaders<"notes", Caller> = {
  notes: async () => {
    const [{ deviceRunner }, { notesDefinition }] = await Promise.all([import("../../shared/device"), import("../definition")]);
    return deviceRunner(notesDefinition);
  },
};
```

Write `notes/src/sqlite-worker.ts`:

<!-- excerpt: examples/notes/src/sqlite-worker.ts#quickstart-sqlite-worker -->
```ts
import { serveHolder } from "../../shared/browser/holder";
import { appNames } from "../../shared/browser/names";
import { loaders } from "./device";

serveHolder(self, appNames("rowtide-notes"), loaders);
```

Write `notes/src/shared-worker.ts`:

<!-- excerpt: examples/notes/src/shared-worker.ts#quickstart-shared-worker -->
```ts
import { serveHub } from "../../shared/browser/hub";
import { appNames } from "../../shared/browser/names";

serveHub(self, appNames("rowtide-notes"));
```

[`serveHolder`](../examples/shared/browser/holder.ts) wraps `CopyHolder`
and `serveRpc`. [`serveHub`](../examples/shared/browser/hub.ts) wraps
`SyncHub` with the host's `HubApp`: its names, socket protocol
([`wire.ts`](../examples/shared/browser/wire.ts)), URLs and what a token
says.

## 8. The tab client

Write `notes/src/app.ts`. The host names both worker files, so its bundler
emits them:

<!-- excerpt: examples/notes/src/app.ts#quickstart-app -->
```ts
import { appNames } from "../../shared/browser/names";
import type { SyncApp } from "../../shared/browser/react";
import { createSession } from "../../shared/browser/session";
import { loaders } from "./device";

/** The notes example in a browser: its names, its two worker files and its device code. */
export const names = appNames("rowtide-notes");

export const app: SyncApp<"notes"> = {
  names,
  loaders,
  session: createSession(names),
  // Named here, as `new URL(…, import.meta.url)`, so the bundler emits each worker as its own file.
  workers: {
    // With the schema versions in its name, pages of two versions never share a hub.
    shared: (schemas) => new SharedWorker(new URL("./shared-worker.ts", import.meta.url), { type: "module", name: `${names.sharedWorker}-${schemas}` }),
    sqlite: () => new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module", name: names.sqliteWorker }),
  },
};
```

`startSync`, in [`shared/browser/tab.ts`](../examples/shared/browser/tab.ts),
passes them to `startDeviceSync` with the person, a token source and
`signOuts(names.signOut)`. `schemas` is the schema version of the device
code: it belongs in the shared worker's name
([why](./setup.md#the-shared-workers-name)).

## 9. Read and write in React

Write `notes/src/main.tsx` from the next four blocks, in order. The
imports, from packages and `shared/`:

<!-- excerpt: examples/excerpts/browser/quickstart.tsx#quickstart-imports -->
```tsx
import { StrictMode, useState, type FormEvent } from "react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { refusalText, signOut, useLiveQuery, useReplica, useSync, write } from "../../shared/browser/react";
import { Page, SignIn, SyncStatus } from "../../shared/browser/shell";
```

Then the renderer, the app's own files and the board's name:

<!-- excerpt: examples/notes/src/main.tsx#quickstart-board -->
```tsx
import { createRoot } from "react-dom/client";

import type { Note } from "../definition";
import { app } from "./app";

const BOARD = { kind: "notes" as const, name: "board" };
```

The board, which reads the list and adds to it:

<!-- excerpt: examples/excerpts/browser/quickstart.tsx#quickstart-list -->
```tsx
function Board({ person }: { person: string }) {
  const sync = useSync(app, person); // starts sync in an effect, by dynamic import
  const replica = useReplica(app, sync, BOARD.kind, BOARD.name); // sync.open(spec), copyReader(handle)
  const notes = useLiveQuery<Note[]>(app.session, BOARD, replica, "list", {});
  const late = useLateOutcomes(replica?.handle ?? null); // writes from an earlier visit that weren't applied
  const [body, setBody] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const args = { id: crypto.randomUUID(), body: body.trim() };
    if (!args.body) return;
    setProblem(null);
    const outcome = await write(app.session, BOARD, replica, "add", args, () => setBody(""));
    if (!outcome.ok) setProblem(refusalText(outcome.error));
    else if (!outcome.instant) setBody("");
  };

  return (
    <>
      <SyncStatus sync={sync} replica={replica} />
      <form className="row" onSubmit={add}>
        <input aria-label="New note" value={body} onChange={(event) => setBody(event.target.value)} />
        <button type="submit">Add</button>
      </form>
      {problem ? <p role="alert">{problem}</p> : null}
      {late.outcomes.length ? (
        <p role="status">
          Changes from an earlier visit that could not be saved: {late.outcomes.length}{" "}
          <button type="button" onClick={() => late.clear()}>
            Dismiss
          </button>
        </p>
      ) : null}
      {notes.error ? <p role="alert">{refusalText(notes.error)}</p> : null}
      <ul>
        {(notes.value ?? []).map((note) => (
          <li key={note.id}>
            {note.author}: {note.body}
          </li>
        ))}
      </ul>
    </>
  );
}
```

And the page around it, with the demo sign-in:

<!-- excerpt: examples/notes/src/main.tsx#quickstart-page -->
```tsx
function App() {
  const [person, setPerson] = useState(() => app.session.person()?.sub ?? null);
  const leave = async () => {
    if (person && (await signOut(app, person))) setPerson(null);
  };
  return (
    <Page title="Notes" person={person} onSignOut={() => void leave()}>
      {person ? <Board person={person} /> : <SignIn session={app.session} onSignedIn={setPerson} />}
    </Page>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
```

The hooks and `write` are in
[`shared/browser/react.tsx`](../examples/shared/browser/react.tsx).
`useLiveQuery` reads the replica with `useCopyQuery` and asks the server
while the answer isn't local. `write` calls `reader.write`. An answer that
isn't local becomes a confirmed write over HTTP, followed by
`reader.reached(version)`, unless its reason is `lost` (past the limits for
waiting writes): `write` then answers with an error.

## 10. Run it

From your folder, type-check, build the page and start the Worker:

```sh
pnpm tsc -p tsconfig.worker.json
pnpm tsc -p tsconfig.browser.json
pnpm vite build notes
pnpm wrangler dev --config notes/wrangler.jsonc
```

`wrangler dev` runs the Worker and its Durable Object on your machine, with
no Cloudflare account. Open the address it prints and sign in with a short
lowercase name. The status line reads "Up to date" once the replica is
current. Open a second tab: it shares the replica and the socket, and a
note added in one appears in the other. Sign in under another name in a
second browser profile to see two people on one board. Add a note with the
word "spam" to see the server refuse it and the replica undo it.

After changing a file of the page, run `vite build` again and reload.

## Run the full example

The repository you cloned has the whole notes example, with editing and
removing. It installs the package from a tarball you pack:

```sh
cd ../rowtide
pnpm install
pnpm pack:candidate
cp -R examples ../rowtide-examples
cp rowtide-sync-*.tgz ../rowtide-examples/
cd ../rowtide-examples
pnpm install
pnpm dev:notes
```

Open the address `wrangler dev` prints. In the repository,
`pnpm verify:examples` does this in a temporary directory and checks both
examples in Chromium.
