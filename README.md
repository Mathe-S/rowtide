# Rowtide

[![Rowtide: a sync engine for Cloudflare Durable Objects](https://raw.githubusercontent.com/Mathe-S/rowtide/main/.github/images/header.jpg)](https://rowtide.dev)

[![npm](https://img.shields.io/npm/v/@rowtide/sync/next?label=npm&color=1f6feb)](https://www.npmjs.com/package/@rowtide/sync)
[![CI](https://github.com/Mathe-S/rowtide/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Mathe-S/rowtide/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-1f6feb)](LICENSE)

A sync engine for Cloudflare Durable Objects: live, multi-user and offline data for web
applications. Each browser keeps a SQLite replica of the rows its person may see, reads it
without a request and writes to it at once. A Durable Object holds every row and has the
last word.

[**Try the demo**](https://demo.rowtide.dev) · [Quickstart](docs/quickstart.md) · [Guides](#guides) ·
[Benchmarks](docs/benchmarks.md) · [Comparison](docs/comparison.md) ·
[npm](https://www.npmjs.com/package/@rowtide/sync) · [rowtide.dev](https://rowtide.dev)

[![One board on a laptop, up to date, and on a phone that is offline. The phone has a card more, and says that one change waits.](https://raw.githubusercontent.com/Mathe-S/rowtide/main/.github/images/demo.png)](https://demo.rowtide.dev)

**In beta.** The API, the wire protocol and the storage formats may change in any 0.x
minor version. Read [the limitations](docs/limitations.md) first.

## Start with your coding agent

The guides are written for agents and come inside the package, so yours reads the ones for
the version it installed. Paste one of these.

A new application:

```text
Make a shared shopping list with Rowtide: live between people, and usable offline.
Run `npx @rowtide/sync@next init shopping`, then follow the AGENTS.md in that folder.
```

An application you have:

```text
Add Rowtide to this application, so that <what people share> is live and works offline.
Install @rowtide/sync@next, then follow node_modules/@rowtide/sync/skills/rowtide/SKILL.md.
```

| Your agent gets | What it is for |
|---|---|
| [`SKILL.md`](skills/rowtide/SKILL.md) | What to write, the rules that are easy to break, and what to do when sync doesn't work |
| [`AGENTS.md`](starter/AGENTS.md), in a new application | What each file is, and the commands that check it |
| [`docs/`](#guides) and [`examples/`](examples/README.md) | Every guide, and applications to copy from |
| [`@rowtide/sync/testing`](docs/testing.md) | The proof: two people in a real browser, one of them offline, and what each received |

To put the guide among your agent's skills:

```sh
npx skills add https://github.com/Mathe-S/rowtide/tree/main/skills/rowtide
```

## Start by hand

You need Node 22.12 or newer, and no Cloudflare account:

```sh
npx @rowtide/sync@next init board
cd board && npm install && npm run dev
```

The [quickstart](docs/quickstart.md) says what is in it and how to change it. For an
application you have, with its own sign-in and rows, follow [this guide](docs/existing-app.md).

## How it works

![A write in three steps. The owner's browser shows it at once, the Durable Object runs it again and decides, and the member's browser gets only the rows and columns of its role.](https://raw.githubusercontent.com/Mathe-S/rowtide/main/.github/images/write.png)

- **Reads** are SQLite queries in the browser. All tabs share one replica and one socket per
  object where the browser has `SharedWorker`.
- **Writes** marked `instant` show at once. Offline they wait on the device, also through a
  closed browser, for up to 7 days unless you set another limit.
- **Visibility** is a rule per table: which rows and columns each role holds. Nothing is sent
  by default.
- **Your application** keeps its sign-in, its access checks, its schema and its methods.
  Rowtide trusts nothing a device says about who it is.

## What you write

You describe an object once, with [Drizzle](https://orm.drizzle.team) tables. The Durable
Object and the browser both load this file, and an instant write runs the same method in
each. This is all of [notes.ts](examples/notes/notes.ts), a board that people write on together:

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

The page gets hooks that are typed from the methods:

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

Two short files are left: [worker.ts](examples/notes/worker.ts), the server with your sign-in
and the rules that only it has, and [sync.ts](examples/notes/sync.ts), the browser's worker.
[The kit's guide](docs/kit.md) explains each part.

No Drizzle, or a Durable Object of your own? [The low-level entries](docs/low-level.md) are the
engine under the kit. For Vue, Svelte or Solid there is [TanStack DB](docs/tanstack-db.md).

## Does it hold?

On 29 and 30 December 2026 four devices wrote to a deployed Worker for 24 hours, while a script
cut their connections 2,752 times and deployed new code 23 times. All 44,683 writes were
accounted for, and every replica matched the server. With 100,000 saved rows a page shows its
list 95 ms after a visit starts, and a click shows in 2 ms.

[The benchmarks](docs/benchmarks.md) say how that was measured, what hasn't been shown yet, and
how to run it yourself.

## Is it for you?

- **Cloudflare only.** The server half needs Durable Objects with SQLite storage.
- **The last write in server order wins.** There are no merge semantics, and no transaction
  spans two objects.
- **A write made offline may land days later,** so your methods must be right when they run
  late ([writes](docs/writes.md#days-later)).
- **One maintainer,** and one application in production.

[The comparison](docs/comparison.md) says when to take Zero, Electric, PowerSync or LiveStore
instead.

## Guides

| Guide | What it covers |
|---|---|
| **Start** | |
| [Quickstart](docs/quickstart.md) | A new application: what is in it, and how to change it |
| [An application you have](docs/existing-app.md) | Your sign-in, your roles and the rows you have |
| [Comparison](docs/comparison.md) | Rowtide beside Zero, Electric, PowerSync and LiveStore |
| [Setup](docs/setup.md) | React, Vite, Workers and browser storage |
| [Examples](examples/README.md) | Applications that run, to copy from |
| **Build** | |
| [The kit](docs/kit.md) | Describing an object, its server, tokens and page, and each part alone |
| [Auth and visibility](docs/auth-and-visibility.md) | Tokens, roles, rules and what the host must check |
| [Writes](docs/writes.md) | Optimistic writes, replay, receipts and their limits |
| [Schema and migrations](docs/schema-and-migrations.md) | Schema versions and changing a schema |
| [Large objects](docs/scopes.md) | Scopes: a device holds the parts it uses |
| [TanStack DB](docs/tanstack-db.md) | Live queries over a replica, and pages in Vue, Svelte or Solid |
| [The low-level entries](docs/low-level.md) | The engine without the kit, for a host with its own object and workers |
| **Check and run** | |
| [Test your application](docs/testing.md) | Two people in a browser, really offline, and what each received |
| [The inspector](docs/inspector.md) | A panel that shows what sync is doing |
| [Benchmarks](docs/benchmarks.md) | What it costs, what a cut connection does, and how to measure both |
| [Recovery](docs/recovery.md) | What mends itself, and troubleshooting |
| [Limitations](docs/limitations.md) | Limits, supported browsers, stability and upgrades |
| **Under it** | |
| [Architecture](docs/architecture.md) | The pieces, and the life of a read and a write |
| [Protocol](docs/protocol.md) | The messages and the files, and [why](docs/decisions/README.md) |
| [Public names](docs/api.md) | Every name by entry, and which of them 1.0 keeps |
| [Threat model](docs/threat-model.md) | Who is trusted with what, what each can try, and what isn't stopped |
| [Help review Rowtide](docs/review.md) | Where a fault would hurt most, and how to report one |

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

These are the whole public API. The four under `drizzle` are the kit.

## Working on Rowtide

[AGENTS.md](AGENTS.md) is the short form for coding agents and people: where things are, and
which checks a change needs. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

[Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Releasing](RELEASING.md) ·
[Security](SECURITY.md) · [Apache-2.0](LICENSE)
