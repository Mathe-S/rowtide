# Add Rowtide to an application you have

You keep your sign-in, your database and your page. One kind of thing that people
share moves into Durable Objects: a team's tasks, say. Its rows are then on
each person's device, live and offline.

This page and [the one on tests](./testing.md) are what you need; the other guides are for
looking things up. The example is a Worker with sessions and tasks in D1. A lead has a note on each task
that members must not see. Another server or database works the same way, as long as
the objects run on Cloudflare. All of it is run by the repository's tests.

## 1. Choose the object

One object holds what one group of people works on together, and has one role for each
of them: a team, a board, a document. Name it by the ID you have for it.

- One transaction can't span two objects, and a query reads one.
- A device holds all of an object that its role may see, unless you give it
  [parts](./scopes.md). Tens of thousands of rows are fine.
- Leave in your database what isn't shared live: accounts, billing, reports.

**Then ask where a person's role is kept.** In a table, one for each person and team? Follow
this page as it is. In the sign-in session, or can two people have the same name? Then also
read [this part](#when-the-role-is-in-the-session) before you write anything, or a member can be sent
what is for leads.

A name may have 1 to 200 letters, digits and `_ . ~ -`. For any other ID, such as
"Red team", take its hash. Make it on the server and send it to the page with who is
signed in, because the page, `allow` and `idFromName` must all use the same:

<!-- excerpt: examples/excerpts/worker/existing-app.ts#name -->
```ts
/** An object's name for any text. The server makes it, and tells the page. */
export async function nameFor(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
```

## 2. Install, and configure

```sh
npm install @rowtide/sync@next drizzle-orm
```

To your Vite config add `worker: { format: "es" }` and
`optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] }` ([why](./setup.md#vite)). To
`wrangler.jsonc` add the class and the route:

```jsonc
"durable_objects": { "bindings": [{ "name": "TEAM", "class_name": "TeamObject" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["TeamObject"] }],
"secrets": { "required": ["TOKEN_SECRET"] },
// In "assets": the Worker must answer these, not the page.
"run_worker_first": ["/api/*", "/live/*"]
```

`TOKEN_SECRET` signs the tokens your Worker gives its own pages. Put a random one in
`.dev.vars`, **which git must ignore**, and another one where you deploy
([how](./setup.md#the-tokens-secret)):

```sh
echo ".dev.vars" >> .gitignore && echo "TOKEN_SECRET=$(openssl rand -hex 32)" >> .dev.vars
```

## 3. Describe it

One file, which your Worker and the browser's worker both load:

<!-- excerpt: examples/excerpts/worker/existing-app.ts#model -->
```ts
const members = sqliteTable("members", {
  userId: textColumn("user_id").primaryKey(),
  role: textColumn("role", { enum: ["lead", "member"] }).notNull(),
});
const tasks = sqliteTable("tasks", {
  id: textColumn("id").primaryKey(),
  title: textColumn("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull(),
  leadNote: textColumn("lead_note"),
  createdAt: integer("created_at").notNull(),
});
export type Role = typeof members.$inferSelect.role;
export type Task = Omit<typeof tasks.$inferSelect, "leadNote"> & { leadNote?: string | null };
const id = text(36, /^[a-z0-9-]{8,36}$/);

export const team = defineObject({
  kind: "team",
  schema: { members, tasks },
  migrations: [
    {
      tag: "0000_team",
      sql: `CREATE TABLE members (user_id TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL, lead_note TEXT, created_at INTEGER NOT NULL)`,
    },
  ],
  roles: ["lead", "member"],
  roleOf: ({ db, caller }) => db.select().from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  visibility: {
    members: notSent("roles are kept for roleOf; the page has its own list of people"),
    tasks: { lead: all, member: { rows: all, columns: ["id", "title", "done", "createdAt"] } },
  },
  methods: ({ query, mutation }) => ({
    list: query(({ db, role }): Task[] => {
      const { leadNote, ...shown } = { id: tasks.id, title: tasks.title, done: tasks.done, createdAt: tasks.createdAt, leadNote: tasks.leadNote };
      // `visibility` filters replicas. The server answers this query too, so it leaves the note out itself.
      const rows = role === "lead" ? db.select({ ...shown, leadNote }).from(tasks) : db.select(shown).from(tasks);
      return rows.orderBy(asc(tasks.createdAt), asc(tasks.id)).all();
    }),
    add: mutation({
      instant: true,
      args: { id, title: text(200) },
      run: ({ db, now }, task) => void db.insert(tasks).values({ ...task, done: false, createdAt: now }).run(),
    }),
    check: mutation({
      instant: true,
      args: { id, done: flag },
      run: ({ db }, { id, done }) => void db.update(tasks).set({ done }).where(eq(tasks.id, id)).run(),
    }),
    note: mutation({
      instant: true,
      args: { id, text: optional(text(2_000)) }, // Left out, it clears the note: `text` refuses "".
      run({ db, role }, { id, text }) {
        if (role !== "lead") throw new Refusal("forbidden", "Only a lead writes this.");
        db.update(tasks).set({ leadNote: text ?? null }).where(eq(tasks.id, id)).run();
      },
    }),
  }),
});
```

- **The column for the team is gone.** The object is the team.
- **`members` has the roles,** as your database told them ([below](#4-the-object-and-who-gets-in)).
  `roleOf` can read only the object's own rows. Without a row there is no access.
- **Leave the note out twice:** in `visibility`, for the replicas, and in the query,
  which the server answers too while a replica can't.
- **The arguments must fit the rows you have.** Old IDs of another kind need another
  pattern, or those rows show and can't be changed. `text` refuses `""`, so where
  your application takes an empty title, take `optional(text(200))` and store `""` yourself.
- Keep the names your page uses for the fields, and it changes less.

## 4. The object, and who gets in

<!-- excerpt: examples/excerpts/worker/existing-app.ts#object -->
```ts
const verify: Verify<Env> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);
const MOVED = "moved from D1";

/** What it adds is for your Worker, over RPC. No browser can call it, and it checks no one: your Worker does. */
export class TeamObject extends syncObject(team, { verify }) {
  /** What your own database says of a person: their role here, or null for none. An open page hears of it at once. */
  setRole(userId: string, role: Role | null): void {
    if ((this.db.select().from(members).where(eq(members.userId, userId)).get()?.role ?? null) === role) return;
    this.write((db) => {
      if (role === null) db.delete(members).where(eq(members.userId, userId)).run();
      else db.insert(members).values({ userId, role }).onConflictDoUpdate({ target: members.userId, set: { role } }).run();
    });
  }

  hasMoved(): boolean {
    return this.ctx.storage.kv.get(MOVED) === true;
  }

  /** The rows you have, once: the mark is written in their transaction. */
  move(rows: (typeof tasks.$inferSelect)[]): void {
    this.write((db) => {
      if (this.hasMoved()) return;
      for (const row of rows) db.insert(tasks).values(row).run();
      this.ctx.storage.kv.put(MOVED, true);
    });
  }
}
```

Every way to an object goes through `allow`. That is the place to ask your own database
who someone is, and to give the object the rows it has never had:

<!-- excerpt: examples/excerpts/worker/existing-app.ts#enter -->
```ts
/** Your own rule, whatever it is: what this person is in this team, or null. */
async function roleIn(env: Env, userId: string, teamId: string): Promise<Role | null> {
  const found = await drizzle(env.DB).select().from(memberships).where(and(eq(memberships.userId, userId), eq(memberships.teamId, teamId))).get();
  return found?.role ?? null;
}

/** Whether they may open the team's object. Then it has the old rows and their role before they reach it. */
async function enter(env: Env, userId: string, teamId: string): Promise<boolean> {
  const role = await roleIn(env, userId, teamId);
  if (!role) return false;
  const object = env.TEAM.get(env.TEAM.idFromName(teamId));
  if (!(await object.hasMoved())) {
    const rows = await drizzle(env.DB).select().from(oldTasks).where(eq(oldTasks.teamId, teamId)).all();
    await object.move(rows.map(({ teamId: _teamId, ...task }) => task));
  }
  await object.setRole(userId, role);
  return true;
}
```

Put the routes in front of your own:

<!-- excerpt: examples/excerpts/worker/existing-app.ts#worker -->
```ts
/** `POST /api/sync-token`, behind your own sign-in: a cookie, say. */
export async function token(request: Request, env: Env): Promise<Response> {
  const session = await sessionOf(request, env);
  if (!session) return new Response(null, { status: 401 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(session.userId), { headers: { "cache-control": "no-store" } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const answer = await routeSync(request, env, { team: "TEAM" }, { verify, allow: ({ name }, caller, env) => enter(env, caller.userId, name) });
    return answer ?? app.fetch(request, env); // All you had: Hono, say, with the token's route.
  },
};
```

- **Call `setRole` where your application changes a role or removes someone.** `allow` is
  asked when a page connects, and an open one stays connected for hours. With `setRole` it
  gets the rows of its new role at once, and with `null` its replica is deleted.
- Someone whom `allow` refuses gets nothing, and what an earlier visit left on
  their device is deleted. So throw when your database doesn't answer, and don't return false.
- Many thousands of rows: send `move` a part at a time, and set the mark with the last.
- The rows in your database stay as they were, so you can go back. What people write from
  now on is in the object alone. Other code of yours reads it over RPC, from a
  method you add to the class.

### When the role is in the session

**One `userId` has one role in an object.** That fits a table of members. It doesn't fit
an application where the *sign-in* has the role, so that someone can be a lead in one
browser and a member in another, or where two people may have the same name. There, who
connects last would set the role of both, **and the member's page would get the lead's
notes.**

So make one ID of everything that tells them apart, and use it wherever this page says
`userId`: in `issue`, in `setRole`, and as `person` in the page, which gets it from your server.
`roleOfId` stands in for `roleIn`:

<!-- excerpt: examples/excerpts/worker/existing-app.ts#session -->
```ts
/** For a sign-in that has the team and the role: one ID for all that tells people apart. As JSON, because a name may have any character. */
export const idOf = (session: { userId: string; team: string; role: Role }): string => JSON.stringify([session.team, session.role, session.userId]);

/** `roleIn` for such an ID. Your server signed it, so it says what the session said. */
export function roleOfId(id: string, team: string): Role | null {
  const [theirs, role] = JSON.parse(id) as [string, Role, string];
  return theirs === team ? role : null;
}
```

Someone who signs in on the same device with another role then starts with a new replica,
and changes that they hadn't sent are lost.

## 5. The page

Beside it goes the browser's worker, `sync.ts`:

<!-- excerpt: none, two names of the reader's own files -->
```ts
import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ team: () => import("./team").then((module) => module.team) });
```

<!-- excerpt: examples/excerpts/browser/existing-app.tsx#page -->
```tsx
const { SyncProvider, signOut, useQuery, useReplica, useWrite } = createClient(team, {
  app: "my-app", // Names the files in the browser. Never change it.
  async getToken() {
    const answer = await fetch("/api/sync-token", { method: "POST" });
    if (answer.status === 401) return null; // Signed out. It deletes the replicas, so anything else must throw.
    if (!answer.ok) throw new Error(`/api/sync-token answered ${answer.status}`);
    return answer.text();
  },
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});
```

Put the provider around what reads the object. `person` is the `userId` that the token is
issued for:

<!-- excerpt: examples/excerpts/browser/existing-app.tsx#provider -->
```tsx
<SyncProvider person={me?.userId ?? null}>{me && <List teamId={me.teamId} />}</SyncProvider>
```

Then replace the fetching with hooks:

<!-- excerpt: examples/excerpts/browser/existing-app.tsx#list -->
```tsx
const replica = useReplica(teamId);
const { value: tasks } = useQuery(replica, "list"); // Was: useState, and a fetch in an effect.
const write = useWrite(replica, (end) => setProblem(end.ok ? "" : refusalText(end.error))); // Was: a fetch, then a reload of the list.
```

- Make the ID of a new row in the page, with `crypto.randomUUID()`: the write runs in the
  replica and again on the server, and both must make the same row.
- Take out what you had for speed: the optimistic copy, the reload after a write, polling.
- **Show `problem`.** A write shows at once, and the server may still refuse it.
- An input with `defaultValue` doesn't show what someone else changed. Give it
  `key={value}` too, as the [notes example](../examples/notes/page.tsx) does.
- **Call `signOut` before you end the session.** It deletes that person's rows from the
  device. Its `confirm(waiting)` is asked when changes haven't been sent yet. With `person`
  at null and no `signOut` they stay, for a session that ran out: the person finds them again.
- The rows are there without a network. For the page itself to open without one, copy
  [two small files](./setup.md#open-the-page-without-a-network).

## 6. Prove it

Make a row with the old build first, then run the new one on the same local data, and
[test it with two people](./testing.md):

- The old rows are there, once, also after a restart.
- Someone of another team gets nothing, and neither do you with an object's name that isn't yours.
- A member never *receives* the note. Look at what arrived, not at the page.
- The same with one person signed in twice, as a member and as a lead, if your sign-in lets them.
- A row added offline shows at once, and reaches the other person after coming back.

## 7. Deploy it

- **A page that is open during the deploy still calls your old routes.** Keep them for a
  while, but have them read and write the object, over RPC, with methods that you add beside
  `move`. The one that lists too, or an old page doesn't see what it just added. They
  check rights as before: a method of the class checks no one.
- **For some seconds your old Worker still runs too,** and may write to your table after a
  team's rows were read from it. If one lost write matters, close the table first: keep a
  list of the teams that moved, have a trigger on the table refuse writes for them
  (`RAISE(ABORT, …)`), and add the team to the list before you read its rows.
- Keep the old table until you know that you won't go back.

Later changes of the tables are [migrations of the object](./schema-and-migrations.md).
What Rowtide doesn't do is in [the limitations](./limitations.md).
