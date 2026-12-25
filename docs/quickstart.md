# Quickstart

A board of notes that lives in a Durable Object, with a SQLite replica in each browser that
answers reads and takes writes at once, also offline. It uses the [kit](./kit.md), and
its code is the [notes example](../examples/notes/notes.ts)'s own. To add Rowtide to an
application that you have, read [this](./existing-app.md) instead.
Rowtide is in beta; expect the API to change.

You need Node 22.12 or newer. Nothing here needs a Cloudflare account.

## 1. Make it and run it

```sh
npx @rowtide/sync@next init board
cd board
npm install
npm run dev
```

`init` needs 0.3.0-beta.2 or newer. It works with pnpm, Yarn and Bun too
(`pnpm dlx @rowtide/sync@next init board`). npm and pnpm may say that they ignored the
install scripts of some packages; this works without them.

Open the address that it prints and sign in with a name. Then:

1. Add a note. It shows at once; `current, 0 waiting to send` says that the
   server has it.
2. Open a second tab. It shares the replica and the connection.
3. Open the address in another browser, or a private window, and sign in
   under another name. Each sees the other's notes, and only an author
   removes one.
4. Add a note with the word "spam". Your replica shows it, the server
   refuses it, and it is undone. On your own machine that is too quick to
   see; the message stays.
5. Stop `npm run dev` and add a note. It shows and waits, also when you reload the page. Start
   it again, and the note is sent within some ten seconds, or as soon as
   you look at the tab again.

