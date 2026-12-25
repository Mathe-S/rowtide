# Architecture

How Rowtide is split into entries and pieces, and how a read, a write and a
sync session move through them. It also draws the line between what
Rowtide owns and what the host application owns.

## The entries

| Import | May depend on | Runs in |
| --- | --- | --- |
| `@rowtide/sync/core` | nothing outside core | anywhere (ES2022, no platform globals) |
| `@rowtide/sync/browser` | core, and SQLite WASM types only | browser tabs and workers |
| `@rowtide/sync/cloudflare` | core and `cloudflare:workers` | Workers and Durable Objects |
| `@rowtide/sync/react` | core, types of browser, optional React peer | browser tabs |
| `@rowtide/sync/drizzle` | core and `drizzle-orm` | Workers and browsers |
| `@rowtide/sync/drizzle/cloudflare` | core, cloudflare, drizzle and `cloudflare:workers` | Workers and Durable Objects |
| `@rowtide/sync/drizzle/browser` | core, browser, drizzle and SQLite WASM | browser workers, and tabs that start them |
| `@rowtide/sync/drizzle/react` | core, browser, react, the other drizzle entries for browsers, React | browser tabs |

The first four are the engine, and know no schema library. The four under `drizzle`
are [the kit](./kit.md): a host written on the engine, for Drizzle tables. It
reaches the engine only through its entries, as your code would. `drizzle-orm` is
an optional peer.

The package's check enforces the import rules on source and emitted
declarations, including type references and dynamic imports. It doesn't
check that the React entry's browser imports are types only. Core holds
the protocol, visibility compiler, schema version and `createReplicaRunner`,
so the server and the device read the same rules. The browser entry never
imports SQLite itself: the host's SQLite worker does, through
`createSqliteLoader`. With the kit that is `serveSync`.

## The pieces

```text
tab ──┐ port                          ┌─ one WebSocket per object ─ Durable Object
tab ──┼── hub (shared worker) ────────┤                              change log, visibility,
tab ──┘   session, tokens, links,     └─ catch-up HTTP               receipts, socket sync
  │       waiting writes
  └─ holding tab ─ SQLite worker: holder → replica store → replicas (OPFS)
                                  └─ snapshot HTTP
```

Browser ([`src/browser`](../src/browser/index.ts)):

- **Replica store** (`ReplicaStore`): opens, builds and deletes each person's
  replicas in the private file system or memory. A replica (`Replica`)
  holds the object's tables, a header, an undo log and the waiting writes,
  and applies each snapshot, delta and `visible` list in a transaction.
- **Holder** (`ReplicaHolder`): runs in the SQLite worker of the one tab that
  holds the Web Lock (`holdReplicas`). It runs queries and instant writes
  over replicas and fetches snapshots. It never opens a socket.
- **Hub** (`SyncHub`): one per origin and shared worker file, or in the
  holding tab. Builds whose worker file has the same URL share one, whatever
  else differs between them. It keeps the session (person, saved or memory),
  asks tabs for tokens, and keeps one object link per object, for every tab
  whose device code has the link's schema version.
- **Object link** (`ObjectLink`): one object's socket, its message inbox and
  its waiting writes (`LinkWrites`). It decides when to send `sync`, fetch
  a snapshot or retry, and follows and drops the [parts](./scopes.md) the
  tabs use.
- **Tab client** (`startDeviceSync`): the main-thread API. `open` returns a
  `ReplicaHandle` with `query`, `watch`, `write` and status.
- **Device code** (`deviceCode`, `createReplicaRunner`): the host's queries and
  instant mutations by object kind, loaded on first use.

Cloudflare ([`src/cloudflare`](../src/cloudflare/index.ts)):

- **Change log**: triggers on every ruled table write `_changes` rows under
  the version in `_sync_version`. `pruneChanges` trims it.
