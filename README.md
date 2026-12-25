# Rowtide

A sync engine for web applications on Cloudflare. Each device keeps a
SQLite replica of the rows its person may see, reads from it without a
request, writes to it at once and sends the write to a Durable Object,
which is the authority. The server sends every replica the changes its
role may hold.

**Beta.** The API, the wire protocol and the storage formats may change
in any 0.x minor version. Read [the limitations](docs/limitations.md) first.

## Before you install

- **Cloudflare only.** The server half needs Durable Objects with SQLite
  storage. There is no other backend and no adapter for one.
- **The last write in server order wins.** A write is run again over the
  server's order. There are no merge semantics, and no transaction spans
  two objects.
- **A write made offline may land days later.** A saved replica keeps
  waiting writes through a closed browser and sends them on the next
  visit. Your methods must be right when replayed late
  ([writes](docs/writes.md#days-later)).
- **One application in production, one maintainer.** The API is what that
  application needed. The kit for Drizzle is newer: it came in 0.3.0-beta.0.
- **No history.** The repository starts from the extraction. Why a thing
  is as it is lives in the [guides](#guides), not in the log.

## Start

A new application, running on your machine, with a test of two people. It needs
Node 22.12 or newer and no Cloudflare account:

```sh
npx @rowtide/sync@next init board
cd board && npm install && npm run dev
```

The [quickstart](docs/quickstart.md) says what is in it. `init` needs 0.3.0-beta.2 or
newer.

**An application you have:**
[add Rowtide to it](docs/existing-app.md), with your own sign-in and the rows you have.

```sh
npm install @rowtide/sync@next drizzle-orm
```

Drizzle and React are optional peers, for [the kit](#with-the-kit). SQLite comes with the
package, in the version it is tested against (`@sqlite.org/sqlite-wasm@3.54.1-build1`).

**With a coding agent:** the package has its guides in it, for the version you installed.
Point your agent to `node_modules/@rowtide/sync/skills/rowtide/SKILL.md`: it is short, and
says what to write, what goes wrong and how to prove that it works. An application made
with `init` has an `AGENTS.md` that does so. To put the same guide among your agent's skills:

```sh
npx skills add https://github.com/Mathe-S/rowtide/tree/next/skills/rowtide
```

## How it works

- Reads come from SQLite in the browser (WASM, on the origin private file
  system). Where the browser has `SharedWorker`, every tab shares one
  replica and one socket per object; elsewhere only the tab that holds the
  replicas reads them, and the others ask your server.
- Writes are optimistic where the device holds what the method touches,
  and are undone and run again over the server's changes.
- Visibility is a rule per table: which rows and columns each role holds.
  Nothing is sent by default.
- Your application keeps authentication, authorization, its schema and its
  methods. Rowtide trusts nothing a device says about who it is.

There are two ways to use it. [The kit](#with-the-kit) is for applications whose
tables are [Drizzle](https://orm.drizzle.team) tables: you describe an object, and
it brings the Durable Object, the Worker's routes, the browser's workers and the
hooks. [The low-level entries](docs/low-level.md) are the engine under it,
for an application that has these parts already or uses another library.

## With the kit

The [notes example](examples/README.md) is a board that people write on together,
offline too. It is four files, about 120 lines, beside its sign-in and the
configuration of Vite and Wrangler.

[notes.ts](examples/notes/notes.ts) says what a board is. The Durable Object and the
browser both load it, and an instant write runs the same method in each:

<!-- excerpt: examples/notes/notes.ts -->
```ts
import { all, defineObject, Refusal, text } from "@rowtide/sync/drizzle";
import { and, asc, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

const table = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  author: textColumn("author").notNull(),
  body: textColumn("body").notNull(),
  createdAt: integer("created_at").notNull(),
});
const id = text(36, /^[a-z0-9-]{8,36}$/);
const body = text(500);

/** A board of notes. The Durable Object and the browser both load this file: a write runs the same method in each. */
export const notes = defineObject({
  kind: "notes",
  schema: { notes: table },
  migrations: [{ tag: "0000_notes", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL)" }],
  roles: ["writer"],
  roleOf: () => "writer", // Anyone signed in.
  visibility: { notes: { writer: all } },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(table).orderBy(asc(table.createdAt), asc(table.id)).all()),
    add: mutation({
      instant: true,
      args: { id, body },
      run: ({ db, caller, now }, note) => void db.insert(table).values({ ...note, author: caller.userId, createdAt: now }).run(),
    }),
    edit: mutation({
      instant: true,
      args: { id, body },
      run({ db }, note) {
        if (!db.update(table).set({ body: note.body }).where(eq(table.id, note.id)).returning().get()) throw new Refusal("not_found", "That note is gone.");
      },
    }),
    remove: mutation({
      instant: true,
      args: { id },
      run({ db, caller }, note) {
        const mine = and(eq(table.id, note.id), eq(table.author, caller.userId));
        if (!db.delete(table).where(mine).returning().get()) throw new Refusal("forbidden", "Only its author removes a note.");
      },
    }),
  }),
});
```

[worker.ts](examples/notes/worker.ts) is the server. `verify` says whose token it
is, and is yours to write
([with your sign-in, or with a service's JWTs](docs/kit.md#tokens)):

<!-- excerpt: examples/notes/worker.ts -->
```ts
import { Refusal } from "@rowtide/sync/drizzle";
import { syncObject, syncWorker } from "@rowtide/sync/drizzle/cloudflare";
import { login, verify, type SignInEnv } from "../sign-in/server";
import { notes } from "./notes";

type Env = SignInEnv & { NOTES: DurableObjectNamespace };

export const NotesObject = syncObject(notes, {
  verify,
  // Only the server has this rule: the replica shows the note at once, and the refusal undoes it.
  guard(_ctx, { args }) {
    if (/\bspam\b/i.test(JSON.stringify(args))) throw new Refusal("invalid_args", "The board doesn't take that word.");
  },
});

export default syncWorker<Env>({ notes: "NOTES" }, { verify, fetch: login });
```

[sync.ts](examples/notes/sync.ts) is the worker file for the browser:

<!-- excerpt: examples/notes/sync.ts -->
```ts
import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ notes: () => import("./notes").then((module) => module.notes) });
```

The page gets hooks that are typed from the methods. This is a shorter one than the
example's [page.tsx](examples/notes/page.tsx):

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-kit -->
```tsx
import { createClient } from "@rowtide/sync/drizzle/react";

const { SyncProvider, useQuery, useReplica, useWrite } = createClient(notes, {
  app: "my-notes",
  getToken, // Yours: a token for the person signed in, or null.
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

function Board() {
  const board = useReplica("board");
  const { value: list } = useQuery(board, "list");
  const write = useWrite(board);
  return (
    <>
      <button onClick={() => void write("add", { id: crypto.randomUUID(), body: "Buy milk" })}>Add</button>
      <ul>{list?.map((note) => <li key={note.id}>{note.body}</li>)}</ul>
    </>
  );
}

const App = ({ person }: { person: string | null }) => <SyncProvider person={person}>{person && <Board />}</SyncProvider>;
```

`useQuery` reads the replica, and asks the server when the replica can't answer.
`useWrite` says how each write ended.

What the kit doesn't do: sign anyone in, decide what a role may do in a method,
or hide the code of a method, which is in the browser too. The
[quickstart](docs/quickstart.md) builds this application, and
[the guide](docs/kit.md) explains each part, how to use one alone, and the
[limits](docs/kit.md#limits).

## Guides

| Guide | What it covers |
|---|---|
| [Quickstart](docs/quickstart.md) | A new application: what is in it, and how to change it |
| [An application you have](docs/existing-app.md) | Your sign-in, your roles and the rows you have |
| [Test your application](docs/testing.md) | Two people in a browser, really offline, and what each received |
| [The kit](docs/kit.md) | Describing an object, its server, tokens and page, and each part alone |
| [Setup](docs/setup.md) | React, Vite, Workers and browser storage |
| [The low-level entries](docs/low-level.md) | The engine without the kit, for a host with its own object and workers |
| [Architecture](docs/architecture.md) | The pieces, and the life of a read and a write |
| [Schema and migrations](docs/schema-and-migrations.md) | Schema versions and changing a schema |
| [Auth and visibility](docs/auth-and-visibility.md) | Tokens, roles, rules and what the host must check |
| [Large objects](docs/scopes.md) | Scopes: a device holds the parts it uses |
| [Writes](docs/writes.md) | Optimistic writes, replay, receipts and their limits |
| [TanStack DB](docs/tanstack-db.md) | Live queries over a replica, and pages in Vue, Svelte or Solid |
| [The inspector](docs/inspector.md) | A panel that shows what sync is doing |
| [Recovery](docs/recovery.md) | What mends itself, and troubleshooting |
| [Limitations](docs/limitations.md) | Limits, supported browsers, stability and upgrades |
| [Threat model](docs/threat-model.md) | Who is trusted with what, what each can try, and what isn't stopped |
| [Help review Rowtide](docs/review.md) | Where a fault would hurt most, and how to report one |
| [Protocol](docs/protocol.md) | The messages and the files, and [why](docs/decisions/README.md) |
| [Public names](docs/api.md) | Every name by entry, and which of them 1.0 keeps |
| [Moving to 0.3](docs/migrating-to-0.3.md) | What a host on 0.2 changes |
| [Examples](examples/README.md) | Four applications that run from the tarball |

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) ·
[Releasing](RELEASING.md) · [Roadmap](ROADMAP.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)

## The entries

| Import | May depend on | Environment |
|---|---|---|
| `@rowtide/sync/core` | Local core only | ES2022, no platform globals |
| `@rowtide/sync/browser` | Core and SQLite WASM types | Browser |
| `@rowtide/sync/cloudflare` | Core and `cloudflare:workers` | Cloudflare Workers |
| `@rowtide/sync/react` | Core, browser and optional React peer | Browser |
| `@rowtide/sync/drizzle` | Core and optional Drizzle peer | Cloudflare Workers and browser |
| `@rowtide/sync/drizzle/cloudflare` | Core, cloudflare, drizzle and `cloudflare:workers` | Cloudflare Workers |
| `@rowtide/sync/drizzle/browser` | Core, browser, drizzle and SQLite WASM | Browser |
| `@rowtide/sync/drizzle/react` | Core, browser, react, drizzle and its browser entry | Browser |
| `@rowtide/sync/tanstack-db` | Core, browser and optional TanStack DB peer | Browser |
| `@rowtide/sync/inspector` | Core and browser, for their types | Browser |
| `@rowtide/sync/testing` | Nothing | Node, in your tests |

These eleven entries are the whole public API; the four under `drizzle` are the kit. Inside
this repository they
point to TypeScript, so a fresh install needs no build step; the published
package points them to `dist/`. Cross-layer imports use a relative public
entry such as `../core/index.js`, and private helpers stay inside their
layer. The package uses NodeNext resolution so the same import works after
emission.

## Working on Rowtide

[CONTRIBUTING.md](CONTRIBUTING.md) has the set-up, the checks and what a change needs;
[AGENTS.md](AGENTS.md) is the short form for coding agents.
