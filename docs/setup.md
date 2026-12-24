# Setup

How to wire Rowtide into React, Vite, Cloudflare Workers and the browser's
storage. Each section says what the examples do and why. The
[Quickstart](./quickstart.md) builds the example up step by step, and the
[README](../README.md) describes what each entry exports.

## React

`@rowtide/sync/react` holds `copyReader` and the hooks: `useSyncState`,
`useCopyStatus`, `useCopyQuery`, `useCopyWrite`, `useLateOutcomes`,
`useHeldTooLong` and `useLeaveWarning`. The entry imports only types from
the browser entry, so importing it adds no sync code to a page.

Start the client in an effect, with a dynamic import of the browser entry.
The examples import their own `tab.ts`, which imports
`@rowtide/sync/browser` ([`useSync`](../examples/shared/browser/react.tsx)):

<!-- excerpt: examples/shared/browser/react.tsx#setup-use-sync -->
```tsx
useEffect(() => {
  if (!person) return;
  let stopped = false;
  let started: DeviceSync | null = null;
  void Promise.all([import("./tab"), schemasOf(app.loaders)]).then(([{ startSync }, schemas]) => {
    if (stopped) return;
    started = startSync(app.names, app.workers, schemas, app.session, person, (object, message) => console.error(`Replica ${object.split("/")[0]}: ${message}`));
    running.set(app, started); // for signOut
    setSync(started);
  });
  return () => {
    stopped = true;
    running.delete(app);
    setSync(null);
    void started?.stop();
  };
}, [app, person]);
```

Make one `CopyReader` per replica, outside render:
`copyReader(sync.open(spec))`, where `spec` is what
`await deviceCode(loaders).spec(kind, name)` gives (`null` for a kind with
no visibility rules). Close the handle when the component unmounts
([`useReplica`](../examples/shared/browser/react.tsx)).

Server rendering: the hooks that read sync take `null` for "not started".
`useSyncState`, `useCopyStatus` and `useCopyQuery` answer `null` then, and
also while rendering on a server. `useLateOutcomes` answers an empty list,
and a `useCopyWrite` write answers `not-ready`. Nothing in the hooks touches
a browser global outside an effect. A component that gets `null` renders its
loading state or reads from the server.