The first word of the status line is where the replica stands. `connecting` and
`retrying` mean that it looks for the server, `stalled` that the server answers
but the connection doesn't open, so the page asks the server instead.
[Recovery](./recovery.md#what-the-package-tells-you) has them all.

A test does most of that with two people in a real browser
([what it proves, and how](./testing.md)):

```sh
npx playwright install chromium
npm test
```

## 2. What is in it

| File | What it is |
| --- | --- |
| `src/notes/notes.ts` | [The model](#3-the-model): what a board is, who sees it, and what they can do |
| `src/notes/worker.ts` | [The server](#4-the-server): the Durable Object and the Worker |
| `src/notes/sync.ts` | [The browser's worker](#5-the-browsers-worker), with SQLite and the connection |
| `src/notes/page.tsx` | [The page](#6-the-page) |
| `src/sign-in/` | A demo sign-in that believes any name. **Replace it before you deploy.** |
| `wrangler.jsonc`, `vite.config.ts` | The object's binding, and how the page is built ([setup](./setup.md)) |
| `service-worker.js`, `offline-page.ts` | Keep the page's own files on the device, so that it opens [without a network](./setup.md#open-the-page-without-a-network) |
| `.dev.vars` | The secret that signs tokens, made for this copy. It stays out of git. |
| `test/two-people.mjs` | The test |
| `AGENTS.md` | The same table for a coding agent, and where to read more |

## 3. The model

`notes.ts` is all of it: a table, who sees it, and the methods.
The Durable Object and the browser both load it, so a write runs the same
code in each.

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

- `visibility` has an entry for every table. A role gets the rows and
  columns it says, and nothing else is ever sent to it.
- `instant: true` runs the write in the replica first. The server runs it
  again, and confirms or refuses it.
- The page makes the ID, so that both runs write the same row.
- Anyone signed in may edit a note here, and only its author removes it.
- A query ends in Drizzle's `.all()` or `.get()`, a write in `.run()`: SQLite
  answers at once, in the object and in the browser.

## 4. The server

`worker.ts` is the Durable Object and the Worker in front of it:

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

- `guard` has what must not be in the browser. A method's code is there too.
- **Anyone signed in can open a board of any name,** and so make one. That suits a demo.
  In an application of yours, give `syncWorker` an
  [`allow`](./kit.md#the-worker) that says who may open what.

`verify` turns a token into a caller. Signing in stays yours: here is one
for a demo, `sign-in/server.ts`, that believes any name.
[Tokens](./kit.md#tokens) says how to use your own.

<!-- excerpt: examples/sign-in/server.ts -->
```ts
import { signedTokens, type Verify } from "@rowtide/sync/drizzle/cloudflare";

/**
 * The examples' sign-in, for a demo only: anyone is who they say they are.
 * An application has its own, and gives a token to the person its session
 * names. The rest is the same.
 */

export type SignInEnv = { TOKEN_SECRET: string };

export const verify: Verify<SignInEnv> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

/** `POST /api/login` with a name: a token for them. */
export async function login(request: Request, env: SignInEnv): Promise<Response> {
  const person = await request.text();
  if (new URL(request.url).pathname !== "/api/login" || !/^[a-z][a-z0-9-]{1,30}$/.test(person)) return new Response(null, { status: 400 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(person));
}
```

`wrangler.jsonc` binds the object, and says that the Worker answers `/api` and `/live`
itself:

<!-- excerpt: starter/wrangler.jsonc -->
```jsonc
{
  "name": "rowtide-starter",
  "main": "src/notes/worker.ts",
  "compatibility_date": "2026-10-01",
  // The built page (vite build). The Worker answers /api and /live itself.
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application", "run_worker_first": ["/api/*", "/live/*"] },
  "durable_objects": { "bindings": [{ "name": "NOTES", "class_name": "NotesObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["NotesObject"] }],
  // Signs the sync tokens. Here it is in .dev.vars; where you deploy, `wrangler secret put TOKEN_SECRET`. Never in "vars".
  "secrets": { "required": ["TOKEN_SECRET"] }
}
```

**`TOKEN_SECRET` signs the tokens: who has it can be anyone.** So it is never in this file.
Before you deploy, give the Worker one of its own ([how](./setup.md#the-tokens-secret)).

## 5. The browser's worker

`sync.ts` runs beside the page, twice: as a shared worker that keeps
one connection for all tabs, and as a worker with SQLite and the replicas.

<!-- excerpt: examples/notes/sync.ts -->
```ts
import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ notes: () => import("./notes").then((module) => module.notes) });
```

## 6. The page

`createClient` gives hooks typed from the methods you
described: `write("add", { id })` without a `body` doesn't compile.

<!-- excerpt: examples/notes/page.tsx -->
```tsx
import { createClient, refusalText } from "@rowtide/sync/drizzle/react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getToken, SignedIn } from "../sign-in/page";
import { notes } from "./notes";

const { SyncProvider, signOut, useQuery, useReplica, useStatus, useWrite } = createClient(notes, {
  app: "rowtide-notes",
  getToken,
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

function Board() {
  const board = useReplica("board");
  const { value: list, error, from } = useQuery(board, "list");
  const [problem, setProblem] = useState("");
  const write = useWrite(board, (end) => setProblem(end.ok ? "" : `${refusalText(end.error)}${end.undone ? " It was undone." : ""}`));
  const late = useLateOutcomes(board.handle); // Writes left waiting by an earlier visit, which the server then refused.
  const status = useStatus(board);
  useEffect(() => void Object.assign(window, { replica: board.handle }), [board]); // To look at it from the console.
  return (
    <>
      <p className="status" data-testid="status" data-status={JSON.stringify(status)} children={status.phase === "reload" ? "There is a newer version. Reload the page." : `${status.phase}, ${status.waiting} waiting to send`} />
      <Field label="New note" button="Add" run={(body) => write("add", { id: crypto.randomUUID(), body })} />
      <p role="alert">{problem || (error && refusalText(error))}</p>
      {late.outcomes.length > 0 && <button onClick={() => late.clear()}>{late.outcomes.length} from an earlier visit not saved. Dismiss</button>}
      <ul data-from={from}>
        {list?.map(({ id, author, body }) => (
          <li key={id} className="card row" data-note={body}>
            <Field label={`Note by ${author}`} text={body} button="Save" run={(changed) => write("edit", { id, body: changed })} />
            <button onClick={() => write("remove", { id })}>Remove</button>
          </li>
        ))}
      </ul>
    </>
  );
}

function Field({ label, text, button, run }: { label: string; text?: string; button: string; run(typed: string): void }) {
  return (
    <form action={(form) => run(String(form.get("text")).trim())} className="row grow">
      <input key={text} name="text" aria-label={label} placeholder={label} defaultValue={text} required />
      <button>{button}</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <SignedIn title="Notes" Sync={SyncProvider} signOut={signOut}>
    <Board />
  </SignedIn>,
);
```

`getToken` and the form for a name are in
[sign-in/page.tsx](../examples/sign-in/page.tsx), the page's half of the demo sign-in.

## 7. Change the model

After a change, run `npm run build`, also while `npm run dev` runs, and reload the open
tabs. A change of a table needs a migration too. To pin notes, all in
`notes.ts`, add the column to the table:

<!-- excerpt: examples/excerpts/worker/quickstart.ts#column -->
```ts
pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
```

and a second migration to `migrations`, after the first. Never edit one that ran:

<!-- excerpt: examples/excerpts/worker/quickstart.ts#migration -->
```ts
{ tag: "0001_pinned", sql: "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0" },
```

Then add a method to `methods`, and `flag` to the first import:

<!-- excerpt: examples/excerpts/worker/quickstart.ts#method -->
```ts
pin: mutation({
  instant: true,
  args: { id, pinned: flag },
  run: ({ db }, note) => void db.update(table).set({ pinned: note.pinned }).where(eq(table.id, note.id)).run(),
}),
```

In `page.tsx`, a button beside Remove calls it:

<!-- excerpt: none, one line for the page above -->
```tsx
<button onClick={() => write("pin", { id, pinned: !pinned })}>{pinned ? "Unpin" : "Pin"}</button>
```

with `pinned` taken from the note like `body`.

If you forget the migration, `wrangler dev` and the page say which column is
missing, and the object answers nothing else until it is there. Each browser migrates its replica
when it loads the new page, and what waited in it is still sent.

## Where to go next

- [The kit](./kit.md): each part, and how to use one without the others.
- [Test your application](./testing.md): two people, really offline, and what each received.
- [Auth and visibility](./auth-and-visibility.md): roles, columns and rules
  that depend on other tables. The
  [workspace example](../examples/workspace/workspace.ts) has all three.
- [Schema and migrations](./schema-and-migrations.md): what a change of the
  tables does to replicas, and to writes that still wait.
- [Limitations](./limitations.md), before you build on it.
- The Worker and the page have different globals. When you want the compiler to
  mind that, split the config as the
  [examples](../examples/tsconfig.json) do.
