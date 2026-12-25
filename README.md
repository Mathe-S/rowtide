# Rowtide

> **Starting something new? Use 0.3.** This branch is about 0.2, which npm's `latest` gives
> you. 0.3 is in beta as `@rowtide/sync@next`, and is documented on the
> [`next` branch](https://github.com/Mathe-S/rowtide/tree/next#readme). You describe your
> tables, rules and methods in one file, and it brings the Durable Object, the Worker's
> routes, the browser's workers and the hooks. Its API is another one, so don't mix the
> guides of the two.

A sync engine for web applications on Cloudflare. Each device keeps a
SQLite replica of the rows its person may see, reads from it without a
request, writes to it at once and sends the write to a Durable Object,
which is the authority. The server sends every replica the changes its
role may hold.

**Beta.** The API, the wire protocol and the storage formats may change
in any 0.x minor version. Read [the limitations](docs/limitations.md) first.

## Before you install

- **Cloudflare only.** The server half needs Durable Objects with SQLite
  storage. There is no other backend and no adapter for one.
- **The last write in server order wins.** A write is run again over the
  server's order. There are no merge semantics, and no transaction spans
  two objects.
- **A write made offline may land days later.** A saved replica keeps
  waiting writes through a closed browser and sends them on the next
  visit. Your methods must be right when replayed late
  ([writes](docs/writes.md#days-later)).
- **One application in production, one maintainer.** The API is what that
  application needed.
- **No history.** The repository starts from the extraction. Why a thing
  is as it is lives in the [guides](#guides), not in the log.

```sh
pnpm add @rowtide/sync @sqlite.org/sqlite-wasm@3.54.1-build1
```

The SQLite version is the one Rowtide is built and tested against; a newer
one may not type-check.

- Reads come from SQLite in the browser (WASM, on the origin private file
  system). Where the browser has `SharedWorker`, every tab shares one
  replica and one socket per object; elsewhere only the tab that holds the
  replicas reads them, and the others ask your server.
- Writes are optimistic where the device holds what the method touches,
  and are undone and run again over the server's changes.
- Visibility is a rule per table: which rows and columns each role holds.
  Nothing is sent by default.
- The host application keeps authentication, authorization, its schema,
  its methods and its transactions. Rowtide never opens the transaction a
  write runs in on the server, and trusts nothing a device says about who
  it is.

## Guides

| Guide | What it covers |
|---|---|
| [Quickstart](docs/quickstart.md) | One synced table, from install to a React list |
| [Setup](docs/setup.md) | React, Vite, Workers and browser storage |
| [Architecture](docs/architecture.md) | The pieces, and the life of a read and a write |
| [Schema and migrations](docs/schema-and-migrations.md) | Schema versions and changing a schema |
| [Auth and visibility](docs/auth-and-visibility.md) | Tokens, roles, rules and what the host must check |
| [Writes](docs/writes.md) | Optimistic writes, replay, receipts and their limits |
| [Recovery](docs/recovery.md) | What mends itself, and troubleshooting |
| [Limitations](docs/limitations.md) | Limits, supported browsers, stability and upgrades |
| [Examples](examples/README.md) | Two applications that run from the tarball |

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) ·
[Releasing](RELEASING.md) · [Roadmap](ROADMAP.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)

## The four entries

- [Core](src/core/index.ts) defines sync v1, parses decoded sync requests
  and describes copy runners, storage and clocks. `createCopyRunner` turns
  an application's methods into a runner. `rowIdSql` quotes key columns and
  expects a trusted SQL prefix from the adapter.
- Core also compiles visibility rules (`compileVisibility`) and names the
  schema version of a set of migrations and rules (`syncSchemaVersion`).
- [Cloudflare](src/cloudflare/index.ts) keeps the change log in a Durable
  Object's SQLite, selects the rows a caller may hold and reads snapshots.
  It keeps mutation receipts and sends synced sockets their changes.
- [Browser](src/browser/index.ts) opens and maintains SQLite replicas,
  applies snapshots and incremental changes, runs optimistic writes, and
  defines the tab and worker messages. What a tab reads from a token only
  selects local state. Only the host server authenticates callers and
  authorizes access.

| Import | May depend on | Environment |
|---|---|---|
| `@rowtide/sync/core` | Local core only | ES2022, no platform globals |
| `@rowtide/sync/browser` | Core and SQLite WASM types | Browser |
| `@rowtide/sync/cloudflare` | Core and `cloudflare:workers` | Cloudflare Workers |
| `@rowtide/sync/react` | Core, browser and optional React peer | Browser |

These four entries are the whole public API. Inside this repository they
point to TypeScript, so a fresh install needs no build step; the published
package points them to `dist/`. Cross-layer imports use a relative public
entry such as `../core/index.js`, and private helpers stay inside their
layer. The package uses NodeNext resolution so the same import works after
emission.

## Opening a replica store

Create one loader per SQLite worker. The host owns the dynamic import so
the application can bundle WASM separately. The loader shares concurrent
requests and permits a retry after a failed initialization.

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-store -->
```ts
import { CopyStore, createSqliteLoader } from "@rowtide/sync/browser";

const loadSqlite = createSqliteLoader(() =>
  import("@sqlite.org/sqlite-wasm").then((module) => module.default()),
);
const store = await CopyStore.open({ mode: "saved" }, {
  loadSqlite,
  location: { poolName: "example-copies", root: "/copies/", suffix: ".sqlite3" },
  unusedMs: 30 * 24 * 60 * 60_000,
});
```

Give each application a dedicated pool. Keep the pool, root, file suffix
and person identifier stable across upgrades. Use a root with leading and
trailing slashes. Use memory mode for sessions that must never save data.
`store.saved` says whether replicas are kept on the device, and
`store.fallback` why a `saved` store holds them in memory instead.
Call `store.wipePerson(person)` on sign-out and await it before closing.
Call `store.close()` to release the worker's file handles.

## Optimistic writes

The application keeps its method registry, argument parsing and access
checks. `createCopyRunner` asks it for a method, runs it over the replica
and decides whether the result can stand for the server's. A write is
optimistic only when the method is listed in `instant` and every table it
touched is sent to the replica's role. A write its method refuses in the
replica ends there: nothing is changed or sent. Any other write answers
`local: false` and leaves the replica unchanged, and the host sends it to
the server as a confirmed write.

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-writes -->
```ts
import { CopyWrites, LinkWrites } from "@rowtide/sync/browser";
import { createCopyRunner } from "@rowtide/sync/core";

const runner = createCopyRunner<Caller>({ kind, schemaVersion, migrations, verdict, query, instant, mutation, refusal });
const writes = new CopyWrites<Caller>(copy);
const result = writes.write(runner, { id, method, args, now, caller });
const drained = writes.drain(runner, messagesFromTheServer);
```

`CopyWrites` runs each write in a savepoint and records how to undo it.
`drain` applies everything waiting in one transaction. It undoes the
waiting writes, applies the server's changes and runs the remaining writes
again with their original ID and time. When the changes are only what the
oldest waiting writes already did in the replica, it confirms those in
place. `LinkWrites` keeps the writes waiting for the server in order, sends
each again on a new socket under its first ID and reports how each ended.
The server must answer a repeated ID from its record. A saved replica keeps
its waiting writes in its file: they outlive the browser, are sent on the
next visit, and the ones that end unapplied then are reported as late
outcomes ([writes](docs/writes.md#writes-that-outlive-the-browser)). While
the socket is down and past the waiting limit (1,000 writes in a saved
replica; 200 writes or two minutes in a memory one), a new write isn't run
in the replica: it answers `{ local: false, reason: "lost" }` and the host
sends it as a confirmed write or tells the person.

## Visibility and the change log

Nothing is sent by default. `compileVisibility` needs an entry for every
table of the schema: a rule, or `notSent(reason)`. A rule names the rows
and columns each role may hold, an optional scope column for rows that
belong to one person, the tables its rows depend on and the rows kept out
as history. The server derives a caller's role from its own data with
`syncCallerOf`. A device never supplies it.

The package imports no schema library. Pass a `SchemaReader` that reads
table names, keys and columns, and a `SqlBuilder` that builds fragments
with bound values. Drizzle's `sql`, `sql.raw`, `sql.join` and `and` fit
the builder as they are.

<!-- excerpt: examples/excerpts/worker/readme.ts#readme-visibility -->
```ts
import { compileVisibility, syncCallerOf, syncSchemaVersion } from "@rowtide/sync/core";
import { pruneChanges, raiseVersion, readSnapshot, reconcileTriggers, visibleIds, visibleRows, writesRuledTable } from "@rowtide/sync/cloudflare";
```

Call `reconcileTriggers` on every start, after your migrations: it keeps
three triggers on each ruled table in line with the rules. Raise the
version once per transaction, before its first logged write:
`writesRuledTable` says whether a statement can write a ruled table, and
`raiseVersion` raises it. `visibleRows`, `visibleIds` and
`readSnapshot` read in one synchronous turn and report the version they
read at. `pruneChanges` removes entries older than the catch-up window and
records how far the log still reaches. Schedule it with the host's own
jobs. Refusals are thrown as `SyncRefusal` with a sync error code.

## Receipts and delivery

The host owns the write's transaction. Rowtide opens its own only to
change triggers and to prune the change log.

<!-- excerpt: examples/excerpts/worker/readme.ts#readme-receipts -->
```ts
import { readReceipt, recordReceipt, SocketSync, writeTooOld } from "@rowtide/sync/cloudflare";
```

- Before a mutation runs, `readReceipt(sql, caller, id)` answers a retry
  with the first result. `caller` is the verified identity, so another
  person's write under the same ID is their own.
- Keep receipts for as long as a device may send a saved write (7 days,
  `RECEIPT_KEEP_MS`, unless you set `savedWrites.maxAgeMs`), and refuse an
  older write with `writeTooOld`. Without its receipt it could run twice.
- Inside the write's transaction, call `recordReceipt` with the result and
  the version the write committed at. A failure rolls back with the write.
- After the commit and before the writer's reply, call
  `SocketSync.afterCommit(writes, version, changed)`. Each synced socket
  gets its deltas, filtered for its role. A delta's `applied` names the
  caller's own writes it contains, for an hour after they commit. A
  receipt answers retries for as long as the host keeps it.
- `SocketSync.receive` takes a device's `sync` and `rows`. `catchUp`
  answers a `sync` over one request and keeps nothing.

`SocketSyncHost` supplies the Durable Object state, the row source, the
schema version, the object's kind and name, the role lookup (`callerOf`),
token expiry, the wire form of the host's errors and a `report` function. A
socket's attachment must hold `socketId` and `caller`, and the socket must
be accepted with `socketId` as a tag. Rowtide adds `sync: { v, role }` and
leaves other fields alone, so hibernation needs nothing else. A failure in
delivery never fails the commit: the socket hears an error and syncs again.

## Session tokens and endpoints

Rowtide treats a token as an opaque string. The host says when it expires
and the server alone verifies it. Nothing a device reads from a token
grants access.

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-tokens -->
```ts
import { Backoff, objectPath, sameOriginUrl, socketUrl, TokenRefresh, TokenSource } from "@rowtide/sync/browser";
```

- `TokenSource` keeps one token for every connection and asks the host
  once however many want it. Its first ask is forced, so the host can set
  its clock from a newly issued token.
- `TokenRefresh` sends a connection a fresh token before the one it holds
  expires. While no one answers it asks again after a pause. A null token
  means signed out.
- `socketUrl` and `objectPath` build an object's socket address.
  `sameOriginUrl` returns a URL only for a trusted path on the page's own
  origin. Check every path the server names with it before sending a token.
- `Backoff` spaces retries from half a second to 30 seconds with jitter.

## Workers and tabs

One tab holds the replicas at a time, in a dedicated worker. The others
wait on a Web Lock and the browser hands it to the next when that tab goes.

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-workers -->
```ts
import { CopyHolder, deviceCode, HOLDER_IMMEDIATE_OPS, holdCopies, openStoreRetrying, RpcClient, serveRpc, watchCopy } from "@rowtide/sync/browser";
```

- `deviceCode({ list: () => import("./list-code").then((module) => module.runner) })`
  registers each object kind's `CopyRunner` behind a lazy import.
  Nothing of a kind loads until its sync starts.
- In your worker entry, make a `CopyHolder` with your store opener, `fetch`
  and the registry's loader, then `serveRpc(port, holder.handlers(), other, HOLDER_IMMEDIATE_OPS)`.
  The worker file and its name are yours, so your bundler emits them.
  The worker also answers `hello` and `close` and takes that port from a
  `{ t: "serve" }` message, as the examples'
  [holder.ts](examples/shared/browser/holder.ts) does.
- `holdCopies({ lock, locks, createWorker, attach, release, onHolding })`
  waits for the lock, starts the worker and hands your coordinator its
  port. Stopping releases the coordinator, closes the stores, then lets the
  lock go.
- `watchCopy` keeps one query current: it runs again when a change names a
  table its last answer read, and never gives an older answer than one it gave.

### The hub and the tab client

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-hub -->
```ts
import { noChannels, signOuts, startDeviceSync, SyncHub } from "@rowtide/sync/browser";
```

`SyncHub` runs in your shared worker, or in the holding tab where there is
no `SharedWorker`. It keeps one session (a person and whether replicas are
saved), one socket per object for every tab, and the writes waiting for
the server. Give it a `HubApp`:

- `transportVersion`, `hubLockPrefix`, `tabLockPrefix`: your names. Tabs
  and a hub with different versions don't talk.
- `wire`: how your socket opens, carries its token in subprotocols, stays
  alive, and which close codes mean a dead connection, an expired token or
  another person.
- `channels`: your own traffic on the same socket, or `() => noChannels`.
- `socketUrl`, `snapshotUrl`: where an object is. Return null from
  `snapshotUrl` for any path a token must not go to.
- `tokenClock`, `tokenFacts`, `callerOf`: what a token says. These choose
  local state only. Your server verifies every token and checks every write.
- `savedWrites`, optional: how old a saved write may be and still be sent
  (7 days), and how many may wait (1,000).

`startDeviceSync(options, app)` is the tab's side. Its `TabApp` names your
locks and fallback channel, creates your two workers and your hub, says
when the tab wakes (`onWake`), and takes `signOuts(config)`, which records
sign-outs in `localStorage` so one that could not finish is finished by the
next hub with a holder.

### React

<!-- excerpt: examples/excerpts/browser/readme.tsx#readme-react -->
```tsx
import { copyReader, useCopyQuery, useCopyStatus, useCopyWrite, useSyncState } from "@rowtide/sync/react";

const reader = copyReader(sync.open(spec)); // once per replica, outside render

function Items({ list }: { list: string }) {
  const answer = useCopyQuery<string[]>(reader, "items", { list });
  if (!answer) return <p>Loading</p>;
  if (!answer.local) return <ItemsFromServer list={list} />; // not ready, unruled, unavailable
  return "error" in answer ? <p>{answer.error.code}</p> : <List items={answer.value} />;
}
```

- `useSyncState`, `useCopyStatus` and `useCopyQuery` take `null` for "not
  started" and answer null then, and while rendering on a server.
  Start the client in an effect, with a dynamic import of
  `@rowtide/sync/browser`.
- `useCopyQuery` drops a local answer older than the one shown, of the same
  opening of the replica, and shows no answer to earlier arguments.
  `local: false` means ask your server, also after a local answer: the replica
  can't answer any more.
- `useCopyWrite` never rejects. Without a replica it answers `not-ready`:
  send a confirmed write. `pending` counts this component's unsettled writes.
- `useLateOutcomes(handle)` lists the writes that ended without being
  applied while no tab waited for them. It takes what `sync.open` returned,
  not the reader. Show them, then `clear` them.
- `useHeldTooLong(state, ms)` and `useLeaveWarning(on)` are for a tab that
  waits for a holder and for writes still waiting when the tab closes.
- This entry imports only types from the browser entry.

## Examples and the tarball

[Two example applications](examples/README.md) use the package and no other
application's code: a notes board, and a workspace with roles, a private column
and revocation. They install the package from a tarball in a directory
outside this repository.

```sh
pnpm pack:candidate
pnpm verify:examples
pnpm digest
```

- `pack:candidate` builds `dist/`, packs it, then installs the tarball in an
  empty project and imports the four entries
  ([check-tarball.mjs](scripts/check-tarball.mjs)). `npm pack` is refused: it
  leaves the entries on the sources. The tarball holds
  `dist/`, this README, the licence, the notice and the changelog; `publishConfig.exports` points the four entries
  at `dist/`. Inside the workspace the entries stay TypeScript sources.
- `verify:examples` packs, installs outside the repository, type-checks and
  builds both examples, searches the tarball and the built files for
  anything `ROWTIDE_FORBIDDEN` names, and runs both against local Durable
  Objects in Chromium, or in the browsers `--browser` names (`webkit`,
  `firefox`, `all`).
- `digest` prints one SHA-256 for the built files under `dist/`
  ([dist-digest.mjs](scripts/dist-digest.mjs)). A tarball's own digest
  changes with its version; this one changes only with the code, so a
  release can be matched to the build that was reviewed.
- `createSyncTables(sql)` from the Cloudflare entry creates the tables
  Rowtide keeps in a Durable Object. An application with its own
  migrations for them doesn't call it.

## Verification

Run these from the repository's root with the frozen lockfile installed.

```sh
pnpm check
pnpm test
pnpm test:workers
pnpm test:browser
pnpm test:two-builds
pnpm build
```

The check compiles three TypeScript projects into a fresh temporary
directory. It checks source and emitted declarations for dependency
violations, including type references, re-exports and dynamic imports. It
also fails when a code block in a guide differs from the file it came from;
`pnpm excerpts:types` type-checks those files.
The build also writes JavaScript and declarations to ignored `dist/`.

`pnpm test` runs the tests that need neither workerd nor a browser, and
`pnpm test:workers` the server's in workerd. `pnpm test:browser` runs the
workers in Chromium, WebKit and Firefox, and `pnpm test:two-builds` a deploy
and a rollback with tabs of both builds open; both need Playwright's
browsers installed. CI runs all of them, and the examples in each browser.