A query answer with `local: false` means "ask your server". Its `reason`
says why: `not-ready`, `unruled`, `no-method`, `history` or `unavailable`.
A write answer with `local: false` means "send a confirmed write", except
`lost`: past the [limits](./writes.md#limits) for waiting writes, where the
examples refuse the write and say the connection is down. A `too-large`
one needs a way with room for it, such as HTTP. A saved replica
keeps its waiting writes when the browser closes
([writes](./writes.md#writes-that-outlive-the-browser)), so only one in
memory needs a leave warning. The tab state has what that takes:

<!-- excerpt: examples/excerpts/browser/setup.tsx#setup-leave-warning -->
```tsx
const state = useSyncState(sync);
useLeaveWarning(state !== null && state.pendingWrites > 0 && !state.saved && state.lastTab);
```

## Vite

Both examples use the same config
([`notes/vite.config.ts`](../examples/notes/vite.config.ts)):

<!-- excerpt: examples/notes/vite.config.ts#setup-vite -->
```ts
export default defineConfig({
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: true },
  // The two workers are ES modules, each its own file.
  worker: { format: "es" },
  // The engine's WASM is loaded by the SQLite worker at run time.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
```

- **Worker entries.** The host names its two worker files with
  `new URL("./sqlite-worker.ts", import.meta.url)` inside `new Worker(…)`
  and `new URL("./shared-worker.ts", import.meta.url)` inside
  `new SharedWorker(…)` ([`notes/src/app.ts`](../examples/notes/src/app.ts)).
  Vite sees that pattern and emits each worker as its own file. Both are
  module workers (`type: "module"`), and `worker.format: "es"` builds them
  as ES modules, so the SQLite worker's dynamic imports (device code,
  SQLite) stay separate chunks.
- **WASM asset.** `@sqlite.org/sqlite-wasm` finds `sqlite3.wasm` through
  `new URL("sqlite3.wasm", import.meta.url)`. Vite emits it as an asset of
  the build. Excluding the package from dependency pre-bundling keeps that
  URL pointing at the real file during development.
- **Where WASM loads.** Only the SQLite worker imports
  `@sqlite.org/sqlite-wasm`, through `createSqliteLoader`, so a page never
  downloads it. The browser entry imports SQLite types only.
- The built `dist/` holds the page, and `dist/assets/` a
  `sqlite-worker-*.js`, a `shared-worker-*.js` and a `sqlite3-*.wasm`.

### The shared worker's name

A browser joins a page to a running shared worker by the worker's URL and
its `name`. A deploy that only adds a migration may leave the worker's file,
and so its URL, as it was. New pages then join the hub of the old ones, and
a hub follows one schema version of each object: that of the first tab that
opened it. The new pages are told to reload for the version they already
have, and get no replica while tabs stay on that hub.

So **put the schema version of every kind in the name**. The examples read it
from the device code before they start sync
([`react.tsx`](../examples/shared/browser/react.tsx)), and
[`notes/src/app.ts`](../examples/notes/src/app.ts) adds it to the name:

<!-- excerpt: examples/shared/browser/react.tsx#setup-worker-name -->
```tsx
/** The schema version of each kind's device code, as one text: another when any of them changes. */
async function schemasOf<Kind extends string>(loaders: DeviceCodeLoaders<Kind, Caller>): Promise<string> {
  const code = deviceCode<Kind, Caller>(loaders);
  const runners = await Promise.all(code.kinds.map((kind) => code.load(kind)));
  return runners.map((runner) => runner.schemaVersion ?? "none").join("+");
}
```

Pages of two versions then have a hub each, and the page opened last
[gets the replicas](./recovery.md#two-builds-open-at-once). This loads the
device code of every kind first. Where that is too much, an ID of the build
does as well: every deploy then has a hub of its own. Keep the holder lock
and the replicas' location the same in every build.

## Cloudflare Workers

The examples serve the built page as static assets and let the Worker
answer the API and socket routes
([`notes/wrangler.jsonc`](../examples/notes/wrangler.jsonc)):

<!-- excerpt: examples/notes/wrangler.jsonc#setup-wrangler -->
```jsonc
"main": "worker.ts",
"compatibility_date": "2026-10-01",
// The built page (vite build). The Worker answers /api and /live itself.
"assets": { "directory": "./dist", "not_found_handling": "single-page-application", "run_worker_first": ["/api/*", "/live/*"] },
"durable_objects": { "bindings": [{ "name": "NOTES", "class_name": "NotesObject" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["NotesObject"] }],
```

- **SQLite storage.** Rowtide's server side reads and writes through
  `ctx.storage.sql` and `transactionSync`, so each object class must be a
  SQLite-backed Durable Object (`new_sqlite_classes`).
- **Tables and triggers.** In the constructor, inside
  `blockConcurrencyWhile`, run the host's migrations, then
  `createSyncTables(ctx.storage.sql)`, then
  `reconcileTriggers(ctx.storage, rules)`. Call it on every start: it also
  turns `recursive_triggers` on for the object's connection, which SQLite
  doesn't keep, and looks at the rules' revision
  ([after a change of rules](./schema-and-migrations.md#changing-a-rule)).
  `createSyncTables` never changes a table that exists. A host with its own migrations for these tables may
  create them from `SYNC_TABLES_SQL` instead.
- **WebSocket hibernation.** Accept sockets with
  `ctx.acceptWebSocket(socket, [socketId])`: `SocketSync` finds a socket by
  that tag. Store at least `socketId` and the verified `caller` with
  `serializeAttachment` (the examples add the socket's `path`). `SocketSync`
  adds `sync: { v, role, n, check }` and, after a message that couldn't be
  sent, `unsent`, and leaves other fields alone, so a woken object needs
  nothing else. Pass a parsed `sync`, `rows` or `check` message
  (`parseSyncClientMessage`) to
  `SocketSync.receive` and call `forget(socketId)` on close and error. The
  examples answer pings with `setWebSocketAutoResponse`, without waking the
  object.
- **Writes.** Every transaction that writes a ruled table raises the
  version once, first (`raiseVersion`), so the triggers log its rows under a
  new version. A host that sees each statement can raise it only when needed:
  before the first one for which `writesRuledTable` is true. Give it what
  `tablesReachingRules` finds after the migrations: also the tables whose
  foreign keys or triggers write a ruled one. After the commit, call
  `afterCommit` before answering the writer.
- **Pruning.** `pruneChanges(storage, now, windowMs)` deletes log entries
  older than the catch-up window (`CATCH_UP_WINDOW_MS`, seven days), at most
  5,000 a run, and records how far the log still reaches. Schedule it with
  your own jobs, and schedule the next run also when one fails: the platform
  retries an alarm that throws a few times, then never again. The examples set an alarm after a write when none is set,
  and reschedule from the alarm with `nextPruneDelay`:

<!-- excerpt: examples/shared/sync-object.ts#setup-alarm -->
```ts
async alarm() {
  const window = this.#definition.sync.catchUpWindowMs;
  // A run that fails is tried again tomorrow: thrown, it would be retried a few times and then never.
  let delay: number | null = PRUNE_INTERVAL_MS;
  try {
    const { more } = pruneChanges(this.ctx.storage, Date.now(), window);
    delay = nextPruneDelay(this.ctx.storage.sql, Date.now(), window, more);
  } catch (error) {
    console.error("Pruning the change log failed", error instanceof Error ? error.message : "unknown error");
  }
  if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
}
```

- **Routes.** The server names a snapshot at the socket's path plus
  `/snapshot`. A returning replica asks for a catch-up with a `POST` to
  `/live/<kind>/<name>/catch-up` while its socket opens, or to the address
  `HubApp.catchUpUrl` gives; without that route, or without `fetch` in the
  hub, the socket catches up alone. `objectPath` builds
  `/live/<kind>/<name>`.

## Browser storage

The SQLite worker opens a `CopyStore` per mode
([`shared/browser/holder.ts`](../examples/shared/browser/holder.ts)):

<!-- excerpt: examples/shared/browser/holder.ts#setup-open-store -->
```ts
openStore: (mode) =>
  openStoreRetrying(mode, (options) => CopyStore.open(options, { location: names.location, loadSqlite, unusedMs: UNUSED_MS }), SAVED_STORE_RETRIES_MS),
```

- **Location.** `location` is `{ poolName, root, suffix }`. Replicas live in
  the origin private file system through SQLite's SAH pool VFS, named
  `poolName`. A replica's path is `root`, a hash of the person, then the
  object kind and a hash of its name, so no file name holds an ID. Give each
  application its own pool, and keep the pool, root and suffix stable
  across upgrades, or replicas are left behind.
- **Saved and memory.** `saved` keeps replicas in the private file system
  where the browser allows it, else in memory. `memory` never saves; the
  hub uses it when a tab's `viewAs` or its token says so. Check
  `store.saved` and `store.fallback`, which a tab sees as `saved` and
  `fallback` in its state. `openStoreRetrying` retries a saved store while
  a closing tab's worker still holds the files, then falls back to memory.
- **Retention.** Opening a store deletes replicas unused for longer than
  `unusedMs`, and files that aren't readable replicas. The examples keep 30
  days.
- **Sign-out.** `sync.signOut()` records the sign-out in `localStorage`
  (`signOuts(config)`), asks the hub's holder to delete the person's
  replicas, and otherwise removes the pool's folder, which holds everyone's
  replicas. It resolves `holder`, `folder` or `later`; the next hub with a
  holder finishes a `later`. A tab that starts for another person also
  records the previous one for a wipe.
- **Web Locks.** One tab holds the replicas at a time, under the
  `holderLock`, and runs the SQLite worker. Other tabs wait on the lock; the
  browser hands it to the next when that tab goes, or when a page of
  [another build](./recovery.md#two-builds-open-at-once) is opened. Tabs and the hub hold
  locks under `tabLockPrefix` and `hubLockPrefix`, so each learns when the
  other closes. Without Web Locks or workers the tab state is
  `unsupported`.
- **No SharedWorker.** The tab that takes the holder lock runs the hub
  itself (`createHub` with `locks: null`) and owns the sockets. Other tabs
  read `elsewhere` and should read from the server. Sign-out reaches that
  hub over `fallbackChannel`.
