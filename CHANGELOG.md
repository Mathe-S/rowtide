# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## Unreleased

One change for you to make, where you start the shared worker. The code of the
package is the same.

- **After a deploy that only added a migration, new pages were told to reload too,
  and got no replica** while tabs of the version before stayed open. Such a deploy
  may leave the shared worker's file as it was, and its URL with it. New pages then
  joined the hub of the old ones, which follows one schema version of each object:
  that of the first tab that opened it. **Put your schema versions in the worker's
  `name`,** as the examples now do: each version then has a hub of its own, and the
  page opened last gets the replicas ([how](docs/setup.md#the-shared-workers-name)).

## 0.2.0-beta.8

An object starts faster again. The sync protocol, the replica format, the API
and the devices' code are the same.

- **The change log's triggers are short again.** 0.2.0-beta.7 made them five times
  longer, so that they get a row's owner right when a trigger of yours writes the
  row it watches. An object reads every trigger as it starts: with 80 ruled tables
  that took 3 ms longer on a laptop. Now only a table has the longer ones whose
  writes can set off another write of it, through a trigger or a foreign key that
  acts. An object replaces its triggers as it starts, once.
- `triggerStatements` takes `{ nested: false }` for the short ones. Without it they
  are the longer ones, as before.

## 0.2.0-beta.7

Fixes that a review of 0.3 found and that 0.2 needs too, and what a page needs
to stand beside 0.3. The sync protocol, the replica format and the API are the
same; server and page may be deployed in any order.

**Three of them let a device show rows or values it shouldn't have** (the first
three under *On the server*). Read them if a rule of yours has a condition in
raw SQL, a `scope`, or a mask that reads another table. If one applies, give
your rules a new `revision` with this version: every device then compares its
rows once and lets go of what it shouldn't hold
([how](docs/schema-and-migrations.md#changing-a-rule)).

**Before you move to 0.3,** have this version live for as long as your people
keep tabs open: its pages keep the writes that wait in a replica of 0.3.

*On the server*

- **A condition written as raw SQL with an `OR` could show rows to people who
  may not see them.** It was joined to the rule's other conditions without
  brackets, so a `scoped` role was sent other people's rows, and rows of
  `history` left the server. Drizzle's own `or()` puts brackets around itself
  and wasn't affected.
- **A device kept a row given to someone else** when a trigger of yours wrote
  the row it watched and ran before Rowtide's, or when the scope column compares
  without case or trailing spaces (`NOCASE`, `RTRIM`). An object replaces its
  triggers as it starts.
- **A value that a mask should hide by now could stay on devices.** When a mask
  reads another table and that table was written, devices kept what they had.
  They now fetch those rows again ([what it
  costs](docs/auth-and-visibility.md#masks-that-read-another-table)).
- **A write that reached a ruled table only by a trigger was never sent.**
  `tablesReachingRules` now follows triggers, and foreign keys that spell their
  table in another case.
- **A device never became whole** when it lacked a row of a table whose name has
  other characters than letters, digits and `_`, or with an ID over 1,000
  characters.
- **Less reading.** A commit no longer reads every receipt of the last minute,
  and one ID that can't exist no longer has a table with a key of several
  columns read whole.

*Saved replicas*

- **A page of 0.2 deleted the replicas of 0.3, with the writes waiting in
  them,** after a rollback or in a tab left open across a deploy. The replica is
  now built again with its waiting writes and late outcomes. A late outcome that
  0.3 calls `unknown` reads `expired` or `too-large`.
- **A full or failing disk could delete a replica with its waiting writes.**
  SQLite's real error was hidden behind another, and three failures of any kind
  to open a file deleted it. Now only a damaged file, or one the disk failed to
  read three times in a row, is given up.
- **Your own triggers ran over the server's rows on a device,** and again as a
  write was undone, so a counter could count twice. A `CHECK` over a column the
  role isn't sent refused the whole snapshot. Both now apply only while an
  instant write runs
  ([how](docs/schema-and-migrations.md#triggers-checks-and-generated-columns)).
  So a table that only a trigger fills needs a rule to have the server's rows on
  a device.
- **A table with a generated column never synced** when its rule sent that
  column. The device now works the value out itself.
- **Rows could be missing** when a `UNIQUE` index is on an expression or a
  generated column made of a column the role isn't sent.
- **A role change got stuck** when the schema has a table without a primary key,
  or a virtual table.

*Tabs and builds*

- **A watched query no longer freezes in a tab left open across a deploy.** When
  the replica goes to another build or stops, `watch` and `useCopyQuery` say
  `local: false`, so the page can ask your server. While the replicas change
  hands, the last answer stands for a second first.
- **An instant write made offline after the replicas changed hands** shows at
  once in watched queries. They also run again after a hub or a holder died, for
  rows it saved and told no one of. A host that uses only `query()` and
  `onChange` still isn't told of those.
- **Tabs hear what changed while no tab holds the replica,** and of a closed
  tab's write that runs late.
- **A page loaded after a request to reload** syncs again while old tabs stay
  open.
- **After the disk failed a read,** watched queries ask again by themselves.
- **After a hub restart,** a tab no longer counts writes that are gone.
- **A listener that throws** no longer keeps the others from hearing. Its error
  is reported as an uncaught one.
- **An object that keeps refusing rows** is asked ever more rarely, not twice a
  second.

*Sign-out and tokens*

- **Signing out reaches the tabs of another build,** from this version on.
- **`signOut()` starts nothing any more once called,** also in a tab that was
  still starting. When `beforeWipe` rejects, the replicas are deleted all the
  same, and `signOut()` rejects with its error.
- **A sign-out while the replica files are busy** stays owed until they are
  deleted. It used to count as done.
- **What one session asked for no longer touches the next.** A snapshot refused
  to the person before deleted the next one's replica, and a token request of an
  earlier session could end the next.
- **Tabs of another person hear nothing of the session,** and can't dismiss its
  late outcomes.
- **Tokens good for a month or more** are no longer refreshed in a loop.
- A person needs one `identity`, whichever way they signed in
  ([why](docs/auth-and-visibility.md#the-trust-model)).

## 0.2.0-beta.6

The code of 0.2.0-beta.5, packed so that it loads. The entry points of
0.2.0-beta.5 name files that aren't in its package, so importing it fails:
don't install it. What changed since 0.2.0-beta.4 is in the next section.

## 0.2.0-beta.5

**Can't be loaded: use 0.2.0-beta.6.**


Fixes in the browser, for a write whose tab closes at once. The sync
protocol, the replica format and the API are the same; server and page may be
deployed in any order.

- **A write could be lost when its tab closed right after making it.** Mostly
  when that tab held the replicas for the others: the replica went before the
  write ran, and the hub left the write to the tab, which was gone. The hub now
  sends it itself, under its first ID and time. If the server refuses it, the
  other tabs hear so as a late outcome. With no other tab open there is no hub
  left to do so ([limits](docs/limitations.md#waiting-writes)).
- **A write or read posted just before another person signed in could run as
  that person.** It took a second tab, in the moment the session changed. The
  hub now turns it down.

## 0.2.0-beta.4

Two fixes in the browser, for writes that wait while you deploy another
schema. The sync protocol, the replica format and the API are the same; server
and page may be deployed in any order.

- **A disk that failed at the wrong moment could lose waiting writes.** A
  replica of another schema version was deleted before the new one was built,
  and its saved writes were in memory alone until then. A full disk, or a tab
  that closed in that moment, lost them without a word. With writes in it, the
  replica is now replaced in its own file and in one transaction: until that is
  done, the old one is there, and the next opening tries again.
- **A new page sent its waiting writes to a server the deploy hadn't reached.**
  They went out as soon as a socket opened. A server of the older release
  could refuse a method it didn't know, or run one that has since changed. They
  now wait for the server's answer to `sync`. One with fewer migrations than
  the page gets none, and a saved replica keeps them until the deploy is
  there ([how](docs/schema-and-migrations.md#deploying-while-old-pages-are-open)).
  The tab that made them still hears `unavailable`, which means "not known".

  An old page's writes still go to a new server at once, so its methods must
  go on accepting what the old page sends. After a reconnect, writes that
  waited go out one round trip later than before.

## 0.2.0-beta.3

One fix, in the server. The sync protocol, the replica format and the API
are the same; server and page may be deployed in any order.

- **A device could keep or miss rows for good while it said it was
  current.** It took a catch-up of over 500 rows, a table that needs a list of
  IDs after it (its rule has a `dependsOn`, or a condition for the role), and
  a connection or browser that closed between the changes and
  that list. The device had saved a version it hadn't fully received, and
  the list was never sent again. A catch-up now moves the version once, at
  its end, so a device that loses the end asks for all of it again.

  A replica that is already wrong stays so until the row is written again or
  its table is listed. To have every device compare its rows once, give your
  rules a new `revision`
  ([how](docs/schema-and-migrations.md#changing-a-rule)).

## 0.2.0-beta.2

Stated sizes for what is sent, and ways to see what a replica does
([#16](https://github.com/Mathe-S/rowtide/issues/16)). The sync protocol and
the replica format are the same; server and page may be deployed in any
order. Code that lists every value of `CopyPhase`, `WriteNotLocalReason`,
`LateOutcome.outcome`, `SyncErrorCode` or `SyncDiagnostic` has new ones to
handle.

- **A message the socket didn't take counted as sent**, so the device missed
  its rows and said it was current. The server now reports it, and the
  device asks again. When the same message fails twice, the replica stops in
  the new phase `too-large` and tries again ten minutes later
  ([how](docs/recovery.md#a-message-too-large-to-send)).
- **Deltas are split by size too**: at most 500 rows or about 256 KB, with a
  larger row alone in its own. `SocketSyncHost.limits` changes the limits.
- **An instant write over 512 KB answers `too-large`** before it runs. It
  used to run, and one over the socket's own limit never got through and
  held up every write behind it. One an earlier version saved ends as a
  late outcome. `HubApp.maxWriteBytes` changes the limit.
- **A few rows written very often no longer cost a full comparison.** A
  catch-up counts different rows, not log entries, against its 5,000.
- **Rows a whole role sees are read and written out once per commit**, not
  once per socket: tables whose rule for the role is `all`, with no mask,
  scope or `history`.
- **A changed row is found by its key.** The server used to read the whole
  table for it, once per commit and socket, which Cloudflare bills as rows
  read. This holds for `INTEGER` and `TEXT` keys and for composite ones.
- **The writes a delta confirms are read once per commit.** An hour of
  everyone's receipts used to be read for each socket.
- **New: checksums.** With `SocketSyncHost.checks`, a share of devices
  compare their replica with the server's rows and fetch it again when it
  differs; `DeviceSyncOptions.onChecked` hears the result
  ([how](docs/recovery.md#a-replica-that-differs-from-the-server)). Off
  unless you set it.
- **New: counters**, in `SocketSync.counters` on the server and in
  `inspect().link.counters` on the device.
- **A whole number of 2^63 or more was another number in a replica.**
  sqlite-wasm binds it as a 64-bit integer, which wraps around. It is bound
  as the double it is, as on the server.
- **A write could stay in a replica's list after its tab heard it was
  saved**, when the message that said so didn't follow on from the replica's
  version. It ran again over newer rows on every message until the browser
  sent it once more. It now ends when the replica reaches its version.
- **A write could be sent twice on one socket** when the one before it closed
  while the replica was busy. If the server refused the first and accepted
  the second, the write ran after its tab had heard of the refusal.
- **Restoring a backup made soon after another restore, twice**, could still
  reuse versions. `restartVersions` now jumps further the later it runs.
- **A stop tells a write's tab what is known**: one the server had answered
  settles as saved, not as `unavailable`. After the ten minutes, the writes
  of closed tabs are sent again.
- **A replica that failed to undo a refused or stalled write is tried
  again** until it works. Before, the write's rows could stay until the
  replica was next opened.

## 0.2.0-beta.1

Not published on its own: 0.2.0-beta.2 is the first version with these
changes.

Fixes to replicas that missed rows or kept rows they shouldn't
([#14](https://github.com/Mathe-S/rowtide/issues/14)). A host that calls
`createSyncTables` and `reconcileTriggers` on every start has one thing to
look at: triggers of its own that write the table they watch (the second
fix). The sync protocol and the replica format are the same. Deploy the
server and the page in any order: the first fix holds once the page is new,
with a server of either version.

- **A device could miss changes and say it was current.** It asked to catch
  up again on an open socket, which takes its replica back to its saved
  version, and then applied messages the server had sent before that. It
  took the tab holding the replicas to close while two commits arrived. The
  device now numbers each `sync` (`n`), the server puts the number on what
  it sends, and the device drops what answers an earlier one. With a server
  that doesn't number, it asks again on a new socket.
- **`INSERT OR REPLACE` left the replaced row on the device of whoever held
  it.** `reconcileTriggers` turns SQLite's `recursive_triggers` on, so the
  log sees the row go. This holds for triggers of your own too: one that
  writes the table it watches now runs itself, and needs a `WHEN` that ends
  it, or every such write fails
  ([example](docs/schema-and-migrations.md#on-the-server)).
- **An object wiped and used again left old rows on devices.** A new
  object's first version is the time in milliseconds instead of 0. Existing
  objects keep their versions. If you create `_sync_version` in your own
  migrations, start `v`, `at` and `pruned` as `SYNC_TABLES_SQL` does.
- **A row asked for could be forgotten.** After a catch-up past the change
  log, a commit that came before the asked rows could take one off the list;
  if the connection dropped then, the device kept its old row until it was
  next written.
- **A device could stay `catching-up` with nothing left to fetch**, until the
  next commit, when the change log no longer reached its version. It also
  listed every row again on each visit until then.
- **A replica that failed to apply a message could read as `current` without
  its rows**, when the next message fit the version it had reached before.
  What follows a failed message now waits for the catch-up.
- **A write that stalled could leave its row behind.** A replica that takes
  too long hands the write back to the tab and undoes it later; when that
  failed, the row stayed until the replica was next opened. It is undone
  again until it works.
- **Restoring the same backup twice could reuse versions**, so a device that
  synced in between missed what the second restore undid. `restartVersions`
  now goes on from the time in milliseconds.
- **A replica whose file failed to open stayed shut until its tab closed**,
  and one failed read of the disk deleted it, with the writes that waited in
  it. The file is closed and tried again; it is built anew at the third
  failure, or at once when SQLite says it isn't a database.
- **A refusal could go unheard** when it came while no tab held the replicas
  and the tab that made the write had closed. The replica records it, and the
  other tabs hear of it.
- **A refused write could run after all.** When the connection dropped before
  the replica had undone it, it was sent again with the others that waited,
  and could be accepted this time, after its tab had heard of the refusal.
- **A replica that kept failing was tried without a pause** when an answer
  to one of its writes waited. It now waits longer each time, as other
  retries do.
- **New: a `revision` for the rules.** Change it when you change a row
  condition, `scoped`, `scope`, `history` or a mask's expression, and every
  device drops the rows it may no longer hold and fetches the rest again
  ([how](docs/schema-and-migrations.md#changing-a-rule)). Setting one in
  this upgrade also mends replicas that missed rows before it.
- **A server that accepts sockets and closes them at once** is dialled ever
  more rarely instead of twice a second: the delay starts over only after a
  socket stayed open for five seconds. One that closes for an expired token
  gets one retry at once every ten seconds, then waits like any other.
- **A `rows` request that crosses a role change** is ignored instead of
  answered with `bad_message`.
- **The examples' alarm** reports a failed pruning run and schedules the
  next. Thrown, it was retried a few times and then never ran again.

## 0.2.0-beta.0

The first beta. The four things that stood between the alpha and this one
are done: waiting writes outlive the browser, the engine's tests are public
and run in three browsers, the guides' code compiles and their claims were
checked against the source, and a deploy no longer leaves the newer tab
without replicas. There is nothing to change in a host that runs
0.2.0-alpha.1; the sync protocol and the replica format are the same.

**What it supports.** SQLite replicas in the browser kept current from
Durable Objects, visibility rules per role, optimistic writes that outlive
the browser, and React 19 hooks. The API may still change in any 0.x minor
version.

**Browsers.** Every commit is tested in Chromium, WebKit and Firefox as
Playwright ships them: the workers, a deploy and a rollback with tabs of
two builds open, and both examples. Private windows in WebKit keep replicas
in memory only.

**Limits that remain.** Cloudflare only; the last write in server order
wins; no transaction spans two objects; one application in production; no
independent security review yet. All of them are in
[the limitations](docs/limitations.md).

Since 0.2.0-alpha.1:

- **A tab opened after a deploy had no replicas until every tab of the older
  build closed.** The build whose page was opened last now gets them, usually
  within a second: the other build's tabs let go once none of their instant
  writes waits, and use the server from then on
  ([how](docs/recovery.md#two-builds-open-at-once)). There is nothing to
  change in a host. Both builds must have this, so the first deploy that
  brings it still waits as before
  ([#4](https://github.com/Mathe-S/rowtide/issues/4)).
- A write the server answers while no tab holds the replicas now settles at
  once. Before, its `settled` waited for the next holder.
- Each time a replica opens, the hub takes up every write saved in it, not
  only the first time, since another build's hub may have used it meanwhile.
- **A dismissed notice could come back.** `clearLateOutcomes` took an outcome
  off the list before the replica had forgotten it, so closing or reloading
  the last tab at once showed it again. It now goes from the list once the
  replica has forgotten it.

## 0.2.0-alpha.1

Fixes for data left on the device and for saved writes that were lost, found
by checking the guides against the source. There is nothing to change in a
host: the tab and hub messages, the sync protocol and the replica format are
the same, and `HubApp.catchUpUrl` is optional.

- **Saved replicas stayed after a view.** When a session that began as the
  person's own turned into a view (`viewAs`), ending it deleted only the
  replicas in memory and forgot the sign-out. The saved ones now go too, and
  a sign-out already owed to a person is carried out during a view of them.
- **Offline writes in a saved replica were dropped** when every tab closed
  their object and two minutes passed. They now wait until they settle.
- **A shared worker restarted offline gave the connection up after two
  minutes** (`lost`) though its replica was saved.
- **A device clock days ahead expired new writes** the next time the replica
  opened. The write's age is now measured on the device's own clock. The
  correction is kept in a new column of `_pending`; the replica format is
  still 3, and 0.2.0-alpha.0 reads the file.
- `sameOriginUrl` checks its prefix after `..` is resolved as well.
- A write that changes or deletes a row holding a BLOB always goes to the
  server. Some BLOBs were taken for JSON and came back changed after an
  undo. A replica built before this keeps its old triggers until it is
  built again.
- A first visit no longer asks for a catch-up it can't use, and
  `HubApp.catchUpUrl` names the address, or none.
- The examples delete the person's replicas on sign-out, and ask first when
  writes are waiting.

In the repository:

- The tests that qualified the engine in its first application are here:
  the replica, the hub and its fault cases, the server in workerd, and the
  workers in Chromium, WebKit and Firefox, with a deploy and a rollback
  between two builds.
- The examples' catch-up route refuses a body that isn't JSON, or isn't a
  sync message, as `bad_message`, as the socket does. It answered 500.
- Every `ts` and `tsx` block in the README and the guides is now a region
  of a type-checked file (`examples/excerpts/`, or an example), and
  `pnpm check` fails when one differs. Each guide was read against the
  source; what changed is in the pull request. The quickstart was walked
  from an empty folder and now completes as written.

## 0.2.0-alpha.0

Waiting writes outlive the browser.

- A saved replica keeps its waiting instant writes in its own file
  (`_pending`), written in the transaction that runs each and deleted in
  the one that settles it. When every tab closes, the next visit runs them
  again and sends them under their first IDs.
- Writes that end without being applied while no tab waits (the server
  refused one, or one was too old to send) are kept as late outcomes:
  `useLateOutcomes`, or `lateOutcomes`, `onLateOutcomes` and
  `clearLateOutcomes` on a `DeviceCopyHandle`.
- `HubApp.savedWrites`: `maxAgeMs` (7 days) and `maxWaiting` (1,000). A
  saved replica no longer stops taking writes after two minutes offline.
- `@rowtide/sync/cloudflare`: `RECEIPT_KEEP_MS` and `writeTooOld`.
- A replica rebuilt for a new schema keeps its saved writes.

**Breaking, and what to do**

- **Replica format 3.** A format 2 replica is upgraded in place when it
  opens. A page still running 0.1 rebuilds a format 3 replica from a
  snapshot and drops the writes saved in it; expect that while pages of
  both versions are open after your deploy, and after a rollback.
- **Tab and hub messages changed.** Raise your `transportVersion`.
- **Keep receipts at least `savedWrites.maxAgeMs`**, and refuse a write
  with no receipt that is older than that (`writeTooOld`). Otherwise a
  write can run twice.
- **Check your instant methods for a replay days later**
  ([guide](docs/writes.md#days-later)).
- **Show late outcomes**, or people lose work without a word.
- **Your caller must survive `JSON.stringify`**: it is saved with each
  waiting write.
- `CopyWrites.replace` returns `{ tables, writes, ended }` and takes
  options; `DrainResult` has `ended`; `OpenedCopy` has `saved`, `writes`
  and `ended`; `LinkWrites.settle` and `drop` return which writes a tab
  heard of; `LinkHost.tell` returns whether the tab was there.

## 0.1.0-alpha.0

The first public version.

- `@rowtide/sync/core`: sync protocol v1, visibility rules, schema
  versions and the replica runner.
- `@rowtide/sync/cloudflare`: the change log, visible rows, snapshots,
  receipts and socket delivery for a Durable Object with SQLite storage.
- `@rowtide/sync/browser`: SQLite replicas on the origin private file
  system, optimistic writes with undo and replay, the holder worker, the
  hub, session tokens and the tab client.
- `@rowtide/sync/react`: hooks for reading a replica, writing and showing
  sync state.
- Two example applications, run from the packed tarball.

Known limits are in [docs/limitations.md](docs/limitations.md).
