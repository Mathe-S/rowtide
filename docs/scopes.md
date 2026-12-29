# Objects too large to hold whole

A replica holds every row of its object that the person may see. That is
what makes queries local and offline work, and it is right up to some tens
of thousands of rows. Past that, the first opening is slow and the device
keeps rows nobody looks at. A **scope** is a named part of an object: the
device holds the parts its pages use, and asks your server for the rest.

Scopes are optional: an object without them is held whole.

**First ask whether you need one.** An object per project or per workspace is
simpler: it opens alone, and its writes don't wait for the others'. Scopes
are for rows that must share an object, because one transaction or one
query on the server spans them, and that grow without end.

## Say what the parts are

These rules are made with the kit's `defineSync`. In
[`defineObject`](kit.md#parts-of-a-large-object), `scopes` takes the same, and
`needs` gets arguments that are checked and typed.

<!-- excerpt: examples/excerpts/worker/scopes.ts#define -->
```ts
import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";

const isId = (args: unknown) => typeof args === "string" && args.length <= 36;

export const rules = defineSync(schema, {
  roles: ["member"],
  roleOf: ({ db, caller }) => db.select({ role: members.role }).from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  tables: {
    members: visibility(members, { roles: { member: { rows: all } } }),
    projects: visibility(projects, { roles: { member: { rows: all } } }),
    tasks: visibility(tasks, { roles: { member: { rows: all } } }),
    // Which part a comment is in changes when its task moves.
    comments: visibility(comments, { roles: { member: { rows: all } }, dependsOn: [on(tasks, "taskId")] }),
  },
  scopes: {
    // One project's tasks, with their comments.
    project: {
      args: isId,
      tables: {
        tasks: (id) => eq(tasks.projectId, id as string),
        comments: (id, db) => inArray(comments.taskId, db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, id as string))),
      },
    },
  },
});
```

- **A table that a scope names is sent in parts**: a device holds a row of it
  when the person's role may see it *and* one of the device's scopes has it.
  `members` and `projects` above are in no scope, so every device holds them
  whole. Keep small tables that pages always show whole.
- **A scope never gives anyone more.** The role's rule is always joined to it
  with `AND`. Following another person's part brings nothing.
- **`args` checks what a device sends**, as a method checks its arguments. Only
  `true` lets it through; otherwise the device hears `refused` with
  `invalid_args`.
- **Name every table a page reads together.** A project's comments come with
  its tasks here. A scope with the tasks alone would leave
  a page with tasks and, seemingly, no comments.
- **The condition asks only its arguments and the rows.** Not the clock, and not
  who is asking: Rowtide would not notice when the answer changes.
- **A condition that reads another table depends on it.** The kit's object finds
  that; a host with one of its own names the table in the rule's `dependsOn`. Use
  [`on()`](auth-and-visibility.md#dependencies-on-one-row) when each row hangs on
  one row of it. Don't wrap it in `own()` unless the scope only ever has the
  person's own rows: someone else's task that moves also moves its comments
  between parts.
- **Index what the condition asks for.** The object runs it when a device
  follows the part, and for the rows of each commit. Without an index on
  `tasks.project_id` it reads the whole table each time, and Cloudflare bills
  rows read.

The names of the scopes of each table are part of the
[schema version](schema-and-migrations.md#the-schema-version): adding or
removing one replaces every replica. Changing a condition isn't; change
`rulesRevision` with it, as for [a rule](schema-and-migrations.md#changing-a-rule).
The kit's [rule check](kit.md#when-you-change-a-rule) doesn't notice such a change.

## Say what each method needs

<!-- excerpt: examples/excerpts/worker/scopes.ts#needs -->
```ts
import { scope } from "@rowtide/sync/core";

"tasks.inProject": {
  type: "query",
  needs: (args) => scope("project", (args as { projectId: string }).projectId),
  run: ({ db }, args) => db.select().from(tasks).where(eq(tasks.projectId, (args as { projectId: string }).projectId)).all(),
},
"tasks.rename": {
  type: "mutation",
  instant: true,
  // The page knows the project, so it says so: the replica can't look it up in a part it may not hold.
  needs: (args) => scope("project", (args as { projectId: string }).projectId),
  run: ({ db }, args) => {
    const { id, title } = args as { id: string; title: string };
    db.update(tasks).set({ title }).where(eq(tasks.id, id)).run();
    return null;
  },
},
// No `needs`: it looks through every project, so the server answers it.
"tasks.search": {
  type: "query",
  run: ({ db }, args) => db.select().from(tasks).where(eq(tasks.title, (args as { title: string }).title)).all(),
},
```

A replica with half the rows must not answer as if it had all. So a method
that touches a table sent in parts runs there only when it has `needs` and the
replica holds every scope that it names. Otherwise it is not local, and your
page asks the server as it does for any such answer:

| `reason` | Why |
| --- | --- |
| `not-held` | The part isn't here: no page uses it, or its rows are on their way. The method wasn't run. |
| `unscoped` | It touched a table sent in parts and has no `needs`, or none that is of that table. |

Rowtide checks that each table has a part, not that the method stays
inside it. A `tasks.inProject` that read every task would answer with those of
the projects at hand. That check is yours, as `verdict` and `complete` are.

An instant write needs its part for the same reason: a rename of a task the
replica doesn't hold would write nothing. Its part stays on the device until the
server has answered the write.

## Use a part in a page

<!-- excerpt: examples/excerpts/browser/scopes.tsx#use -->
```tsx
import { useReplicaQuery, useScope } from "@rowtide/sync/react";

function Project({ replica, id }: { replica: ReplicaReader | null; id: string }) {
  const part = useScope(replica, "project", id);
  const tasks = useReplicaQuery<Task[]>(replica, "tasks.inProject", { projectId: id });
  if (part.refused) return <p role="alert">This project can't be opened.</p>;
  // Not local until the part is here: show what your server answers meanwhile.
  if (!tasks?.local || !("value" in tasks)) return <TasksFromTheServer projectId={id} />;
  return <TaskList tasks={tasks.value} />;
}
```

`useScope` fetches the part when the component mounts, unless the device has it,
and lets it go when it unmounts. Several components and tabs may use the same
part; it is fetched once. Outside React it is `ReplicaHandle.holdScope`. The kit's
client has a `useScope` too, and its `useQuery` asks the server until the part is here.

**A part stays for seven days after its last use** (`HubApp.scopeMs`), so that
coming back shows it at once and offline. Then it goes, with the rows that no
other part has. One that a waiting write needs stays. A page that is open has its
parts kept up to date; one that comes back catches up on all it holds.

A person who may go offline should have the parts they will want before
they do. Use them from a component that is always there.

## "The last 90 days"

The tempting scope is `since(day)`, with the day 90 days ago. It works, but it is
another part every day, and each is fetched whole. **Cut time into pieces that
stay the same** instead:

<!-- excerpt: examples/excerpts/worker/scopes.ts#months -->
```ts
scopes: {
  // What isn't done, whenever it was made.
  open: { args: (args) => args === null, tables: { tasks: () => isNull(tasks.doneAt) } },
  // What was done in one month: "2026-12".
  doneIn: { args: isMonth, tables: { tasks: (month) => and(gte(tasks.doneAt, `${month}-01`), lt(tasks.doneAt, `${month}-32`)) } },
},
```

<!-- excerpt: examples/excerpts/browser/scopes.tsx#months -->
```tsx
/** The months to hold for the last `count`, newest first: the same all month. */
function lastMonths(count: number, today = new Date()): string[] {
  return Array.from({ length: count }, (_, back) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1)).toISOString().slice(0, 7));
}

function Month({ replica, month }: { replica: ReplicaReader | null; month: string }) {
  useScope(replica, "doneIn", month);
  return null;
}

const History = ({ replica }: { replica: ReplicaReader | null }) => lastMonths(4).map((month) => <Month key={month} replica={replica} month={month} />);
```

Four months cover 90 days. Each is fetched once, a new one is small, and
old ones go by themselves. What isn't done has a part of its own, so that a
task from last year is still there. A query over all of it lists all five in
`needs`.

## What stays on the server

Leave out `needs` for a method whose answer depends on rows a device may not
have:

- a search, a count or a sum over everything;
- a report, an export;
- a check that no other row has this name. As an instant write it would pass on
  the device and be refused by the server.

The page asks for these over your own route, as before, and they don't work
offline.

## What it costs, and the limits

- A device holds **100 scopes** of an object at most, and a scope's name and
  arguments may take **100 bytes** together, as JSON. When the device has 100 and
  needs another, the ones unused for longest go early. When all are in use, the
  new one is refused with `too_large`.
- Every device of a role hears **the IDs of rows of that role written outside its
  parts**, because the object doesn't know which it held before. IDs only, and
  only of rows the role may see. For large imports that is what the parts don't
  save.
- Devices with the same role and the same scopes share one read after a commit.
  Devices with different scopes each cost one of their own.
- A device whose object no longer has one of its scopes starts over with a
  snapshot.
- `pnpm bench --only opening` measures the first opening of an object of 100,000
  rows with a part of 100: about 9 ms on a laptop, without the network. The
  same rows held whole take the device about 460 ms.

How it works between the two ends is in [the protocol](protocol.md#parts-of-an-object),
and why it is so in [decision 0008](decisions/0008-parts-of-an-object.md).