- **Visibility**: `visibleRows` and `visibleIds` read what one caller's role
  may hold of a table, through the rules `compileVisibility` built, and
  within the device's [scopes](./scopes.md) for a table sent in parts.
- **Receipts**: `_mutations` keeps each write's result by caller and ID, so
  a retry runs once.
- **Socket sync** (`SocketSync`): answers `sync` and `rows`, and after each
  commit sends every synced socket its deltas, filtered for its role.
- **Snapshots** (`readSnapshot`): a caller's whole replica and the version
  it was read at, served over HTTP beside the socket.

## Life of a read

1. A component calls `useReplicaQuery(reader, "list", {})`, which calls
   `reader.watch`.
2. The tab sends the query to the hub, which passes it to the link and on
   to the holder. Queries skip the holder's call queue: each runs in one
   synchronous turn, so it never sees a message half applied.
3. The holder runs the host's query handler over the replica, as the
   caller the hub derived from its token (`callerOf`), with the role the
   replica was built for. When the object sends tables in parts, it first
   checks that the replica holds what the query `needs`.
4. The runner judges the tables the handler read. If each has a rule for
   the role and keeps no history out (or the host's `complete` check finds
   the value whole without it), the answer is local, with the replica's
   version and the tables read. Otherwise it is `{ local: false, reason }`
   and the host asks its server.
