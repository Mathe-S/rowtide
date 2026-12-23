# Quickstart

From an empty folder to a synced table: a board of notes that lives in a
Durable Object, with a SQLite replica in each browser that answers reads
and takes writes at once, also offline. It uses the [kit](./kit.md), and
the files are the [notes example](../examples/notes/notes.ts)'s own.
Rowtide is in beta; expect the API to change.

You need Node 22 or newer and pnpm. Nothing here needs a Cloudflare account.

## 1. Install

```sh
mkdir board && cd board
pnpm init
pnpm pkg set type=module
pnpm add @rowtide/sync@next drizzle-orm react react-dom
pnpm add -D vite wrangler typescript @cloudflare/workers-types @types/react @types/react-dom
mkdir notes sign-in
printf 'node_modules\ndist\n.wrangler\n' > .gitignore
```

The kit needs 0.3.0-alpha.1 or newer. pnpm may warn that it ignored build
scripts of some packages; this guide works without them.

So that your editor and `pnpm tsc` check the files, put this in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "types": ["@cloudflare/workers-types"],
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  }
}
```

## 2. Describe the object

`notes/notes.ts` is the whole model: a table, who sees it, and the methods.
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

## 3. The Worker

`notes/worker.ts` is the Durable Object and the Worker in front of it:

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

`notes/wrangler.jsonc` binds them:

```jsonc
{
  "name": "board",
  "main": "worker.ts",
  "compatibility_date": "2026-10-01",
  // The built page (vite build). The Worker answers /api and /live itself.
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application", "run_worker_first": ["/api/*", "/live/*"] },
  "durable_objects": { "bindings": [{ "name": "NOTES", "class_name": "NotesObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["NotesObject"] }],
  // For local runs only: before you deploy, `wrangler secret put TOKEN_SECRET`.
  "vars": { "TOKEN_SECRET": "local-demo-secret" }
}
```

## 4. The browser's worker

`notes/sync.ts` runs beside the page, twice: as a shared worker that keeps
one connection for all tabs, and as a worker with SQLite and the replicas.

<!-- excerpt: examples/notes/sync.ts -->
```ts
import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ notes: () => import("./notes").then((module) => module.notes) });
```

## 5. The page

`notes/page.tsx`. `createClient` gives hooks typed from the methods you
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

The page's half of the demo sign-in is `sign-in/page.tsx`:

<!-- excerpt: examples/sign-in/page.tsx -->
```tsx
import { useState, type FormEvent, type ReactNode } from "react";

/** The page's half of the examples' sign-in (server.ts): this browser remembers a name, and asks for tokens under it. */

const person = (): string | null => localStorage.getItem("person");

export async function getToken(): Promise<string | null> {
  const name = person();
  if (!name) return null;
  const response = await fetch("/api/login", { method: "POST", body: name });
  if (response.ok) return response.text();
  throw new Error(`Signing in answered ${response.status}`);
}

type Props = {
  title: string;
  Sync(props: { person: string | null; children?: ReactNode }): ReactNode;
  /** Takes the person's rows off the device; false when they would rather stay. */
  signOut(options: { confirm(waiting: number): boolean }): Promise<boolean>;
  children: ReactNode | ((person: string) => ReactNode);
};

/** The page around an example: a form for a name, then the example for that person. */
export function SignedIn({ title, Sync, signOut, children }: Props) {
  const [name, setName] = useState(person);
  const [problem, setProblem] = useState("");
  const enter = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const user = String(new FormData(event.currentTarget).get("user")).trim().toLowerCase();
    localStorage.setItem("person", user);
    try {
      await getToken();
      setName(user);
    } catch {
      localStorage.removeItem("person");
      setProblem("Use 2 to 31 letters, digits or dashes, starting with a letter.");
    }
  };
  const leave = async () => {
    if (!(await signOut({ confirm: (waiting) => window.confirm(`${waiting === 1 ? "1 change isn't" : `${waiting} changes aren't`} saved on the server yet. Sign out and lose them?`) }))) return;
    localStorage.removeItem("person");
    setName(null);
  };
  return (
    <main>
      <header>
        <h1>{title}</h1>
        {name ? (
          <p className="who">
            Signed in as <strong data-testid="person">{name}</strong>{" "}
            <button type="button" className="quiet" data-testid="sign-out" onClick={() => void leave()}>
              Sign out
            </button>
          </p>
        ) : null}
      </header>
      {name ? null : (
        <form className="card" onSubmit={(event) => void enter(event)}>
          <label htmlFor="user">Your name</label>
          <p className="hint">A demo sign-in: any name of 2 letters or more works, and each is its own person.</p>
          <div className="row">
            <input id="user" name="user" data-testid="user" autoComplete="off" autoFocus />
            <button type="submit" data-testid="sign-in">
              Sign in
            </button>
          </div>
          <p role="alert">{problem}</p>
        </form>
      )}
      <Sync person={name}>{name === null ? null : typeof children === "function" ? children(name) : children}</Sync>
    </main>
  );
}
```

`notes/index.html` loads the page:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Notes</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./page.tsx"></script>
  </body>
</html>
```

And `notes/vite.config.ts` builds it:

<!-- excerpt: examples/notes/vite.config.ts -->
```ts
import { defineConfig } from "vite";

export default defineConfig({
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: true },
  // The two workers are ES modules, each its own file.
  worker: { format: "es" },
  // The engine's WASM is loaded by the SQLite worker at run time.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
```

## 6. Run it

```sh
pnpm vite build notes
pnpm wrangler dev --config notes/wrangler.jsonc
```

Open the address `wrangler dev` prints and sign in with a name. Then:

1. Add a note. It shows at once; `current, 0 waiting to send` says that the
   server has it.
2. Open a second tab. It shares the replica and the connection.
3. Open the address in another browser, or a private window, and sign in
   under another name. Each sees the other's notes, and only an author
   removes one.
4. Add a note with the word "spam". Your replica shows it, the server
   refuses it, and it is undone. On your own machine that is too quick to
   see; the message stays.
5. Stop `wrangler dev` and add a note. It shows and waits. Start
   `wrangler dev` again, and it is sent within some ten seconds, or as soon as
   you look at the tab again. Keep the tab open meanwhile: the page itself
   comes from the server, and only a service worker of yours can open it
   without one.

The first word of the status line is where the replica stands. `connecting` and
`retrying` mean that it looks for the server, `stalled` that the server answers
but the connection doesn't open, so the page asks the server instead.
[Recovery](./recovery.md#what-the-package-tells-you) has them all.

## 7. Change the model

After a change, run `vite build` again and reload the open tabs. A change of a
table needs a migration too. To pin notes, all in
`notes/notes.ts`, add the column to the table:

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

In `notes/page.tsx`, a button beside Remove calls it:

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
- [Auth and visibility](./auth-and-visibility.md): roles, columns and rules
  that depend on other tables. The
  [workspace example](../examples/workspace/workspace.ts) has all three.
- [Schema and migrations](./schema-and-migrations.md): what a change of the
  tables does to replicas, and to writes that still wait.
- [Limitations](./limitations.md), before you build on it.
- The Worker and the page have different globals. When you want the compiler to
  mind that, split the config as the
  [examples](../examples/tsconfig.json) do.
