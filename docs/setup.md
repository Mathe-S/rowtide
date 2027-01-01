# Setup

How to wire Rowtide into React, Vite, Cloudflare Workers and the browser's
storage. The [Quickstart](./quickstart.md) builds an example up step by step,
and [the low-level entries](./low-level.md) are described on a page of their own.

**With [the kit](./kit.md)** you need the sections on [Vite](#vite) and, of
[Cloudflare Workers](#cloudflare-workers), the configuration. The kit does the
rest of this page for you. **Without it**, on the low-level entries, all of this
is yours to do, and the kit's source is there to look at.

## React

`@rowtide/sync/react` holds `replicaReader` and the hooks: `useSyncState`,
`useReplicaStatus`, `useReplicaQuery`, `useReplicaWrite`, `useLateOutcomes`,
`useHeldTooLong` and `useLeaveWarning`. The entry imports only types from
the browser entry, so importing it adds no sync code to a page.

With the kit, `createClient` gives the hooks and `SyncProvider` starts and stops
sync ([the page](./kit.md#the-page)). The rest of this section is for a page
without it.

Start the client in an effect, with a dynamic import of the browser entry, or
of a module of yours that imports it:

<!-- excerpt: examples/excerpts/browser/setup-tab.ts#setup-tab -->
```ts
import { startDeviceSync, type DeviceSync, type DeviceSyncOptions, type TabApp } from "@rowtide/sync/browser";

// `app` is your `TabApp`: the names of your locks, your two workers, your hub.
export const startSync = (options: DeviceSyncOptions): DeviceSync => startDeviceSync(options, app);
```

<!-- excerpt: examples/excerpts/browser/setup.tsx#setup-use-sync -->
```tsx
const [sync, setSync] = useState<DeviceSync | null>(null);
useEffect(() => {
  if (!person) return;
  let stopped = false;
  let started: DeviceSync | null = null;
  void import("./setup-tab").then(({ startSync }) => {
    if (stopped) return;
    started = startSync({ person, viewAs: false, getToken });
    setSync(started);
  });
  return () => {
    stopped = true;
    setSync(null);
    void started?.stop();
  };
}, [person]);
```

Make one `ReplicaReader` per replica, outside render:
`replicaReader(sync.open(spec))`, where `spec` is what
`await deviceCode(loaders).spec(kind, name)` gives (`null` for a kind with
no visibility rules). Close the handle when the component unmounts, as the kit's
`useReplica` does ([client.ts](../src/drizzle/react/client.ts)).

Server rendering: the hooks that read sync take `null` for "not started".
`useSyncState`, `useReplicaStatus` and `useReplicaQuery` answer `null` then, and
also while rendering on a server. `useLateOutcomes` answers an empty list,
and a `useReplicaWrite` write answers `not-ready`. Nothing in the hooks touches
a browser global outside an effect. A component that gets `null` renders its
loading state or reads from the server.

A query answer with `local: false` means "ask your server". Its `reason`
says why: `not-ready`, `unruled`, `no-method`, `history` or `unavailable`.
A write answer with `local: false` means "send a confirmed write", except
`lost`: past the [limits](./writes.md#limits) for waiting writes, where the
kit doesn't send the write and answers `unavailable`. A write that ran
in the replica says later how it ended, in `settled`
([what each end means](./writes.md#how-a-write-ends)). A `too-large`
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

The examples use the same config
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

- **Worker entries.** The application names its worker file with
  `new URL("./sync.ts", import.meta.url)`, inside `new SharedWorker(…)` and
  again inside `new Worker(…)` ([`notes/page.tsx`](../examples/notes/page.tsx)).
  Vite sees that pattern and emits the worker as a file of its own. With the
  kit both workers run the same file, and the `name` they are given says which
  each one is, so pass it on. Without the kit you may as well have two files. Both
  are module workers (`type: "module"`), and `worker.format: "es"` builds them
  as ES modules, so the SQLite worker's dynamic imports (the object's
  definition, SQLite) stay separate chunks.
- **WASM asset.** `@sqlite.org/sqlite-wasm` finds `sqlite3.wasm` through
  `new URL("sqlite3.wasm", import.meta.url)`. Vite emits it as an asset of
  the build. Excluding the package from dependency pre-bundling keeps that
  URL pointing at the real file during development.
- **Where WASM loads.** Only the SQLite worker imports
  `@sqlite.org/sqlite-wasm`, through `createSqliteLoader`, so a page never
  downloads it. The browser entry imports SQLite types only.
- The built `dist/` holds the page, and `dist/assets/` a `sync-*.js` and a
  `sqlite3-*.wasm`, among others.

## Open the page without a network

Rowtide keeps the rows and the waiting writes on the device. The page's own files come
from your server: without a network an open page goes on, but a new tab or a reload shows
the browser's error. A service worker mends that. An application made with `rowtide init`
has one. To any other with Vite, copy two files from `node_modules/@rowtide/sync/starter/`:

- `service-worker.js`, the service worker. The page comes from the server whenever it
  answers within four seconds, so a deploy is there at once. The built files come from the
  device.
- `offline-page.ts`, a Vite plugin that writes it to `/sw.js` with the list of this
  build's files: `plugins: [offlinePage()]`.

Then register it, in your `index.html` or your page's first file:

<!-- excerpt: none, a line of starter/index.html -->
```ts
if (import.meta.env.PROD) navigator.serviceWorker?.register("/sw.js");
```

- It is for a page that is the same for everyone, as a single-page application's is.
  A page that your server writes for one person must not be kept like this.
- It never touches `/live/…`, nor any other request that isn't a page or a built file.
- After a deploy it keeps the build before too: a page of it that is still open may load a
  part of itself only now.
- It takes a built file from the device without asking, so built files need a hash in their
  names, as Vite gives them.
- Cloudflare answers a file that isn't there with your page and status 200. The service
  worker looks at what it was sent, so a deploy caught halfway isn't kept.

`getToken` fails without a network, which is right: it throws, and the replica goes on
with the person it knew ([for how long](./writes.md#offline-past-the-token)).

## Cloudflare Workers

The examples serve the built page as static assets and let the Worker answer
the objects' routes, all under `/live`, and the demo sign-in's `/api/login`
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

### The tokens' secret

`signedTokens` needs a secret, and **who knows it can sign in as anyone**. A value under
`vars` in `wrangler.jsonc` is in your repository, and is deployed as it is. So name it as a
secret there, without its value, and Wrangler says when it is missing:

```jsonc
"secrets": { "required": ["TOKEN_SECRET"] }
```

On your machine it comes from `.dev.vars` beside `wrangler.jsonc`, which belongs in
`.gitignore`:

```sh
echo "TOKEN_SECRET=$(openssl rand -hex 32)" >> .dev.vars
```

Where you deploy, make another one, and don't show it to anyone, your coding agent
included:

```sh
openssl rand -hex 32 | npx wrangler secret put TOKEN_SECRET
```

A Worker without it refuses to make or check a token. With a new one, pages ask for
new tokens by themselves.

### Without the kit

The kit's [object](./kit.md#the-durable-object) and [Worker](./kit.md#the-worker)
do what follows. In an object of your own, do it yourself:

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
  `serializeAttachment` (the kit adds the socket's `path`). `SocketSync`
  adds `sync: { v, role, n, check }` and, after a message that couldn't be
  sent, `unsent`, and leaves other fields alone, so a woken object needs
  nothing else. Pass a parsed `sync`, `rows` or `check` message
  (`parseSyncClientMessage`) to
  `SocketSync.receive` and call `forget(socketId)` on close and error. The
  kit answers pings with `setWebSocketAutoResponse`, without waking the
  object.
- **Writes.** Every transaction that writes a ruled table raises the
  version once, first (`raiseVersion`), so the triggers log its rows under a
  new version. A host that sees each statement can raise it only when needed:
  before the first one for which `writesRuledTable` is true. Give it what
  `tablesReachingRules` finds after the migrations: also the tables whose
  foreign keys or triggers write a ruled one. After the commit, call
  `afterCommit` before answering the writer. When the storage refuses everything,
  [give no answer](./writes.md#when-the-storage-refuses-everything): it would end the write.
- **Pruning.** `pruneChanges(storage, now, windowMs)` deletes log entries
  older than the catch-up window (`CATCH_UP_WINDOW_MS`, seven days), at most
  5,000 a run, and records how far the log still reaches. Schedule it with
  your own jobs, and schedule the next run also when one fails: the platform
  retries an alarm that throws a few times, then never again. Set an alarm after
  a write when none is set, and set the next one from the alarm with
  `nextPruneDelay`:

<!-- excerpt: examples/excerpts/worker/setup.ts#setup-alarm -->
```ts
async alarm() {
  // A run that fails is tried again tomorrow: thrown, it would be retried a few times and then never.
  let delay: number | null = PRUNE_INTERVAL_MS;
  try {
    const { more } = pruneChanges(this.ctx.storage, Date.now(), CATCH_UP_WINDOW_MS);
    delay = nextPruneDelay(this.ctx.storage.sql, Date.now(), CATCH_UP_WINDOW_MS, more);
  } catch (error) {
    console.error("Pruning the change log failed", error instanceof Error ? error.message : "unknown error");
  }
  if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
}
```

- **Routes.** The server names a snapshot at the socket's path plus
  `/snapshot`. A device asks for it in pages, with an `Accept` header:
  when `acceptsPages(accept)` says so, answer with `snapshotStream`, else
  with `readSnapshot`. A returning replica asks for a catch-up with a `POST` to
  `/live/<kind>/<name>/catch-up` while its socket opens, or to the address
  `HubApp.catchUpUrl` gives; without that route, or without `fetch` in the
  hub, the socket catches up alone. `objectPath` builds
  `/live/<kind>/<name>`.

## Browser storage

The SQLite worker opens a `ReplicaStore` per mode. The kit's `serveSync` does so,
with names made from `app`. In a worker of yours, give `ReplicaHolder` an
`openStore`:

<!-- excerpt: examples/excerpts/browser/setup.tsx#setup-open-store -->
```ts
openStore: (mode) =>
  openStoreRetrying(mode, (options) => ReplicaStore.open(options, { location, loadSqlite, unusedMs }), SAVED_STORE_RETRIES_MS),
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
  `unusedMs`, and files that aren't readable replicas. The kit keeps 30
  days. WebKit on macOS has files for [about 230](./limitations.md#local-retention): for
  one more, the one used longest ago goes.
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
