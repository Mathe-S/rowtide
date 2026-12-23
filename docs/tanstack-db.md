# TanStack DB

`@rowtide/sync/tanstack-db` gives a replica's tables to
[TanStack DB](https://tanstack.com/db) as collections. Its live queries then join,
filter, sort and count them in the page, and work out what one changed row
changes in the answer.

New in 0.3.0-alpha.1, and TanStack DB 1.0 is a release candidate. This entry
is outside what Rowtide 1.0 will promise for as long as its API still moves.

## When to use it

Rowtide's own queries (`useQuery`, `watch`) are SQLite's. A query runs again after a
change to a row it looked for, over an index if there is one. That is the right tool
for most lists, and it needs none of this.

Use a live query when one of these holds:

- **A long list on the screen changes often.** With 10,000 sorted rows and one of
  them changed, a live query took 0.9 ms and the query run again 29 ms (medians,
  on one laptop, in Node; `pnpm bench --only "sorted list"` measures yours).
- **Your page isn't React.** TanStack DB has packages for Vue, Svelte, Solid and
  Angular. The collections are the same in each.
- **The query belongs to the page**: a filter being typed, a sort the person picks.
  It needs no method on the object.

What it costs:

- **Every row of the table that the replica holds is in the page's memory too**, for
  as long as a collection is in use.
- **Opening is dearer than one query.** Those 10,000 rows took 56 ms to open as a live
  query, twice what the query takes. The second change has paid for it.
- It is another library in your page.

## Install

```sh
pnpm add @tanstack/db@1.0.0-rc.1.10
```

It is an optional peer. With a framework's package add that too, at the same
version (`@tanstack/vue-db@1.0.0-rc.1.10`): two versions of `@tanstack/db` in one
page don't know each other's collections.

## Make collections

<!-- excerpt: examples/excerpts/browser/tanstack-db.ts#collections -->
```ts
const tables = replicaTables(handle); // Once for each replica that is open.

const itemsHere = createCollection(tables.collection({ table: rowsOf(items), getKey: (item) => item.id }));
const placesHere = createCollection(tables.collection({ table: rowsOf(places), getKey: (place) => place.id }));

const list = createLiveQueryCollection((q) =>
  q
    .from({ item: itemsHere })
    .innerJoin({ place: placesHere }, ({ item, place }) => eq(item.placeId, place.id))
    .orderBy(({ item }) => item.name)
    .select(({ item, place }) => ({ id: item.id, name: item.name, place: place.name })),
);
```

`rowsOf` describes a [Drizzle](https://orm.drizzle.team) table: the rows are those a
`select()` gives, with their types. Without Drizzle, name the table and give the type
of its rows, which are then as SQLite holds them (a flag is 0 or 1):

<!-- excerpt: examples/excerpts/browser/tanstack-db.ts#named -->
```ts
type Item = { id: string; place_id: string; name: string; amount: number };
const named = createCollection(tables.collection({ table: "items", getKey: (item: Item) => item.id }));
```

`handle` is a `ReplicaHandle`: `useReplica(name).handle` in the kit's React client,
or what `DeviceSync.open` returns. Call `replicaTables` once for each handle, and use
its collections until the handle is closed.

## A page in Vue

The [shelf example](../examples/shelf/Shelf.vue) is a Vue page on the kit's
[object](../examples/shelf/shelf.ts), Worker and worker file. Sync without React
starts with `startSync`:

<!-- excerpt: examples/shelf/replica.ts#start -->
```ts
/** Sync for one person, their replica of the shelf, and its tables as collections. No framework is in this file. */
export function openShelf(person: string) {
  const names = appNames("rowtide-shelf"); // The application's name in the browser. Never change it.
  const tokens = tokenSource(getToken);
  const sync = startSync(
    names,
    {
      shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
      sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    },
    { person, viewAs: false, getToken: ({ forceRefresh }) => tokens.get({ force: forceRefresh }) },
    hubApp(names),
  );
  const handle = sync.open(objectSpec(shelf, "home"));

  const tables = replicaTables(handle);
  return {
    sync,
    handle,
    places: createCollection(tables.collection({ table: rowsOf(places), getKey: (place) => place.id })),
    items: createCollection(tables.collection({ table: rowsOf(items), getKey: (item) => item.id })),
  };
}
```

A component reads the collections. When `words` changes, the query is made anew;
when a row changes, only its line is:

<!-- excerpt: examples/shelf/Shelf.vue#queries -->
```ts
const words = ref("");
/** Things with the name of their place, by name. A changed row changes its own line; nothing is read again. */
const { data: list } = useLiveQuery(
  (q) =>
    q
      .from({ item: items })
      .innerJoin({ place: places }, ({ item, place }) => eq(item.placeId, place.id))
      .where(({ item }) => ilike(item.name, `%${words.value}%`))
      .orderBy(({ item }) => item.name)
      .orderBy(({ item }) => item.id)
      .select(({ item, place }) => ({ id: item.id, name: item.name, amount: item.amount, place: place.name })),
  [words],
);
const { data: shelves } = useLiveQuery((q) => q.from({ place: places }).orderBy(({ place }) => place.name));
/** How many kinds of thing each place holds, and how many things. */
const { data: totals } = useLiveQuery((q) =>
  q
    .from({ item: items })
    .groupBy(({ item }) => item.placeId)
    .select(({ item }) => ({ placeId: item.placeId, kinds: count(item.id), things: sum(item.amount) })),
);
```

## Writes stay named methods

A collection is for reading. Its own `insert`, `update` and `delete` throw, because
the server decides what a write does. Write with the replica's methods:

<!-- excerpt: examples/shelf/Shelf.vue#write -->
```ts
const problem = ref("");
/** A write is the replica's, by its method's name: it shows in the collections at once, and a refusal takes it back. */
async function write(method: string, args: Json) {
  problem.value = "";
  const result = await handle.write(method, args);
  if (!result.local) return void (problem.value = "The shelf isn't open yet. Try again in a moment.");
  if ("error" in result) return void (problem.value = refusalText(result.error));
  const end = await result.settled;
  if (end.outcome === "refused") problem.value = `${refusalText(end.error)} It was undone.`;
}
```

An instant write shows in every live query at once. When it is undone, or run again
over someone else's change, the queries go from one state to the next with nothing in
between, also over several tables. A write that isn't `local` is one the replica
couldn't take. Send it to the server yourself, as the kit's `useWrite` does.

## Which rows a collection has

- **What the replica holds**, the person's waiting writes among it. That is what
  their role may see, and no more.
- **A table that a page can't have fails**, with a `TableUnavailableError` that
  names the `reason`: `unruled` for a table the role isn't sent, or `history` for one whose
  old rows stay on the server.
- **It empties when access ends**: when the role stops being sent the table, when the
  person loses the object, or at sign-out.
- **While the server is away it keeps its rows.** The handle's `status` says so.
- **A table sent [in parts](./scopes.md)** needs `needs`, one part or several. The
  collection holds them while it is in use, and is ready once they are here:

<!-- excerpt: examples/excerpts/browser/tanstack-db.ts#parts -->
```ts
const december = createCollection(
  tables.collection({ table: rowsOf(items), getKey: (item) => item.id, needs: scope("month", "2026-12") }),
);
```

## Where it differs from SQLite

- **Text sorts as people sort it.** TanStack DB compares text by the rules of a
  language, and SQLite by its bytes: `a, B, c` in one is `B, a, c` in the other. Give
  `orderBy` its `stringSort: "lexical"` option where a list must match one from a
  method.
- **Ties have no order of their own.** Sort by the key last.

## The trial behind it

This entry was to be kept only if it passed two tests, set before it was written:

1. One row changed in a sorted list of 10,000 must cost a fifth of a rerun or less.
   It costs about a thirtieth: 0.9 ms against 29 ms.
2. No live query may show a moment that never was, when a write is undone or run
   again over two joined tables. [None does](../test/tanstack-db.test.mjs), and the
   [simulation](../test/simulation/) compares collections and a join with the
   replica after every step.
