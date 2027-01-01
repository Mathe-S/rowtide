# Recovery and troubleshooting

Rowtide recovers from most failures without the host's help: dropped
sockets, expired tokens, a pruned change log, a closed holder tab, refused
storage. This page lists what it does in each case, what it tells the host,
and where to look when a replica doesn't behave.

## What the package tells you

- **A replica's status** (`ReplicaStatus`: `phase` and `version`), from
  `ReplicaHandle.subscribe` or `useReplicaStatus`. The phases:
  - `waiting`: no tab of this build holds the replicas: one is starting, or a
    tab of [another build](#two-builds-open-at-once) holds them.
  - `connecting`: the holder is opening the replica, or the socket is opening.
  - `catching-up`: `sync` was sent; a snapshot or catch-up is under way.
  - `current`: caught up; deltas arrive as the server commits.
  - `retrying`: the socket dropped, or the server asked to try later.
  - `stalled`: the replica may be behind without knowing it; reads and
    writes go to the server.
  - `too-large`: stopped, because the server couldn't send the replica a
    row ([below](#a-message-too-large-to-send)).
  - `forbidden`, `schema-mismatch`, `reload`, `signed-out`: stopped.
- **The tab's state** (`DeviceSyncState`), from `DeviceSync.subscribe` or
  `useSyncState`: `status` (`starting`, `ready`, `waiting`, `elsewhere`,
  `unsupported`, `ended`, `other-build`, `stopped`), `holding`, `saved`,
  `fallback`, `ended`, `pendingWrites`, `lost` and `lastTab`.
- **Steps.** `DeviceSyncOptions.onStep(object, step, at)` hears each step on
  the way to current, once per connection: `token`, `replica-opened`,
  `catch-up-asked`, `catch-up-answer`, `snapshot`, `socket-open`,
  `sync-asked`, `sync-sent`, `answer`. `at` is in milliseconds since the
  epoch, so the gaps are timings.
- **Problems.** `onProblem(object, message)` hears failures worth reporting.
  The engine's messages name tables and columns, never rows or people.
- **Inspection.** `ReplicaHandle.inspect()` returns the replica's label,
  version, saved version, rows per table, the writes its undo log holds, and
  the link's state (`link`): sockets opened, whether one is open, holder
  generation, waiting write IDs, `lost`, and `counters` since the hub
  started: syncs, messages that didn't follow on, snapshots, resets,
  failures, checks and mismatches.
- **The server's counters.** `SocketSync.counters` counts since the object
  woke: syncs, snapshots, lists and deltas with their size in characters,
  rows read for devices, messages that couldn't be sent, and checks. Add
  them to your own metrics.

## What Rowtide recovers from

### A dropped socket

The phase becomes `retrying` and the link reconnects with `Backoff`: half a
second, doubling to 30 seconds, with 20% jitter either way. When the host's
`TabApp.onWake` fires (in the kit, a tab becoming visible or the
network coming back), the link retries at once and probes an open socket. A
socket that stops answering its keepalive counts as dropped; the keepalive
is the host's (`LinkWire.keepalive`). On the new socket the link sends
`auth`, then `sync` from the replica's saved version, then every waiting
write under its first ID.

While the socket is down the replica keeps answering reads. Online, after
five seconds (`BEHIND_READS_MS`) in `connecting` or `retrying`, it reads as
`stalled`, and reads and new writes go to the server. Offline it keeps
answering: that is what it is for. `navigator.onLine` says only that there is a
network, so with `HubApp.reachable` the hub first asks whether the server
answers at all. While it doesn't, the replica goes on as if offline, and the hub
asks again: every five seconds, or every 30 once it reads as `stalled`. When the
server is back the link retries its socket at once, and reads as `stalled` only if
that fails too. The kit has
it; a host that leaves it out believes `navigator.onLine`.

Reads and instant writes run as the person the session's token names, also
offline. The hub reuses a token with more than 90 seconds left. After that,
if no tab can give it one, the replica answers `not-ready` until one can.

### An expired or refused token

- The host's `tokenExpired` close code, or a `token_expired` error on the
  socket, reconnects at once with a forced fresh token. A second
  `token_expired` error within 10 seconds doesn't reconnect: it is handled
  as [any other sync error](#a-server-refusal).
- A socket that fails to open (a refused upgrade looks like a network
  failure) is retried with backoff, and the next try forces a fresh token.
- A snapshot refused with `token_expired` or `unauthenticated` forces a fresh
  token and syncs again later.
- A null token means signed out: the session ends and the person's replicas
  are deleted. The `otherPerson` close code does the same.

### A change log pruned past the replica's version

The server keeps the change log for its catch-up window
(`CATCH_UP_WINDOW_MS`, seven days, pruned by `pruneChanges` on the host's
schedule). When the log no longer reaches the replica's version, or the
catch-up would replay more than 5,000 different rows (`MAX_CATCH_UP_ROWS`), the
server sends a `visible` list for every table the role holds instead of
deltas. The replica asks for the rows it lacks or holds older (`rows`) and
drops the IDs not listed. No snapshot is needed.

A full snapshot comes when the replica has none yet, when its label (schema
version and role) differs from the caller's now, or when the object
[started over](#an-object-that-started-over).

### A snapshot that breaks off

A snapshot comes in pages. Until the replica has caught up with the last of
them, queries and instant writes answer `not-ready`. If the download breaks
off, or the object restarts in the middle, what came is dropped and the
snapshot is asked for again after a backoff. When the person's role changes
meanwhile, the next one is for the new role.

### An object that started over

`createSyncTables` gives an object a random name, its life. When the object's
storage is wiped and it starts again, it has another. A replica of the old
life takes a snapshot, whatever its version, and an instant write that was
made over the old rows is refused with `conflict` when the host checks
`writeOfAnotherLife` ([writes](./writes.md#write-ids-receipts-and-retries)).

An object restored from a backup keeps the life the backup had. Call
`restartVersions` after a restore, so that no device holds a version it will
use again.

### A message too large to send

A commit's rows go out in deltas of at most 500 rows or about 256 KB
(`MAX_DELTA_ROWS`, `MAX_DELTA_SIZE`, `SocketSyncHost.limits`). One row larger
than that travels alone. When the socket doesn't take a message, it doesn't
count as sent: `report` hears an `UnsentMessageError` with the table and the
size, never the row, and the device asks again from what it has. When the
same message fails twice in a row, the server answers `too_large` and the
replica stops in the phase `too-large` instead of asking for ever. It keeps
its rows and tries again after ten minutes, since the row may have shrunk.
Read from the server until then.

### A replica that differs from the server

Nothing above should leave a replica that says it is `current` with rows
that differ from the server's. To find out if one ever does, set
`SocketSyncHost.checks` to a share from 0 to 1. After that share of
catch-ups the server offers the device a check: once every row the device
asked for has come, it asks for the count and a checksum of each table its
role may hold, and compares them with its own rows, without its waiting
writes. Each check reads every row the person may see, so start low (0.01).

`DeviceSyncOptions.onChecked(object, { version, mismatches })` hears each
result. A mismatch names the table and how many rows each side holds, and
nothing about the rows; report it, and open an issue. The replica is then
fetched whole. If the next check finds a difference too, the hub leaves it:
the two sides read the table differently, which another fetch won't mend.

A rule that reads the clock, such as a `history` that leaves out rows older
than a year, gives false alarms: time alone changes what the rule matches,
and no write tells the device. It keeps the row until something writes it or a
snapshot comes, while the check leaves it out. Leave `checks` off for an object
with such a rule.

### A schema change

- **Device code changed.** A replica file built for another schema version
  is deleted and built again, then takes a snapshot. Your migrations build
  the new file; none runs over an old one. The writes saved in the old file
  are carried over.
- **Server and device disagree.** When the server's snapshot is labelled with
  another schema version than the device code's, the replica is emptied and
  the link stops in `schema-mismatch`. It tries again after ten minutes
  (`SCHEMA_RETRY_MS`), in case a deploy has caught up. When the server's
  version counts more migrations than the device's, the replica stops in
  `reload` instead and the hub asks the tabs with that device code to reload
  (`onReload`). Tabs of a newer build on the same hub
  [aren't asked](#two-schema-versions-on-one-hub).
- **Protocol.** A device below the server's `MIN_SYNC_PROTOCOL` gets
  `reload`. A device newer than the server gets `unavailable` and asks once
  more in the protocol before its own.

### A holder tab closing

One tab holds the replicas in its dedicated worker, under a Web Lock. When it
closes, the browser grants the lock to the next waiting tab. The hub marks
the links `waiting`, and the new holder opens the replicas from their files,
undoes leftover undo entries, runs the waiting writes again, and sends `sync`
on the sockets the hub kept. A graceful stop closes the stores before the
lock goes. If the files are still busy, `openStoreRetrying` retries the
saved store six times over about five seconds (`SAVED_STORE_RETRIES_MS`),
then falls back to memory for the worker's life.

### Two builds open at once

After a deploy that changed the shared worker's URL, tabs of the old and the
new build are open, each build with its own hub, and one tab holds the
replicas for its build alone. The build whose page was opened last gets them:
the newer one after a deploy, the older one after a rollback.

1. A tab that joins the holder lock's queue asks the other builds' tabs for
   the replicas, on a `BroadcastChannel` named after the lock. While its hub
   has no holder it asks again, with a growing delay, up to about half a
   minute.
2. The holding tab, if its page was opened earlier, lets go once its hub has
   no instant write waiting or running in any of its tabs. The other tabs of
   its build go to the end of the lock's queue then.
3. The asking build's tab takes the lock and opens the replicas from their
   files. A file of an earlier release is upgraded in place, with the writes
   that wait in it. A file of a later release is built again from a snapshot,
   with the writes that wait in it.

Tabs that let go read `waiting`, their queries and instant writes answer
`not-ready`, and the host uses the server. A watched query keeps its last
answer for a second, since most hand-overs are shorter, and then says
`not-ready` too. While their hub's socket is up the tabs still hear which
tables others change; once it drops with no write waiting, it isn't opened
again until the hub has a holder, so ask the server now and then
(the kit does). They don't ask for the replicas
back. They get the lock when the tabs that wait before them have closed, and
their hub takes up the writes the other one had saved. A write still waiting
in a hub that lost its holder is sent all the same, and its tab hears how it
ended from the server's answer. A hub that restarted sends nothing until it
has opened the replica, which may hold older writes.

A person who signs out in one build is signed out in the other too: its tabs
hear of it over the same channel, its hub ends the session, and the holder
deletes the files.

### Two schema versions on one hub

A shared worker belongs to its URL, not to a build. A deploy that only adds a
migration changes the pages' code and may leave the worker's file as it was,
so tabs of both builds are on one hub. An object then has one replica, of one
schema version, and **the server says which**: the version it last named.

- **Before the deploy reaches the object,** the older tabs keep their replica.
  The newer ones read `waiting` and use the server.
- **Once the server names the newer version** (a deploy closes every socket,
  so that is at the next connection), the tabs whose code has fewer migrations
  are asked to reload, and take no more part. If one of them holds the
  replicas, it lets them go to a tab with the newer code, which builds the
  file again. The newer tabs aren't asked to reload.
- **Instant writes of the older tabs that still wait** end as `kept` there. The
  newer code [brings them over](./schema-and-migrations.md#writes-that-wait-across-a-deploy),
  and they go out once, under their first IDs.
- **An older tab opened later** is asked to reload at once, while the others'
  replica goes on. Offline it reads `waiting` until the server can say so. A write
  that a newer tab left goes out first, as the newer code made it.
- **Writes that wait in the file while a tab with other code holds it** keep their
  order. That tab can read which writes wait there, though not open the replica. The
  hub sends them itself once its tabs have sent it all of them again (as they do when
  the shared worker restarted). If one is only in the file, the others wait behind it
  until a tab with their code holds the replicas, since a later write may need the row
  that an earlier one makes.
- **After a rollback** the older tabs get the replicas, and the newer ones read
  `waiting`. They have nothing to reload for.
- **As many migrations, other rules.** Neither version is the newer one, so no
  tab is asked to reload. The one the server names has the replica, and the
  tabs of the other read `waiting` until they are reloaded.

Two objects may name different versions for a while, as a deploy reaches them
one after the other, and the replicas of all objects are with one tab. That is
the tab whose code does the most for the replicas in use:

1. The one with the newest code that some object already names. The older tabs
   use the server for the objects that aren't there yet.
2. Where that is the same, as after a rollback or a deploy of rules alone, the
   one whose code opens the most of them.

A replica that has stopped, for a person without access or because it is too
large, isn't in use. One that was too large is in use again only once the
server has answered it with its rows, not when it has only named its version.
The replicas only ever go to a tab that does more by this rule than the one
that holds them, so they don't go to and fro.

### A holder tab that stops answering

A holder that doesn't answer a call within five seconds (`HOLDER_STALL_MS`),
such as a tab frozen in the background, marks the replica `stalled`. Reads
and new writes go to the server; a write the frozen holder runs late is
undone.

Where the hub runs in a shared worker, a worker the browser restarts asks
every tab to introduce itself again, and tabs resend the writes they made. A
crashed shared worker is noticed through the Web Lock it held: if no new hub
speaks up within a second, the tabs start one and resend the same way. What
the hub before may have saved and not told is read again then.

### Storage refused or evicted

`ReplicaStore.open` falls back to memory when there is no private file system,
when `getDirectory()` is refused (WebKit's private windows), or when the
SQLite build has no SAH pool. `store.saved` and `store.fallback` say so, as do
`DeviceSyncState.saved` and `fallback` in each tab. A replica file that is
missing or unreadable is built again and takes a snapshot; writes that
waited only in that file are gone.

When the browser gives no more files, as WebKit on macOS does past
[about 230 replicas](./limitations.md#local-retention), the store makes room for the next
one. It closes those that no tab uses any more, then deletes the one that was used
longest ago. One that a tab uses stays, and so does one with a write that waits or whose
end no one has seen. When none can go, the next one opens only if it holds such a write
itself. Otherwise the server answers in its place, and the link tries again after a backoff.

### A server refusal

- `forbidden` on `sync` or on the snapshot stops the link and deletes the
  replica, with the writes waiting in it. See
  [auth and visibility](./auth-and-visibility.md#role-changes-and-revoked-access).
- Any other sync error (`unavailable`, `internal`, ...) sets `retrying` and
  sends `sync` again after a backoff.
- A write refused with its ID is undone in the replica and settles with the
  error.
- A message that fails to apply in the replica marks it `stalled` until a
  delta applies. The link sends `sync` again after a backoff. Three failures
  in a row empty the replica for a snapshot.

### An object that can't use its storage

Past an account's [spending limit](https://developers.cloudflare.com/durable-objects/platform/spend-management/)
every statement in an object fails, while messages on open sockets still arrive. The
kit's object then answers none of them: it closes the socket with `CLOSE_TRY_LATER`
(4003). Its Worker does the same with a new socket for an object that it can't reach. The
phase is `retrying`, and the replica goes on as if offline, for as long as that takes,
since the server has no answer either. What waits stays on the device and goes out in
order once a socket stays open. A call over HTTP answers `unavailable`.

A write that waited for longer than `savedWrites.maxAgeMs` is too old by then. An object
that you write yourself [has to close the socket too](./writes.md#when-the-storage-refuses-everything).

### A write whose answer was lost

The write waits until a new socket sends it again under the same ID. The
server answers from its receipt, so it runs once, as long as the host keeps
receipts long enough. See
[writes](./writes.md#write-ids-receipts-and-retries).

### A browser closed with writes waiting

A saved replica holds them. The next visit that opens the object runs them
again in the replica, sends them under their first IDs, and reports any that
the server refused or that couldn't be sent any more as late outcomes. See
[writes](./writes.md#writes-that-outlive-the-browser).

## Troubleshooting

| Symptom | Likely cause | What to check |
| --- | --- | --- |
| The replica never becomes `current` | The socket can't open, `sync` gets an error, or the snapshot can't be fetched. | `onStep`: which step is last. `onProblem` messages. That `snapshotUrl` returns a URL for the server's path, and that the snapshot route answers. |
| Queries answer `local: false` | `not-ready`: no snapshot yet, rows still out, no holder, or no token for longer than `offlineMs`. `unruled`: the query read a table with no rule for the role. `history`: it read history rows. `no-method`: the device code has no such query. `unavailable`: stalled or failed. | The `reason`. The rules for each table the query reads. The replica's phase. |
| Writes answer `not-ready` | The tab isn't `ready`, the replica has no snapshot, a snapshot is downloading, the replica is `stalled`, or no tab can give the hub a token (offline for longer than `offlineMs`, or in a memory replica once the last one is about to expire). | `DeviceSyncState.status` and the replica's phase. What `getToken` does without a connection. Send a confirmed write meanwhile. |
| Writes answer `lost` | With the socket down: 1,000 writes already wait in a saved replica (`savedWrites.maxWaiting`), or, in a memory one, 200 writes or two minutes have passed. | Why the socket is down. `inspect()` shows the waiting IDs. |
| Writes answer `too-large` | The write's message is over `HubApp.maxWriteBytes`. | What the arguments hold. Send it over HTTP, or store the large part elsewhere ([limits](./writes.md#limits)). |
| A replica stops in `too-large` | A row is larger than the server's socket takes. | The table and size in the server's `report`. Keep large values out of ruled tables, or out of the columns a role is sent. |
| A second tab stays `waiting` or `elsewhere` | Another tab holds the replicas. `elsewhere`: no `SharedWorker`, so only the holding tab reads replicas. A long `waiting`: the holding tab's worker is starting or failed, or a tab of another build holds them and [didn't let go](./limitations.md#upgrades-and-deploys). | `useHeldTooLong(state.status, ms)`, then read from the server. |
| A write settled as `unknown` | It was sent, and the session, the access or a memory replica ended before the answer came. | `ReplicaHandle.outcome(id)`, or the rows. [How a write ends](./writes.md#how-a-write-ends). |
| Writes made before a deploy don't go out after it, and `onProblem` names `migrateWrite` | It threw, so the replica stays closed with the writes in it. | [Writes that wait across a deploy](./schema-and-migrations.md#writes-that-wait-across-a-deploy). A build that returns null, or the new form, lets them go on. |
| A write made offline is gone, though the browser stayed open | A memory replica's object was closed for over two minutes with the write waiting: its tab heard `refused` or `unknown` and the write was dropped. | `saved` in the tab's state. Keep the handle open until its writes settle ([limits](./writes.md#limits)). |
| A write shows up days after it was made | A saved replica sent it on a later visit, or a tab was offline that long. | `savedWrites.maxAgeMs`, and that the method is right when replayed late. |
| A write ran twice | The server pruned its receipt before the device sent it again. | That receipts are kept at least `savedWrites.maxAgeMs`, and that the server refuses with `writeTooOld`. |
| Every visit takes a snapshot | Replicas are in memory (`saved: false`), or the schema version, person ID, pool, root or suffix changes between visits, or replicas outlive `unusedMs`, or a person uses more of them than the browser has [files for](./limitations.md#local-retention). | `saved` and `fallback`. That `syncSchemaVersion` is stable for the same migrations and rules. `inspect()` before and after a reload. |
| A token loop | The host's token source returns the same expired token when forced, or the device clock is far off. | `getToken({ forceRefresh: true })` must return a newly issued token. Set `TokenClock.fresh` and `refreshAtLeastAfterMs`. |
| Worker file 404 after a deploy | Open pages of the old build start workers by their old file names. A SQLite worker that fails to start gives up the lock so another tab can try; a tab of another transport version reads `other-build`. | Keep the previous build's worker files available while old pages may be open. Bump `transportVersion` when tab and hub messages change. |
