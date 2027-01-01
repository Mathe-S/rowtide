# The kit

The engine of Rowtide leaves a lot to its host: a Durable Object with its
sockets, transactions and receipts, a Worker's routes, two browser workers, and
hooks that fall back to the server. The kit is that part, written once, for
applications whose tables are [Drizzle](https://orm.drizzle.team) tables. You
describe an object, and the kit runs it.

It is four entries beside the low-level ones:

| Import | What is in it | Runs in |
| --- | --- | --- |
| `@rowtide/sync/drizzle` | `defineObject`, checks for arguments, `Refusal`, the rules, `deviceRunner` | Worker and browser |
| `@rowtide/sync/drizzle/cloudflare` | `syncObject`, `syncWorker`, `routeSync`, `signedTokens` | Cloudflare Workers |
| `@rowtide/sync/drizzle/browser` | `serveSync`, and its parts | the worker file |
| `@rowtide/sync/drizzle/react` | `createClient`, `createSync` | browser tabs |

The [quickstart](./quickstart.md) builds an application with it. This page says
what each part does, and how to use one without the others.

## When to use it

Use the kit when you start with Rowtide and can use Drizzle. Use the
[low-level entries](./low-level.md) when one of these holds:

- Your tables are described with another library.
- You have a Durable Object with sockets, transactions or an alarm of its own
  that must stay as they are.
- Messages of your own have to share the socket (`HubApp.channels`), or
  someone looks at another person's data in a session that saves nothing
  (`viewAs`).
- Your objects can't live under `/live/<kind>/<name>`.

It isn't all or nothing. The kit is written on the low-level entries, and
[each part can be used alone](#one-part-alone).

## Who brings what

| The kit brings | You bring |
| --- | --- |
| The Durable Object: migrations, sockets, transactions, receipts, pruning | Its binding in `wrangler.jsonc`, and the class's export |
| The Worker's routes under `/live` | Every other route |
| Checking arguments, and running a method in both places | The tables, their SQL, and the methods |
| Sending each person the rows their role may see | The roles, and who sees what |
| Sending, refreshing and refusing tokens on the wire | Sign-in, `verify` on the server and `getToken` in the page |
| The two browser workers, from one file | That file, and a bundler |
| Hooks that read the replica, or the server when it can't answer | The page, and what it says when a write is refused |

Rowtide's own promises and limits are the same with the kit
([limitations](./limitations.md)).

## Describe the object

`defineObject` takes the tables, their migrations, the roles, who sees what,
and the methods. The Worker and the browser load the same definition. **So
nothing in it is secret**: not a method's code, not a condition, not a
migration. What must stay on the server goes into [`guard`](#rules-only-the-server-has).

[notes.ts](../examples/notes/notes.ts) is a small one, and
[workspace.ts](../examples/workspace/workspace.ts) one with two roles.

A method runs in one synchronous turn: end each Drizzle query with `.all()`,
`.get()` or `.run()`. It gets `db`, `caller`, `role`, `now`, `objectName` and
`onServer`, and its arguments. An instant mutation runs more than once, so
[write it to be replayed](./writes.md#writing-methods-that-replay-safely): take
IDs from the arguments and the time from `now`.

Throw a `Refusal(code, message)` to turn a call down. The person may be shown its
message. Anything else that is thrown reaches them as `internal`, without a
detail, and reaches you through [`report`](#the-durable-object). Not when the object
[can't use its storage](./recovery.md#an-object-that-cant-use-its-storage): then the write waits.

### Roles

`roleOf` finds the caller's role in the object's own rows. Null means no
access: their replica is deleted, and they may call nothing except a method for
`anyone`. It only reads: one that writes throws, as no device would hear of the rows.
Add a person in a method for `anyone`, like `claim`.

<!-- excerpt: examples/excerpts/worker/kit-object.ts#roles -->
```ts
roles: ["owner", "member"],
roleOf: ({ db, caller }) => db.select().from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,

/** Whoever comes first owns the object. They have no role yet, so `role` is null here. */
claim: mutation({
  anyone: true,
  run({ db, caller, role }) {
    if (role !== null || db.select().from(members).limit(1).get()) throw new Refusal("conflict", "It has an owner.");
    db.insert(members).values({ userId: caller.userId, role: "owner" }).run();
  },
}),
addMember: mutation({
  only: "owner",
  args: { user: text(60) },
  run: ({ db }, { user }) => void db.insert(members).values({ userId: user, role: "member" }).onConflictDoNothing().run(),
}),
```

When your own database knows the roles, copy them into the object from your Worker
([how](./existing-app.md#4-the-object-and-who-gets-in)).

In a method for `anyone`, `role` may be null, and TypeScript says so. In every
other method it is one of `roles`.

`only` names the role that may call a method, or several in a list. Any other caller
is refused with `forbidden`, in their replica as on the server. What else a person
may do, the method decides.

### Who sees what

Every table has an entry in `visibility`: for each role `all`, a condition, or a
condition with the columns sent. A role that isn't named gets nothing.

<!-- excerpt: examples/excerpts/worker/kit-object.ts#visibility -->
```ts
visibility: {
  members: { owner: all, member: all },
  tasks: {
    owner: all,
    member: { rows: () => isNull(tasks.hiddenAt), columns: ["id", "projectId", "title", "size"] },
  },
  audit: notSent("only the server reads it"),
},
// Any text; another one with every change to a condition above.
rulesRevision: "2: members don't see hidden tasks",
```

A condition may read other tables. When one of those is written, each device hears
again which rows it may hold. For a rule that belongs to one person or keeps
history out, write `visibility(table, { … })` instead
([all it can say](./auth-and-visibility.md#visibility-rules)).

**A query follows these rules wherever it runs.** A replica holds only what its
person may see. When it can't answer, the server does, over the same rows: a
column that isn't sent is empty there too, and a masked one is masked. So a query
needs no filter for what a role may see.

Two things read every row on the server: a mutation, and a query with `server: true`.
No replica answers such a query. It decides itself what the caller may know:

<!-- excerpt: examples/excerpts/worker/kit-object.ts#server -->
```ts
/** All there is to do, hidden tasks too. A member hears the number, and no more. */
load: query({ server: true, run: ({ db }) => db.select({ size: sum(tasks.size) }).from(tasks).get() ?? null }),
```

A query has to be one of those, or it fails, when it reads what the rules can't be
applied to: a `notSent` table, a view, a table that isn't in `schema` such as a
full-text index, a table named with its schema (`main.tasks`), or several statements
in one text.

For a role that doesn't see all of a table, the server puts a query in the table's
place. What follows from that:

- SQL written by hand can't use the table's `rowid` or `INDEXED BY`, nor give a `WITH`
  the name of a table.
- The values in the rules count among the 100 that Cloudflare lets one statement
  have. Ask for a long list of IDs in parts.
- A `NOT NULL` column that isn't sent has its default, or else `0` or an empty text.
  An empty text isn't JSON: give a column with `mode: "json"` a default in the migration.

### Arguments

Arguments come from a device, so they are checked before the method runs, in the
replica and on the server. The method gets them typed.

<!-- excerpt: examples/excerpts/worker/kit-object.ts#args -->
```ts
addTask: mutation({
  instant: true,
  args: { id, projectId: id, title: text(200), size: integer(1, 5), urgent: optional(flag), kind: oneOf("bug", "idea") },
  needs: ({ projectId }) => scope("project", projectId),
  run({ db }, { id, projectId, title, size, urgent, kind }) {
    db.insert(tasks).values({ id, projectId, title: `${urgent ? "Now: " : ""}${title} (${kind})`, size }).run();
  },
}),
```

- `text(max, pattern?)` takes 1 to `max` characters (2,000 when left out). Empty
  text is refused: to clear a field, take `optional(text(max))` and leave it out. It
  doesn't trim, and a pattern matches any part of the text unless it has `^` and `$`.
- `integer(min?, max?)` takes whole numbers, `flag` true or false, and
  `oneOf(…)` one of the texts given.
- `optional(…)` lets an argument be left out. Null counts as left out.
- An argument that isn't described is dropped.
- A call that doesn't fit is refused with `invalid_args`.

A schema of any library that speaks [Standard Schema](https://standardschema.dev)
(Zod, Valibot and ArkType do) can stand in their place:

<!-- excerpt: examples/excerpts/worker/kit-object.ts#standard -->
```ts
renameTask: mutation({
  instant: true,
  args: renaming, // z.object({ id: z.string(), projectId: z.string(), title: z.string().min(1) }), say
  needs: ({ projectId }) => scope("project", projectId),
  run({ db }, { id, title }) {
    if (!db.update(tasks).set({ title }).where(eq(tasks.id, id)).returning().get()) throw new Refusal("not_found", "That task is gone.");
  },
}),
```

It must check without waiting: one with an async part throws. It also runs in
each place where the method runs, so it must not fill in a random ID or the time.

### Parts of a large object

`scopes` names the parts of an object that is too large to hold whole, and
`needs` says which part a method reads
([when you want this, and how it works](./scopes.md)):

<!-- excerpt: examples/excerpts/worker/kit-object.ts#scopes -->
```ts
scopes: {
  project: { args: isId, tables: { tasks: (projectId) => eq(tasks.projectId, projectId as string) } },
},

inProject: query({
  args: { projectId: id },
  needs: ({ projectId }) => scope("project", projectId),
  run: ({ db }, { projectId }) =>
    db.select({ id: tasks.id, title: tasks.title, size: tasks.size }).from(tasks)
      .where(eq(tasks.projectId, projectId)).orderBy(asc(tasks.title)).all(),
}),
```

`needs` gets the checked arguments. The page holds a part with `useScope`:

<!-- excerpt: examples/excerpts/browser/kit.tsx#scope -->
```tsx
function Project({ replica, projectId }: { replica: LiveReplica; projectId: string }) {
  const part = planning.useScope(replica, "project", projectId);
  const tasks = planning.useQuery(replica, "inProject", { projectId });
  if (part.refused) return <p role="alert">This project can't be opened.</p>;
  return <ul>{tasks.value?.map((task) => <li key={task.id}>{task.title}</li>)}</ul>;
}
```

A method without `needs` that touches a table sent in parts is answered by the
server.

### When you change a rule

A device keeps rows it was sent under the old rule until it is told to compare.
So give the object another `rulesRevision` with each change to a condition
([what that does](./schema-and-migrations.md#changing-a-rule)).

This is easily forgotten, so the kit's object looks. It keeps the SQL of its rules
and compares it at every start. When a condition, `scoped`, `scope`, `history`
or a mask changed and `rulesRevision` didn't:

- **On your machine** (a request to `localhost`, `127.0.0.1`, `[::1]` or a name
  under `.localhost`) every request to the object gets a 500 whose message names
  the table and the role. The page shows it where it shows `refusalText(error)`.
- **Anywhere else** the object works, and reports the same text at every start,
  with the phase `definition`.

Give it another `rulesRevision`, any text, or put the rule back.

The check looks at `dependsOn` and the conditions of `scopes` too. It doesn't see
everything: a choice made in JavaScript counts only as far as it changes the SQL for
a made-up caller and made-up arguments. A change to the columns needs no revision:
it replaces the replicas by itself. With another version of Drizzle, which may word
the same rule differently, the check starts over.

### When you forget a migration

The object also compares your Drizzle tables with the real ones at every start. A
column or a table that no migration made is told as above: on your machine in answer
to every request, elsewhere in the report.

## The Durable Object

`syncObject(definition, { verify })` makes the class. Export it from the Worker
under the name in `wrangler.jsonc`, with `new_sqlite_classes`
([setup](./setup.md#cloudflare-workers)).

Its other options:

- `guard`: [below](#rules-only-the-server-has).
- `report(error, phase)` hears what failed; without it, `console.error` does.
- `checks`: the share of catch-ups after which a device compares its replica
  with the rows on the server. The page hears the result in `onChecked`, an option of
  `createSync`.
- `limits`: as in `SocketSyncHost`.
- `maxCallBytes`: what a call may take over HTTP or on the socket, 1 MB when left
  out. All of it is in the object's memory at once. Give `syncWorker` or `routeSync`
  the same number: the Worker then refuses a larger one before it reaches an object.
  Raise it with `hub.maxWriteBytes`, which limits an instant write to 512 KB in the
  browser. A catch-up may take 64 KB. What is larger gets a 413 with `too_large`; on
  the socket only that write is refused.

### Write from the server

Extend the class to add methods for your Worker. `write` runs in one transaction,
and every open device is sent what it may see:

<!-- excerpt: examples/excerpts/worker/kit.ts#subclass -->
```ts
export class NotesObject extends syncObject(notes, { verify }) {
  /** For the Worker, over RPC: `env.NOTES.get(id).removeBefore(time)`. */
  removeBefore(time: number): number {
    return this.write((db) => db.delete(table).where(lt(table.createdAt, time)).returning().all().length);
  }
}
```

`this.db` is for reading. A write made with it and not with `write` reaches no
device when it happens.

The function can't be async: a transaction doesn't wait. The types refuse one, and
if it answers a promise anyway, `write` throws and nothing is kept. Fetch what you
need before you call it.

In the object's storage, the key `rowtide:name` and the tables whose names begin
with `_` are the kit's.

A public method can be called by any Worker with the binding, and nobody is
signed in there. Check who asks before you call it.

### An alarm of its own

An object has one alarm, and the kit uses it to prune the change log. To run
something of yours, override `alarm`, call `prune` from it, and set the sooner
of the two times:

<!-- excerpt: examples/excerpts/worker/kit.ts#alarm -->
```ts
export class TidyNotesObject extends syncObject(notes, { verify }) {
  override async alarm() {
    const prune = this.prune(); // Prunes the change log; how long until it is due again, or null.
    this.write((db) => db.delete(table).where(lt(table.createdAt, Date.now() - 90 * DAY)).run());
    await this.ctx.storage.setAlarm(Date.now() + Math.min(DAY, prune ?? DAY));
  }
}
```

`write` sets an alarm seven days ahead when there is none, a moment after your
code ran. One that you set straight after `write` is kept.

### Rules only the server has

A method's code is in the browser too. `guard` isn't. It runs in the write's
transaction, before the method, with the arguments already checked:

<!-- excerpt: examples/excerpts/worker/kit.ts#guard -->
```ts
export const LimitedNotesObject = syncObject(notes, {
  verify,
  guard({ db, caller }, { method }) {
    if (method !== "add") return;
    const mine = db.select().from(table).where(eq(table.author, caller.userId)).all().length;
    if (mine >= 200) throw new Refusal("conflict", "You have 200 notes. Remove one first.");
  },
});
```

An instant write has shown in the replica by then, so a refusal takes it back.
`guard` hears of writes only, not of queries. Its third argument is the Worker's `env`.

Like a method, `guard` can't be async: the transaction doesn't wait for it. One that
answers a promise fails every write, and the report says why. Look up what takes
time in the Worker, in [`allow`](#the-worker).

## The Worker

`syncWorker(kinds, { verify, allow, maxCallBytes, fetch })` is a whole Worker: it answers
`/live/<kind>/<name>` and what is under it (`/snapshot`, `/catch-up` and `/call`), and
hands every other request to `fetch`. `kinds` names the binding for each kind.

In a Worker you already have, call `routeSync`. It answers null for a request
that isn't for an object:

<!-- excerpt: examples/excerpts/worker/kit.ts#route -->
```ts
export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const kinds = { notes: "NOTES", planner: "PLANNER" } as const;
    const answer = await routeSync(request, env, kinds, {
      verify,
      // Without `allow`, anyone with a token can make an object of any name.
      allow: ({ name }, caller, env) => mayOpen(env, caller.userId, name),
    });
    return answer ?? myRoutes(request, env);
  },
};
```

Both check the token before they reach an object, and the object checks it again.
**An object comes to be when it is first reached.** Without `allow`, everyone
with a token can make as many as they like. A name may have 1 to 200 letters, digits
and `_ . ~ -`.

Whom `allow` refuses gets `forbidden`, over HTTP with a 403, and their device deletes
the replica that it may have from before. So answer false only when you know, and throw
when you can't tell. It isn't asked again while a page is open: change the role in the
object for that.

### A call of your own

The page's hooks call the server for you. A script, a test or another server can too:

```http
POST /live/<kind>/<name>/call
Authorization: Bearer <token>

{ "method": "add", "args": { "id": "…", "body": "Milk" }, "mutationId": "…" }
```

- `args` is left out for a method that takes none.
- `mutationId` is yours, up to 200 characters. Send the same one when you try a write
  again, and it runs once. **Without it each try is a new write.** A field with another
  name is ignored, so a misspelt one goes unnoticed.
- The answer is a 200 with `{ "ok": true, "value": …, "version": … }`, or another status
  with `{ "error": { "code": "forbidden", … } }`: 401 without a valid token, 403 without
  the right, 400 for arguments that don't fit. A refused write has `"ran": false` when it
  surely didn't run.
- Your own Worker needs none of this: it can [write over RPC](#write-from-the-server).

## Tokens

`verify(token, env)` gets a token and answers the caller,
`{ userId, identity, exp }`, or null. Give one person one `userId` and one `identity`,
whichever way they signed in; the same ID does for both
([why](./auth-and-visibility.md#the-trust-model)).
`exp` is in seconds.

### Your own sign-in: `signedTokens`

When you know people by a session of your own and have no service that issues
JWTs, `signedTokens` makes and checks short ones:

<!-- excerpt: examples/excerpts/worker/kit.ts#signed-tokens -->
```ts
export const verify: Verify<Env> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

/** A route of your own. `userOfSession` is your sign-in: a cookie, say. */
export async function token(request: Request, env: Env): Promise<Response> {
  const user = await userOfSession(request, env);
  if (!user) return new Response(null, { status: 401 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(user.id));
}
```

The secret needs at least 16 characters. A token lasts ten minutes unless you
pass `{ seconds }`, and the page gets another before it runs out.
**`issue` signs any ID it is given**, so find out who is asking first. One `userId` has
one role in an object: if your sessions have the role, put it
[in the ID](./existing-app.md#when-the-role-is-in-the-session), which may be any text.

The page's half is `getToken`:

<!-- excerpt: examples/excerpts/browser/kit.tsx#token -->
```tsx
/** Null when no one is signed in. Anything else that goes wrong must throw: null deletes the person's replicas. */
async function getToken(): Promise<string | null> {
  const response = await fetch("/token", { method: "POST" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`/token answered ${response.status}`);
  return response.text();
}
```

### A service that gives you JWTs

Check its tokens in `verify`, and return the token from `getToken`:

<!-- excerpt: examples/excerpts/worker/kit.ts#other-jwt -->
```ts
/** With the library `jose`: `jwtVerify`, and `keys` from `createRemoteJWKSet`. */
export const verifyJwt: Verify<Env> = async (token, env) => {
  try {
    const { payload } = await jwtVerify(token, keys, { issuer: env.ISSUER });
    if (!payload.sub || !payload.exp) return null;
    return { userId: payload.sub, identity: payload.sub, exp: payload.exp };
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_JWT_EXPIRED") throw new Refusal("token_expired");
    return null;
  }
};
```

The device reads `sub` and `exp` from a JWT to know whose replicas to open. It
checks nothing: the server does. If your `verify` takes `userId` or `identity`
from another claim, give the device a `readToken` that reads the same.

### A token that is no JWT

Then the device can't read it, so tell it how:

<!-- excerpt: examples/excerpts/browser/kit-token.ts#read-token -->
```ts
import type { ReadToken } from "@rowtide/sync/drizzle/browser";

/** For a token such as "ada.1798761600.k3Jx": the person, when it runs out, and what your server checks. */
export const readToken: ReadToken = (token) => {
  const [userId, exp] = token.split(".");
  return userId && Number(exp) > 0 ? { userId, identity: userId, exp: Number(exp) } : null;
};
```

Give it to the page and to the worker file. They must agree:

<!-- excerpt: examples/excerpts/browser/kit.tsx#read-token-page -->
```tsx
export const opaque = createSync({
  app: "my-app",
  getToken,
  hub: { readToken },
  // …
});
```

<!-- excerpt: examples/excerpts/browser/kit-sync.ts#read-token -->
```ts
serveSync({ notes: () => import("../../notes/notes").then((module) => module.notes) }, { readToken });
```

A token without a person and an end inside it can't be used as it is. Have
`getToken` put them in front.

`hub` also takes `savedWrites`, `offlineMs` and `maxWriteBytes`
([what they limit](./writes.md#limits)), for both places too. Don't raise
`savedWrites.maxAgeMs` above seven days: the kit's object keeps its receipts that
long and refuses older writes.

## The page

`createClient(object, options)` gives the hooks for one kind of object, typed from
its methods:

<!-- excerpt: examples/excerpts/browser/kit.tsx#page -->
```tsx
const { useQuery, useReplica, useWrite } = board;

function Board() {
  const replica = useReplica("team");
  const { value: list, error } = useQuery(replica, "list");
  const [problem, setProblem] = useState("");
  const write = useWrite(replica, (end) => setProblem(end.ok ? "" : refusalText(end.error)));
  if (!list) return <p>{error ? refusalText(error) : "Loading"}</p>;
  return (
    <>
      <button onClick={() => void write("add", { id: crypto.randomUUID(), body: "Buy milk" })}>Add</button>
      <p role="alert">{problem}</p>
      <ul>
        {list.map((note) => (
          <li key={note.id}>{note.body}</li>
        ))}
      </ul>
    </>
  );
}

export const App = ({ person }: { person: string | null }) => (
  <sync.SyncProvider person={person}>{person ? <Board /> : <p>Sign in first.</p>}</sync.SyncProvider>
);
```

`person` is the `userId` in their tokens. While it is null, nothing runs. Call
`signOut()` before you end your own session: it deletes the person's replicas.
Its `confirm(waiting)` is asked when changes haven't been sent yet.

### Several kinds of object

Make one `createSync` for the application, and a client for each kind. They
share the workers, the tokens and one `SyncProvider`:

<!-- excerpt: examples/excerpts/browser/kit.tsx#several -->
```tsx
export const sync = createSync({
  app: "my-app", // Names the files and locks in the browser. Never change it.
  getToken,
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

export const board = createClient(notes, sync);
// Loaded when a component first needs it.
export const plan = createClient(() => import("../../workspace/workspace").then((module) => module.workspace), sync);
```

The worker file lists them all, and so do `kinds` in the Worker and the
bindings:

<!-- excerpt: examples/excerpts/browser/kit-sync.ts#several -->
```ts
serveSync({
  notes: () => import("../../notes/notes").then((module) => module.notes),
  workspace: () => import("../../workspace/workspace").then((module) => module.workspace),
});
```

### Load the definition later

Both `createClient` and `serveSync` take a function that loads the definition, as
`plan` does above. In `serveSync` always write it like that: the shared worker
runs the same file and doesn't need the definitions. In the page it is a choice. It
keeps the definition and Drizzle out of the page's first load, and the first query
waits for them. Import `refusalText` from `@rowtide/sync/drizzle/react` then: anything
else from `@rowtide/sync/drizzle` brings Drizzle back. SQLite and Rowtide's engine
are never in the first load.

### What `useQuery` answers

`{ value, error, from }`. Both `value` and `error` are empty until there is an
answer. `from` says where it came from.

- **The replica can answer:** it does, and again after each change that can matter
  to the query.
- **It can't:** the hook asks the server over `/call`, and again after a change to
  a table the method read, after a confirmed write of this page, and when the tab
  is looked at again. That is so while the replica is being filled (after a
  second), while
  another build of the page has the replicas, when the method reads a table the
  role isn't sent, has a `history` or needs a part that isn't here, and when the
  connection has been down for five seconds though the server answers. In that last
  case, and while the replica is being filled, nothing tells the page what others
  change, so it asks every 15 seconds while the tab is in view.
- **Neither can:** `error.code` is `unavailable`.

While another answer is on its way, or can't be had, `value` stays the last one
shown. Show `error` as well: an empty list and a failed one look the same. When
someone else signs in, nothing of the last person's stays. A request without an
answer after 30 seconds is given up.

Without a network, or with the server down, the replica goes on: it answers, and
instant writes wait in it. A browser that says it is online may still not reach
you, so five seconds after the connection went the kit asks your Worker, without a
token, whether it is there, and again until the connection is back. The replica goes on
too while the object [can't use its storage](./recovery.md#an-object-that-cant-use-its-storage),
as past a spending limit.

### How a write ends

`write` from `useWrite` returns a promise that never rejects. `onEnd`, its second
argument, hears of every write of the component.

| End | What happened |
| --- | --- |
| `ok: true`, `instant: true` | It showed at once, and the server has it. |
| The same with `kept: true` | The page stops first. The write is saved on the device, and a later page sends it. The server may still refuse it. |
| `ok: true`, `instant: false` | The server ran it, and the replica shows it, or didn't within ten seconds. |
| `ok: false`, `undone: true` | It showed, and was taken back: the server refused it, or it was too old to send. |
| `ok: false`, `undone: false` | It was refused before it showed, couldn't be sent, or may have run and nobody can tell. |

`refusalText(error)` puts the error into words: the server's own message, or a
sentence for its code. With `unavailable` and
`undone: false`, `refusalText` says that it *may* not have been saved, when that is
so: the answer of a write over HTTP can be lost after the write ran, or not come
within 30 seconds. The kit sends such a write once more under the same ID, so it
runs once, and then gives up. If that second try is refused, you hear the refusal
only when the object says that the first one hadn't run.

A write belongs to the person who made it. If they sign out, or someone else signs in,
also in another tab, before it went out, it isn't sent and ends with
`unauthenticated`. If it may have gone out, it ends as above.

`onShown`, in the call's options, runs when the write shows: clear the form there, as
in `write("add", { id, body }, { onShown: () => setText("") })`.
Writes refused on a later visit are in `useLateOutcomes(replica.handle)`
([late outcomes](./writes.md#late-outcomes)). Only a replica in memory needs a
warning when the page closes:

<!-- excerpt: examples/excerpts/browser/kit.tsx#leave -->
```tsx
function LeaveWarning() {
  const state = useSyncState(sync.useSync());
  useLeaveWarning(state !== null && state.pendingWrites > 0 && !state.saved && state.lastTab);
  return null;
}
```

### After access changed

A replica that was refused (`useStatus(replica).phase` is `forbidden`) stays
stopped, also when the person is given access afterwards. Call
`replica.reopen()` once they have it, as the
[workspace example](../examples/workspace/page.tsx) does after its `create`.

## One part alone

| Part | On its own |
| --- | --- |
| `defineSync`, `visibility`, `drizzleSql` | Rules over Drizzle tables, for a `SocketSync` in an object of yours. |
| `trackedStorage`, `rowsRead`, `tablesIn` | Which tables and rows each statement read and wrote, also told ahead of it. |
| `deviceRunner(definition)` | A `ReplicaRunner`, for `deviceCode` in a worker of yours. `objectSpec` makes what `DeviceSync.open` takes, and `replicaVerdict` says whether a role may trust its replica over some tables. |
| `rowsOf(table)` | A Drizzle table for a [TanStack DB collection](./tanstack-db.md). |
| `migrate(sql, migrations)` | Runs the migrations that haven't run, and answers which did. |
| `rulesProblem`, `ruleTexts` | The [rule check](#when-you-change-a-rule), for an object of yours or a test. |
| `schemaProblem` | What the schema has and no migration made, for the same. |
| `syncObject`, `SyncObject` | The object, behind a Worker and a browser half of yours. `snapshot`, `catchUp` and `call` can be called over RPC. |
| `routeSync`, `signedTokens` | [The routes](#the-worker) and [the tokens](#your-own-sign-in-signedtokens). |
| `hubApp(names, options)` | The kit's `HubApp`, with names from `appNames(app)`. Spread it to replace one part. |
| `serveHub(self, app)` | The shared worker, with a `HubApp` of the kit's or of yours. |
| `serveHolder(self, names, runners)` | The worker with SQLite. `runners` loads a `ReplicaRunner` for each kind: `deviceRunner`'s, or one over methods of your own (`createReplicaRunner`). |
| `startSync`, `tokenSource`, `onWake` | Sync in a tab without React. It takes the same `HubApp`, for browsers without a shared worker. |

## Limits

- **Drizzle on SQLite**, `drizzle-orm` 0.44 or later, before 1.0. It is an optional
  peer: install it yourself.
- **The kit reads each statement's text** to learn which tables it touches, raw SQL
  included. It can't see through a view or a trigger: name the tables themselves.
  A write names the tables its foreign keys reached (`ON DELETE CASCADE` and the like)
  too, and those that a trigger of yours writes.
- **A method, `guard` and `write` can't be async.** They run in a transaction, which
  doesn't wait.
- **A migration can't rebuild a table that others point at** with `ON DELETE CASCADE`,
  `SET NULL` or `SET DEFAULT` while they have rows. drizzle-kit does that to change a
  column: it copies the table, drops it and renames the copy. The drop runs those
  actions, and a Durable Object can't turn foreign keys off. The kit refuses such a
  migration, before it loses anything, and says what to do instead.
- **`migrate` keeps its own list**, in the table `_migrations`. An object whose
  tables were made by Drizzle's own migrator has its list elsewhere, and the kit
  would run every migration again. Fill `_migrations` before you move one over.
- **Without a hub, a page hears of no changes by others.** That is a page where sync
  couldn't start, or a tab without `SharedWorker` that doesn't hold the replicas.
  `useQuery` asks the server there, and again after the page's own writes and when
  the tab is looked at again.
- **React** is the only library with hooks. For another, start sync with `startSync`
  and read through [TanStack DB](./tanstack-db.md), as the
  [shelf example](../examples/shelf/replica.ts) does in Vue.
