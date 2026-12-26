# Limitations and stability

Rowtide is beta software. This page lists what it doesn't do, what it
needs from the browser and the server, how its API may change before 1.0,
and how to report a problem.

## Status

The API, the [sync protocol and the replica format](./protocol.md) may still change. Pin the
version you use, and expect to change code when you move to a new minor
version.

## Design choices, not gaps

- **Cloudflare only.** The server half runs in a Durable Object with
  SQLite storage and nowhere else. There is no adapter for another
  backend.
- **The last write in server order wins.** A write is undone and run again
  over the server's changes ([writes](./writes.md)). There are no merge
  semantics and no conflict-free data types.
- **One application runs it in production, and one person maintains it.**
  Its API is what that application needed. [The kit](./kit.md) is newer than that:
  it came in 0.3.0-beta.0.
- **The repository has no history before its first release.** The guides
  say why things are as they are.

## Waiting writes

A saved replica keeps its waiting writes in its file, so they outlive the
browser and are sent on the next visit that opens the object, for up to
seven days unless the host says otherwise. Nothing is sent while no tab is
open. See [writes](./writes.md#writes-that-outlive-the-browser). They are
not kept:

- in a memory replica (no private file system, or memory mode), where
  closing the last tab loses them, and with the socket down new instant
  writes answer `lost` past 200 waiting writes or two minutes;
- past the host's count for a saved replica (1,000), where new instant
  writes answer `lost` while the socket is down;
- in a memory replica whose object every tab closed: after about two
  minutes without the server its waiting writes are dropped, and their tab
  hears so ([limits](./writes.md#limits));
- in a memory replica when the page is asked to reload for a newer schema;
- when they don't fit a new schema and `migrateWrite` says so: they are
  refused with `too_old_schema`;
- when the replica is deleted: sign-out, another person signing in, access
  lost, [`unusedMs`](#local-retention) without use, the browser evicting its
  files, or a file that is damaged or that the disk failed to read three times
  in a row;
- when a page of 0.2.0-beta.6 or earlier opens a replica of 0.3, after a
  rollback or in a tab left open: it rebuilds it without them;
- when the object was wiped while they waited: they are refused with
  `conflict`, since the rows they were made over are gone.

A write made in the moment a tab closes goes out as long as another tab of the
same person is open. It can be lost without a word:

- when it was the last tab, and it closed before the replica had saved the
  write;
- when the hub had just answered that the replica can't take the write, and the
  tab closed before it sent it another way.

Five gaps in what a person is told:

- A refusal counts as told once it was sent to the tab that made the write. If
  that tab closes or crashes in the moment before it reads it, no other tab
  hears of it. If the shared worker ends in that moment, the tab sends the write
  again, also one that was taken back in another tab.
- When the files are busy and a replica is in memory for a while, or the tab that
  holds it has another schema version, the refusal of a write saved before that is
  told at once, and only the hub remembers it. If the browser or its shared worker
  ends before the saved replica opens again, the write is sent again, and it may run.
- When access ended, the replica goes, and what became of its waiting writes is
  in memory only: closing the browser before anyone has seen it loses it.
- A refusal leaves no receipt. A write that was sent on a socket, then again on
  the next one and refused there, may still run when the first copy arrives late
  and is allowed by then. The person was told that it didn't run.
- A write that goes out while no tab can save that in the replica (one tab is
  handing over to another, the tab that holds it has another schema version, it
  doesn't answer, or its disk fails) isn't saved as sent. If the browser or its shared worker
  ends before a tab has, and the write then can't be sent again, it is called
  `refused` or `expired` though it may have run. Not when the person's access
  ended: then the server is asked, though not where the Worker's own `allow`
  turned them away, which can't know. Nor does the list of waiting writes know
  that it was sent, and it can be taken back there.

A write runs once on the server only while the host keeps its receipts long
enough and refuses older writes
([receipts](./writes.md#write-ids-receipts-and-retries)).

A write sent days later runs over whatever was written since. The host's
methods must be right then, or refuse
([days later](./writes.md#days-later)).

Receipts are kept per `identity`. When a person's `identity` changes while
their `userId` stays, a write whose answer was lost may run twice
([give each person one](./auth-and-visibility.md#the-trust-model)).

## Large objects

- A replica holds all its person may see of an object, unless the object has
  [scopes](./scopes.md). An object with 100,000 rows held whole opens slowly
  the first time.
- With scopes, a method over a table sent in parts is local only when it
  says what it `needs`. Rowtide doesn't check that it reads nothing else.
- 100 scopes per device and object, of 100 bytes each.
- A commit to a table that a mask reads has devices fetch the masked rows
  again, all of them unless the rule says which with `on()`
  ([masks](./auth-and-visibility.md#masks-that-read-another-table)).
- A write outside a device's parts still sends the row's ID to the devices of
  every role that may see it.

## Your schema on a device

[Triggers, CHECKs and generated columns](./schema-and-migrations.md#triggers-checks-and-generated-columns)
says how each works there.

- Your triggers run with instant writes only, not over the server's rows.
- A generated column made of a column the role isn't sent has another value than
  on the server.
- A CHECK over a column the role isn't sent can keep an instant write from
  running on the device. It runs on the server then.
- Virtual tables, such as FTS5's, aren't kept.

## Local retention

- A replica unused for longer than `unusedMs` is deleted the next time a
  saved store opens. You choose the period; the kit's is 30 days. It counts as
  used when it is opened and when rows arrive, so one that was open offline all
  that time goes too. Writes that still wait in it go with it, and no one hears
  how they ended.
- `DeviceSync.signOut()` deletes the person's replicas. A sign-out that
  can't finish at once is finished by the next hub with a holder. Another
  person signing in on the device deletes them too.
- While a tab of a build before 0.3.0-beta.0 has the replicas, a sign-out in
  a newer build's tab doesn't reach it: it shows them until it is closed or
  its token source returns null. The same goes for a sign-out from a page
  where sync doesn't run.
- Browsers may evict the private file system's data, and WebKit refuses it
  in a private window. Rowtide then builds the replica again from a snapshot,
  or keeps it in memory and reports `saved: false` with a `fallback` reason.
  Don't treat a replica as the only copy of anything.

## The kit

- It is for Drizzle tables, addresses under `/live` and one socket protocol. An
  application that needs another uses [the low-level entries](./kit.md#when-to-use-it).
- Methods, conditions and migrations are in the browser's code. Only `guard` isn't.
- A confirmed write whose answer is lost, or takes longer than 30 seconds, is sent
  once more. When that answer is lost too, or it is turned down before the object looked
  for the first, it ends with `unavailable` though it may have run.
- A write that the person made right before signing out may end that way too: the page
  can't tell whether it went out.
- A call takes 1 MB (`maxCallBytes`), a catch-up 64 KB.
- Methods, `guard` and `write` can't be async.
- In a tab that no hub serves, a query is asked again after the page's own writes and
  when the tab is looked at again, not after a change by someone else.
- A migration that drops a table with cascading references to it is refused while
  they have rows.
- The check for a forgotten `rulesRevision` doesn't see every change.

[The kit's own page](./kit.md#limits) says more of each.

## TanStack DB

- It is a release candidate, and its API may still change. [The adapter](./tanstack-db.md)
  is tested with 1.0.0-rc.1.10.
- A collection keeps every row the replica holds of its table in memory, and is for
  reading only.
- It sorts text differently from SQLite
  ([how](./tanstack-db.md#where-it-differs-from-sqlite)).

## Authorization is yours

Rowtide filters what leaves the server by the role your server derives. It
does not authenticate callers or authorize writes. Your server verifies every
token and checks every write, including instant writes that already ran in a
replica. See [auth and visibility](./auth-and-visibility.md#who-does-what).

Limits on sockets per person and on requests per address are yours too. Rowtide
limits what one socket may ask for, and a part it doesn't hold is sent each time it
asks ([what you must do](./auth-and-visibility.md#who-does-what)).

## Transactions stop at one object

Each object is one Durable Object, and each write is one of its
transactions. No transaction spans two objects. On the server the engine never
opens a write's transaction: the host does, and records the write's receipt
inside it. The kit's object is such a host.

## Platform requirements

In the browser:

- A dedicated `Worker` and Web Locks (`navigator.locks`). Without either, the
  tab's sync state is `unsupported` and the host reads from the server.
- The origin private file system with SQLite WASM's SAH pool
  (`installOpfsSAHPoolVfs`, sync access handles in a dedicated worker) for
  saved replicas. Without it, replicas live in memory for the worker's life.
- `WebSocket`, `fetch`, `crypto.subtle` and `crypto.randomUUID`.
- `SharedWorker` is optional. Without it, the tab that holds the replicas
  runs the hub itself; other tabs read `elsewhere` and use the server until
  they take the lock.
- `localStorage` and `BroadcastChannel` are used for the sign-out record and
  for sign-out without a shared worker. Without storage, a wipe happens at
  once or not at all.
- React 19 is an optional peer, for `@rowtide/sync/react` and
  `@rowtide/sync/drizzle/react` only.

On the server:

- Cloudflare Workers with Durable Objects on SQLite storage
  (`ctx.storage.sql`, `transactionSync`) and the WebSocket hibernation API
  (socket attachments).

The package's unit tests run in Node with Vitest, and its server tests in
the Workers runtime. Its browser checks run in Chromium, WebKit and Firefox:
the workers in a harness, a deploy and a rollback with tabs of both builds
open, and the examples against local Durable Objects. What differs by
browser:

- **WebKit on macOS** (Safari) restarts a shared worker when the tab that
  started it closes; WebKit on Linux doesn't.
  The new hub starts empty: the open tabs introduce themselves to it and
  send the writes they made again, and it opens a new socket per object.
- **WebKit in a private window** refuses the private file system. Replicas
  live in memory and report `saved: false` with a `fallback` reason.
  Chromium and Firefox save replicas in a private window, until the private
  session ends.
- **Firefox** has all Rowtide uses: module shared workers, sync access
  handles in a dedicated worker, and Web Locks.

## API stability before 1.0

- Any 0.x minor release may break the API.
- The public API is the names listed in [Public names](./api.md), which also
  says which of them 1.0 will keep and which are parts of the engine that may
  still change after it. Deep imports into the package are not supported, and
  the package's `exports` don't allow them.

## Upgrades and deploys

Several versions meet during a deploy: old pages, a new server, and a
shared worker from either build.

- **Sync protocol.** Devices send `SYNC_PROTOCOL` with `sync`. A server
  speaks every one from `MIN_SYNC_PROTOCOL` on and answers an older device
  with `reload`. A device that meets an older server asks in the protocol
  before its own ([the table](./protocol.md#which-protocol)).
- **Schema version.** `syncSchemaVersion` changes when the migrations
  change, when a rule changes the roles, or the tables, keys, columns or
  masks a role is sent, or when `SYNC_REPLICA_FORMAT` changes. A row condition alone doesn't
  change it. A replica of another version is replaced by a snapshot. When
  the server's version has more migrations than the device's, the tabs of
  that device code are asked to reload; otherwise the replica stops in `schema-mismatch` and tries again
  ten minutes later.
- **Tabs and hub.** Bump `transportVersion` when a build changes the
  messages between tabs and the hub. A tab whose version differs from the
  hub's reads `other-build` and uses the server until it reloads.
- **Two schema versions on one hub.** A deploy that only adds a migration may
  leave the worker's file as it was. The hub then serves tabs of both builds,
  and each object's replica is of the version the server names. See
  [recovery](./recovery.md#two-schema-versions-on-one-hub).
  A page of 0.3.0-beta.1 that holds the replicas opens one of another version
  with its own code and doesn't say so. The hub goes by the version that page
  opened objects of the same kind with. When it had opened none, the older code
  runs the newer tabs' queries until the page closes or is asked to reload, and
  sends a waiting write as it was. Where the hub itself is still of
  0.3.0-beta.1, a tab with other code opens the replica without its queries and
  instant writes: the waiting writes go out as they were made.
- **One build has the replicas.** The holder lock is shared by all builds,
  so only one hub at a time has replicas. The build whose page was opened
  last gets them, usually within a second: the other build's tabs let go
  once none of their instant writes waits. From then on those tabs read
  `waiting`, and their queries and instant writes answer `not-ready`, until
  the tabs of the other build have closed or a page of their own build is
  opened. In a tab of a build before 0.3.0-beta.0 a watched query says
  nothing then and keeps its last answer. See
  [recovery](./recovery.md#two-builds-open-at-once).
- **When the other build doesn't let go.** The newer tab reads `waiting` and
  uses the server until the older tabs close when one of them runs
  0.2.0-alpha.1 or earlier, which don't know the request, is frozen by the
  browser while it holds, or is offline with writes waiting. The same goes
  for a newer tab whose SQLite worker can't start: it asks once, and the
  older tabs take the replicas back.
- **Older peers.** A device accepts a write's answer without a version, and
  deltas without `changed` or a `sync`'s number, which older servers send.
- **0.2.0-beta.0 and earlier could miss rows** when the tab holding the
  replicas closed while commits arrived, and could keep a row replaced with
  `INSERT OR REPLACE` or rows of an object that was wiped and used again
  ([#14](https://github.com/Mathe-S/rowtide/issues/14)). Both sides have the
  fixes from 0.2.0-beta.2 on. A replica that already misses a row gets it
  when the row is next written; set a rules `revision` when you upgrade to
  have every device compare its rows once
  ([how](./schema-and-migrations.md#changing-a-rule)).
- **0.2.0-beta.2 and earlier could miss or keep rows** when a connection
  closed near the end of a catch-up of over 500 rows, in tables whose rule
  has a `dependsOn` or a condition for the role. The server has the fix from
  0.2.0-beta.3 on. A new `revision` mends the replicas here too.

Keep these stable across upgrades, or replicas and sign-out records are
orphaned:

- The replica location: `poolName`, `root` and `suffix` (`ReplicaLocation`).
- The person identifier (`DeviceSyncOptions.person`). Replica file names
  are derived from it.
- The holder lock (`TabApp.holderLock`). Every build must use the same one,
  so two builds never open the replicas at once.
- The sign-out record's `localStorage` keys and `poolDirectory`
  (`SignOutConfig`).

With the kit all of these but the person come from `app`: never change it.

The other names (the tab and hub lock prefixes, the fallback channel) must
be unique to your application on its origin.

## Not included

- **Authentication.** Bring your own sign-in and tokens.
- **A schema library or ORM of its own.** The engine reads your tables through a
  `SchemaReader` and builds SQL with your `SqlBuilder`. The kit does that for
  Drizzle, which you install yourself. For another library you write both.
- **Conflict-free data types.** Writes are replayed in the server's commit
  order. When two people change the same row, the write the server committed
  last wins.
- **Transactions across objects.**
- **Servers other than Cloudflare.** The server side runs only in Durable
  Objects.

## Reporting bugs with synthetic data

Open an issue with a minimal reproduction based on the
[examples](../examples/README.md): the schema, rules and methods, the steps,
what you expected and what happened. Include `onStep` timings,
`onProblem` messages and the output of `inspect()` where they help.

Use made-up data only. Never include real user data, tokens, cookies or
production URLs; use `example.com` addresses and short invented names.

Report security problems privately, through the repository's private
vulnerability reporting, not in an issue. See [SECURITY.md](../SECURITY.md).
