# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## 0.2.0-beta.1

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
