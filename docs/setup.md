# Setup

How to wire Rowtide into React, Vite, Cloudflare Workers and the browser's
storage. Each section says what the examples do and why. The
[Quickstart](./quickstart.md) walks through the same files in order, and the
[README](../README.md) is the API reference.

## React

`@rowtide/sync/react` holds `copyReader` and the hooks: `useSyncState`,
`useCopyStatus`, `useCopyQuery`, `useCopyWrite`, `useHeldTooLong` and
`useLeaveWarning`. The entry imports only types from the browser entry, so
importing it adds no sync code to a page.

Start the client in an effect, with a dynamic import of the browser entry.
The examples import their own `tab.ts`, which imports
`@rowtide/sync/browser` ([`useSync`](../examples/shared/browser/react.tsx)):

```tsx
useEffect(() => {
  if (!person) return;
  let stopped = false;
  let started: DeviceSync | null = null;
  void import("./tab").then(({ startSync }) => {
    if (stopped) return;
    started = startSync(app.names, app.workers, app.session, person);
    setSync(started);
  });
  return () => {
    stopped = true;
    setSync(null);
    void started?.stop();
  };
}, [app, person]);
```

Make one `CopyReader` per replica, outside render:
`copyReader(sync.open(spec))`, where `spec` comes from `deviceCode(loaders).spec(kind, name)`. Close the
handle when the component unmounts
([`useReplica`](../examples/shared/browser/react.tsx)).

Server rendering: every hook takes `null` for "not started" and answers
`null` then, and also while rendering on a server. Nothing in the hooks
touches a browser global outside an effect. A component that gets `null`
renders its loading state or reads from the server.

A query answer with `local: false` means "ask your server". Its `reason`
says why: `not-ready`, `unruled`, `no-method`, `history` or `unavailable`.
A write answer with `local: false` means "send a confirmed write". The tab
state carries what a leave warning needs:

```tsx
const state = useSyncState(sync);
useLeaveWarning(state !== null && state.pendingWrites > 0 && state.lastTab);
```

## Vite

Both examples use the same config
([`notes/vite.config.ts`](../examples/notes/vite.config.ts)):

```ts
export default defineConfig({
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: true },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
```

- **Worker entries.** The host names its two worker files with
  `new URL("./sqlite-worker.ts", import.meta.url)` inside `new Worker(…)`
  and `new SharedWorker(…)` ([`notes/src/app.ts`](../examples/notes/src/app.ts)).
  Vite sees that pattern and emits each worker as its own file. Both are
  module workers (`type: "module"`), and `worker.format: "es"` builds them
  as ES modules, so the dynamic imports inside them (device code, SQLite)
  stay separate chunks.
- **WASM asset.** `@sqlite.org/sqlite-wasm` finds `sqlite3.wasm` through
  `new URL("sqlite3.wasm", import.meta.url)`. Vite emits it as an asset of
  the build. Excluding the package from dependency pre-bundling keeps that
  URL pointing at the real file during development.
- **Where WASM loads.** Only the SQLite worker imports
  `@sqlite.org/sqlite-wasm`, through `createSqliteLoader`, so a page never
  downloads it. The browser entry imports SQLite types only.
- The built `dist/` holds the page, a `sqlite-worker-*.js`, a
  `shared-worker-*.js` and a `sqlite3-*.wasm`.

## Cloudflare Workers

The examples serve the built page as static assets and let the Worker
answer the API and socket routes
([`notes/wrangler.jsonc`](../examples/notes/wrangler.jsonc)):

```jsonc
{
  "main": "worker.ts",
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application", "run_worker_first": ["/api/*", "/live/*"] },
  "durable_objects": { "bindings": [{ "name": "NOTES", "class_name": "NotesObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["NotesObject"] }],
}
```

- **SQLite storage.** Rowtide's server side reads and writes through
  `ctx.storage.sql` and `transactionSync`, so each object class must be a
  SQLite-backed Durable Object (`new_sqlite_classes`).
- **Tables and triggers.** In the constructor, inside
  `blockConcurrencyWhile`, run the host's migrations, then
  `createSyncTables(ctx.storage.sql)`, then
  `reconcileTriggers(ctx.storage, rules)`. `createSyncTables` never changes
  a table that exists. A host with its own migrations for these tables may
  create them from `SYNC_TABLES_SQL` instead.
- **WebSocket hibernation.** Accept sockets with `ctx.acceptWebSocket`, and
  store at least `socketId` and the verified `caller` with
  `serializeAttachment` (the examples add the socket's `path`). `SocketSync`
  adds `sync: { v, role }` and leaves other fields alone, so a woken object
  needs nothing else. Pass a parsed `sync` or `rows` message to
  `SocketSync.receive` and call `forget(socketId)` on close and error. The
  examples answer pings with `setWebSocketAutoResponse`, without waking the
  object.
- **Writes.** Every transaction that writes a ruled table raises the
  version first (`raiseVersion`, or `writesRuledTable` then `raiseVersion`
  per statement), so the triggers log its rows under a new version. After
  the commit, call `afterCommit` before answering the writer.
- **Pruning.** `pruneChanges(storage, now, windowMs)` deletes log entries
  older than the catch-up window (`CATCH_UP_WINDOW_MS`, seven days) and
  records how far the log still reaches. Schedule it with your own jobs. The
  examples set an alarm after a write when none is set, and reschedule from
  the alarm with `nextPruneDelay`:

```ts
async alarm() {
  const window = this.#definition.sync.catchUpWindowMs;
  const { more } = pruneChanges(this.ctx.storage, Date.now(), window);
  const delay = nextPruneDelay(this.ctx.storage.sql, Date.now(), window, more);
  if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
}
```

- **Routes.** The server names a snapshot at the socket's path plus
  `/snapshot`. A returning replica asks for a catch-up at
  `/live/<kind>/<name>/catch-up` while its socket opens; without that route
  the socket catches up alone. `objectPath` builds `/live/<kind>/<name>`.

## Browser storage

The SQLite worker opens a `CopyStore` per mode
([`shared/browser/holder.ts`](../examples/shared/browser/holder.ts)):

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
  replicas, and otherwise removes the pool's folder. It resolves `holder`,
  `folder` or `later`; the next hub with a holder finishes a `later`. A tab
  that starts for another person also records the previous one for a wipe.
- **Web Locks.** One tab holds the replicas at a time, under the
  `holderLock`, and runs the SQLite worker. Other tabs wait on the lock; the
  browser hands it to the next when that tab goes. Tabs and the hub hold
  locks under `tabLockPrefix` and `hubLockPrefix`, so each learns when the
  other closes. Without Web Locks or workers the tab state is
  `unsupported`.
- **No SharedWorker.** The tab that takes the holder lock runs the hub
  itself (`createHub` with `locks: null`) and owns the sockets. Other tabs
  read `elsewhere` and should read from the server. Sign-out reaches that
  hub over `fallbackChannel`.