5. When a later change touches a table the answer read, `watchReplica` runs
   the query again, unless the change is to
   [other rows](#which-changes-run-a-query-again), and when the replica
   can't answer any more, so that the host can ask its server. An older local
   answer than the one shown, of the same opening of the replica, is never
   shown, and one that says what the last one said isn't delivered again.

Nothing is local until the tab is `ready` and the replica has its first
snapshot.

### Which changes run a query again

A watched query runs again when a change can matter to its answer:

- **By table.** The runner says which tables the handler read. This is all it
  has to say.
- **By row.** The runner may also say which rows the handler looked for
  (`rows`, a `RowsRead`): for a table, the columns and the values each
  statement compared them to. Say it only for `column = value` and
  `column IN (values)` joined by `AND`; leave the table out for anything else,
  and any change to it runs the query again. A table's entry has one filter per
  statement, and a row that fits one of them counts. The kit takes it from
  the SQL that Drizzle writes ([tracking.ts](../src/drizzle/tracking.ts)).

The holder's side comes from the replica itself
([row-changes.ts](../src/browser/row-changes.ts)). SQLite tells of each row
before it is written, so every change knows the values its rows had before
and have now, undone writes and those run again included. A query runs again when
the old or the new values fit. A row that ends as it was, such as a confirmed
write's, is no change.

Each change has a number and each answer says after which one it was read. When
a number is missing, a change went untold and the query runs again. It also does
after a change to more than 200 rows of a table, after a snapshot, and when the
hub, the holder or the SQLite build is one that doesn't say which rows changed.

## Life of a write

**Optimistic.** The method is listed in `instant` and every table it touches
is sent to the replica's role.

1. The tab picks the write's ID. The holder runs the handler in a
   savepoint, records how to undo it, and answers the value at once. If the
   handler refuses, it answers the error, and nothing is written or sent.
2. The link sends `mut` with the ID, method, arguments and the device's
   corrected `now`, and keeps the write until it settles. On a new socket
   it sends it again under the same ID.
3. The server answers a known ID from its receipt. Otherwise, in one
   transaction, it raises the version, runs the handler and records the
   receipt. After the commit, each synced socket gets its deltas; a
   delta's `applied` lists the caller's writes it contains. Then the writer
   gets `mutResult`.
4. The holder drains what arrived in one transaction: it undoes the
   waiting writes, applies the server's rows, and runs the rest again with
   their original ID and time. When the rows sent already equal the
   replica's, it confirms the write in place instead. `settled` resolves with
   `confirmed`.
5. A refusal undoes the write and resolves with `refused` and the error
   ([the other ends](./writes.md#how-a-write-ends)). Past the
   waiting limit, new writes answer `local: false, reason: "lost"`.
6. A saved replica keeps each waiting write in its file until it settles.
   If the browser closes first, the next visit runs and sends them again
   ([writes](./writes.md#writes-that-outlive-the-browser)).

**Confirmed.** Any other write answers `local: false` and leaves the
replica unchanged. The host sends it to its own server with a mutation ID,
then waits for `reader.reached(version)` so the replica shows it. The wait
ends after 10 seconds, or when the replica stops syncing.

## A sync session

1. **Open.** The holder opens the replica and the link opens the socket,
   side by side. When the hub has `fetch`, a returning replica also asks
   for a catch-up over HTTP while the socket opens. It takes only deltas and
   `visible` lists from the answer.
2. **Sync.** The device sends `sync` with the protocol, its label
   (`<schema version>:<role>`), version and the object's life. A device whose
   protocol the server no longer speaks gets `reload`. One whose protocol the
   server doesn't speak yet asks again in the one before.
3. **Snapshot.** No replica, another label, a version ahead of the server's,
   or an object that [started over](./recovery.md#an-object-that-started-over):
   the server sends `snapshot` with a path. The holder fetches it with the
   token in `Authorization` and applies it page by page, and the link sends
   `sync` again. The rows may be read once the replica has caught up with the
   last page. Each `sync` has a number, `n`, which the server puts on what
   it sends for it. Asking again takes the replica back to its saved version,
   so the link drops what carries an earlier number. A server from before
   0.2.0-beta.2 sends none: there the link asks again on a new socket.
4. **Catch-up.** If the log reaches the device's version and holds at most
   5,000 different rows since, the server sends deltas of at most 500 rows
   or about 256 KB each. Only the last moves the device's version, so one
   that loses what follows asks for all of it again.
   Otherwise it sends `visible` (row IDs and versions) per table, and the
   device asks for the rows it lacks with `rows`; an empty delta after the
   lists says they were all. A `visible` also follows
   deltas for a table whose `dependsOn` was written.
5. **Parts.** For an object with [scopes](./scopes.md), the link asks for
   those the tabs use that the replica lacks (`follow`), and each comes with
   its rows. The replica keeps them across visits.
6. **Current.** Deltas of each later commit follow until the socket
   closes. A role change sends a new snapshot; no role sends `forbidden`,
   and the replica is deleted.

[The protocol](./protocol.md) has every message, and the tables on both sides.

A replica's phase is one of `waiting`, `connecting`, `catching-up`,
`current`, `retrying`, `stalled`, or a stop: `forbidden`,
`schema-mismatch`, `too-large`, `reload`, `signed-out`.

## Host and Rowtide

"Rowtide" here is the engine. With [the kit](./kit.md#who-brings-what), the kit is most
of the host: what stays yours is signing people in and checking their tokens,
`roleOf`, the checks inside each method, and the tables, rules and methods
themselves.

| The host owns | Rowtide owns |
| --- | --- |
| Authentication: verifying every token on the server | Treating a token as opaque; asking tabs for one and refreshing it |
| Authorization: `roleOf` from its own rows, checks inside each method | Filtering every row and column by the role the server derived |
| Transactions: opening them, raising the version, recording receipts | The change log, triggers, receipts table and version |
| The method registry, argument parsing and read tracking | Running methods over a replica and judging whether a result stands |
| The schema, migrations, visibility rules, scopes and each method's `needs` | Compiling rules and naming the schema version |
| Worker entry files, their names and the bundler | The holder, hub, links and tab client inside them |
| URLs, routes and the socket protocol (`LinkWire`) | The sync messages on that socket |
| Sign-in, sessions and tokens | Deleting replicas on sign-out and loss of access |

The server derives the role from its own rows. The one in a device's label
only chooses between a snapshot and a catch-up. What a tab reads from a token
only chooses local state; the server checks every write again.
