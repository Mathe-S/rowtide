---
name: rowtide
description: Build or change an application with Rowtide (@rowtide/sync), a sync engine that keeps a SQLite replica in each browser current from Cloudflare Durable Objects. Use it when the project depends on @rowtide/sync, or when someone wants live, multi-user or offline data on Cloudflare Workers with it, to set it up, add it to an application, change its tables or rules, or find out why sync doesn't work.
---

# Rowtide

A Durable Object holds the rows that a group of people share. Each browser has a SQLite
replica of the rows its person may see, reads from it without a request, and writes to
it at once. The same method runs in the replica and again on the server, whose answer
counts.

**Read the guides of the installed version:** `node_modules/@rowtide/sync/docs/`. The
repository's front page and older posts may be about another version. In the guides, a link to
`src/<path>.ts` is `dist/<path>.js` in the package, with its comments.

## Start

- **A new application:** `npx @rowtide/sync@next init <folder>`, then `npm install` and
  `npm test` there. It works at once. Then change its model, its page and its test into
  what was asked.
- **An application that exists:** read `docs/existing-app.md` and follow it, for the
  sign-in, the roles and the rows it has. Don't start from `init`.
- **A change to the tables or rules:** see [below](#changing-the-model).

The kit needs Cloudflare Workers, Drizzle on SQLite, and a bundler such as Vite. React has
hooks; for Vue and others see `docs/tanstack-db.md`.

## What you write

| File | What is in it |
| --- | --- |
| `<name>.ts` | `defineObject` from `@rowtide/sync/drizzle`: tables, migrations as SQL, `roles`, `roleOf`, `visibility`, `methods` |
| `worker.ts` | `syncObject(definition, { verify, guard })`, exported as the class that `wrangler.jsonc` names, and `syncWorker` or `routeSync`, from `@rowtide/sync/drizzle/cloudflare` |
| `sync.ts` | `serveSync({ <kind>: () => import("./<name>").then((module) => module.<name>) })` from `@rowtide/sync/drizzle/browser` |
| the page | `createClient(definition, { app, getToken, workers })` from `@rowtide/sync/drizzle/react`: `SyncProvider`, `useReplica(objectName)`, `useQuery`, `useWrite`, `useStatus`, `signOut` |

`node_modules/@rowtide/sync/examples/notes/` has them all, and `examples/workspace/` roles, a
private column and members. Copy from there.

**One object is one group of people:** a team, a board, a list. Its name is in the address
(`useReplica("family")`). A query reads one object, and a transaction writes one.

## Rules that are easy to break

In a method:

- **`args` says what it takes:** `text(max, pattern?)`, `integer(min?, max?)`, `flag`,
  `oneOf("a", "b")`, `optional(…)`, or a Zod schema.
- **It is synchronous.** End every Drizzle query with `.all()`, `.get()` or `.run()`. No
  `async`, no `await`, no `db.transaction`.
- **It runs more than once,** in the replica and on the server, maybe days later. Take IDs
  from the arguments (the page makes them with `crypto.randomUUID()`), the time from `now`,
  the person from `caller.userId`. No `Date.now()`, no `Math.random()`.
- **It decides who may write.** `only: "owner"`, or a list, keeps other roles out. For
  anything finer throw `new Refusal("forbidden", "What the person reads")`.
- **`text(max)` refuses empty text.** To let someone clear a field, take
  `optional(text(max))` and leave it out.
- `instant: true` makes a write show at once. Without it the page waits for the server.

In the setup:

- `worker: { format: "es" }` and `optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] }` in
  the Vite config, `new_sqlite_classes` and `run_worker_first: ["/live/*", …]` in
  `wrangler.jsonc`.
- Write `new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name })` just
  like that: the bundler looks for the pattern, and `name` says which worker it is.
- `app` in `createClient` names the files in the browser. Never change it later.
- `getToken` answers null only when the person is signed out: **null deletes their
  replicas**, with writes that wait in them. Everything else that goes wrong must throw.

## Security, before you say it is done

1. **`TOKEN_SECRET` is in `.dev.vars` and `wrangler secret`,** never under `vars` in
   `wrangler.jsonc`: who has it can be anyone. Never print it.
2. **`verify` checks a signature** (`signedTokens`, or a JWT library), and the route that issues
   a token finds out who asks, by a session. `issue` signs any ID it is given.
3. **`allow` says who may open an object of that name.** Without it, anyone with a token can
   make as many as they like. Whom it refuses loses the replica on their device, so throw when
   you can't tell.
4. **`visibility` says who sees what, for replicas and queries alike.** Don't filter by role in
   a query again. A mutation, and a query with `server: true`, read every row on the server:
   what they answer, they decide.
5. **Nothing in the definition is secret.** The browser has its code, its conditions and
   its migrations. What must stay on the server goes into `guard`.
6. **`signOut()` before you end the session,** or the person's rows stay on the device.
7. **A role comes from the object's rows (`roleOf`), and one `userId` has one role in an object.**
   If the sign-in session has the role, or two people can share a name, a member's page can get a
   lead's rows. `docs/existing-app.md`, part 4, says what to do, and how to copy roles from your
   own database.

## Prove that it works

A page that looks right shows little. Test two people in a real browser, as
`starter/test/two-people.mjs` in the package does (`docs/testing.md`):

- **Offline needs a cut connection.** Playwright's `context.setOffline(true)` doesn't close the
  socket of the shared worker, so sync goes on and the test passes for nothing. Use
  `connectionTo(server)` from `@rowtide/sync/testing`: `cut()`, `restore()`.
- **What someone must not see:** look in `connection.received()`, all that the server sent
  them, not at their page. Look for the same word in the traffic of someone who may see it.
- **After `cut()` a page opens only with a service worker.** `init` brings one; for other
  applications see `docs/setup.md`, "Open the page without a network".
- **What someone must not do:** ask the server itself, with
  `POST /live/<kind>/<name>/call`, `authorization: Bearer <token>` and
  `{ method, args, mutationId }` (`docs/kit.md`, "A call of your own"). A refusal is a 403.

## Changing the model

- **A table:** change the Drizzle table and add an entry **at the end** of `migrations`. Never
  edit one that ran. `wrangler dev` answers every request with what is missing if you forget.
- **A condition in `visibility`:** give the definition another `rulesRevision`, any text.
- **A method's arguments:** a write of the old page may arrive days later. Add arguments as
  `optional`, and keep a removed method for a week, or say in `migrateWrite` what becomes of it
  (`docs/schema-and-migrations.md`).
- Then build the page again (`vite build`) and reload: `wrangler dev` serves what was built.

## When it doesn't work

`useStatus(replica).phase` says where a replica stands; `useQuery` gives `error` and `from`. Show a
person only `reload` ("There is a newer version"), `forbidden`, and `waiting` above 0 ("not sent
yet"): the other phases come and go by themselves.

| What you see | Look at |
| --- | --- |
| Stays `connecting` or `retrying` | Does `POST /live/<kind>/<name>/call` answer? A 404 or HTML: the route, `run_worker_first`, or `kinds` against the definition's `kind`. A 401: `verify` and the secret. |
| `forbidden` | `roleOf` answered null, or `allow` false. After giving access call `replica.reopen()`. |
| 500 with a text about a column, a table or `rulesRevision` | It says what is missing: a migration, or another `rulesRevision` |
| `waiting` | No tab holds the replicas yet, or a tab of an older build does: reload it |
| It works, but never at once | Is the method `instant`, and does the role get every table it touches in `visibility`? |
| A write shows, then goes | The server refused it: show `refusalText(end.error)` from `useWrite` |
| `internal` | The Worker's log has the reason. Your page never does. |
| `retrying` for long, and calls answer `unavailable` | The Worker's log. Past a spending limit at Cloudflare an object can't use its storage: the page goes on as if offline, and what waits goes out afterwards. |

More in `docs/recovery.md`. For a panel that shows what sync does and which writes were refused: `docs/inspector.md`.

## Where to read on

They are long. List a guide's headings first (`grep -n '^#' <guide>`) and read the part you need.

| About | Guide in `docs/` |
| --- | --- |
| Each part of the kit, and its options | `kit.md` |
| Rows by person, by another table, private columns | `auth-and-visibility.md` |
| How a write ends, late writes, limits | `writes.md` |
| An object too large for a device | `scopes.md` |
| What it doesn't do, and browsers | `limitations.md` |
| Every public name | `api.md` |
