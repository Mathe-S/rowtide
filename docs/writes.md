# Writes

A write either runs in the replica first and waits for the server
(an instant write), or goes straight to the server (a confirmed write). This
page explains when a write may be instant, how the replica rebases waiting
writes onto the server's changes, how retries stay idempotent, and how each
write ends.

For the API itself see the [README](../README.md#optimistic-writes). The
[notes example](../examples/notes/definition.ts) has instant writes that the
replica refuses, that the server refuses, and that are made offline.

## Confirmed and instant writes

- **Confirmed.** The host sends the write to the server, for example over
  HTTP with a client-chosen mutation ID, as the examples' `callServer` does
  ([react.tsx](../examples/shared/browser/react.tsx)). The replica changes
  only when the commit's delta arrives. `CopyReader.reached(version)` waits
  for the replica to show the version the server answered with. It gives up
  after ten seconds (`REACHED_TIMEOUT_MS`), or when the replica stops
  syncing.
- **Instant.** `DeviceCopyHandle.write` (or `useCopyWrite`) runs the method in
  the replica at once, then the hub sends it to the server as `mut` and keeps
  it until the server settles it. Screens show the result immediately.

## When a write may be instant

All of these must hold. Otherwise the answer is `local: false` and the host
sends a confirmed write.

- The method is listed in the runner's `instant` (and so in the
  `DeviceObjectSpec`). Otherwise the reason is `no-method`.
- Every table the method read or wrote has a rule for the replica's role.
  Otherwise `unruled`. A refusal that involved a `history` table is not
  trusted either, since the replica may lack the row the server would
  accept: that is `unruled` too.
- The tab's sync state is `ready`, a holder is attached, the replica has its
  first snapshot, no snapshot is downloading, and the replica is not
  `stalled` or stopped. Otherwise `not-ready`.
- The hub has the session's token, or a tab gives it one: the write runs as
  the person it names. Otherwise `not-ready`. This holds offline too: the
  hub reuses a token with more than 90 seconds left
  (`REUSE_TOKEN_WHILE_LEFT_MS`) and then asks `getToken` again, so a
  `getToken` that fails without a connection ends instant writes there.
- The link is not past [the drop limits](#limits). Otherwise `lost`.
- Its message is no larger than [a write may be](#limits). Otherwise
  `too-large`.
- The method ran without an unexpected throw. A throw that `refusal` doesn't
  map to a wire error is `unavailable`. So is a change to, or the removal
  of, a row that holds a BLOB: the undo log can't record the old value.
  Adding such a row works.

## Running a write in the replica

`CopyWrites.write` runs each write in its own transaction, inside a
savepoint. While it runs, triggers on every table with a primary key record
how to take it back in the replica's `_undo` table: one entry per change to
a row, with the row as it was. A write that is refused or can't run is
rolled back to the savepoint and leaves nothing behind. A write that ran
joins the list of waiting writes.

The undo log lives in the replica file and is written in the write's own
transaction. A worker that dies with writes waiting leaves a replica that
knows them. The next holder undoes those entries and runs the waiting
writes again before anything reads the replica.

## Rebase: `drain`

What waits for a replica (deltas, `visible` lists, the server's answers and
refusals) goes into one `drain` call, in one transaction:

1. Undo every waiting write, newest first.
2. Apply the server's messages in order.
3. Drop the writes a delta's `applied` lists, the writes the server refused,
   and the writes the server answered at a version the replica has reached.
4. Run the remaining writes again, in order, with their original ID and
   `now`.
5. Commit. Tabs hear about the change once, after the commit.

Nothing is undone or rerun when the messages only confirm what the replica
already shows: deltas that confirm the oldest waiting writes in order, whose
rows equal the replica's, cover every row those writes changed and touch
none that a later write changed. Those writes' undo entries are dropped and
the version moves ("confirmed in place").

A snapshot is applied on its own. It replaces the rows, so the undo log is
emptied, and the waiting writes run again over it in the same transaction.

A write that no longer runs after a rebase (a delta removed its row) stays
listed with no effect until the server answers it. Each undo step must change
exactly one row. If one doesn't, the replica can't be trusted: it is emptied
for a snapshot (`UndoConflictError`), and the waiting writes run again over
the snapshot.

## Write IDs, receipts and retries

Each instant write gets an ID from the tab (`crypto.randomUUID()`) and a
`now` from the device clock, corrected by the offset learned from the
server's `authOk` once one has arrived. Both stay the same on every run and
every send.

The hub sends a write again on each new socket until it is settled. On the
server the host makes a repeated ID harmless:

<!-- excerpt: examples/excerpts/worker/writes.ts#writes-receipt -->
```ts
import { raiseVersion, readReceipt, RECEIPT_KEEP_MS, recordReceipt, syncState, writeTooOld } from "@rowtide/sync/cloudflare";

const recorded = readReceipt(sql, caller.identity, id);
if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
// No receipt, but old enough that one may have been dropped: it may have run.
if (writeTooOld(deviceNow, Date.now(), RECEIPT_KEEP_MS)) throw new Refusal("conflict");
const { version, value } = ctx.storage.transactionSync(() => {
  const version = raiseVersion(sql, Date.now());
  const value = method.run(context, args);
  // Inside the write's transaction: a failure rolls back with the write.
  recordReceipt(sql, caller.identity, id, value, version, Date.now(), RECEIPT_KEEP_MS);
  return { version, value };
});
// After the commit, before the answer.
socketSync.afterCommit(tables.written, version, tables.changed);
return { ok: true, value, version };
```

This is a shortened form of the examples'
[`#mutate`](../examples/shared/sync-object.ts). A write runs once as long as
all of this holds:

- **The receipt is recorded in the write's own transaction**, so there is
  never one without the other.
- **Receipts are kept at least as long as a device may send a saved write.**
  `recordReceipt` drops up to 20 receipts older than `keepMs` each time it
  is called. `RECEIPT_KEEP_MS`, seven days, matches the client's default
  (`savedWrites.maxAgeMs`). If you set one, set the other.
- **A write with no receipt that was made longer ago than that is refused**
  (`writeTooOld`), not run: it may have run already and its receipt be gone.
  The client's own limit doesn't replace this check
  ([below](#writes-that-outlive-the-browser)). The examples refuse with
  `conflict`. The check goes by the device's time, so a clock that runs
  ahead makes a write look newer than it is. A write sent without a time, as
  the examples' confirmed writes are, passes it.

Receipts are per caller. Pass the verified identity, so another person's
write under the same ID is their own. Confirmed writes use the same receipts
when the host sends a mutation ID with them, as the examples do.

A device learns that a write was committed in one of two ways:

- A delta's `applied` lists the caller's mutation IDs committed in its
  version range, among receipts recorded in the last hour
  (`APPLIED_WINDOW_MS`).
- The server's answer, from the write or from its receipt. Its `version`
  confirms the write once the replica reaches it. A device that comes back
  after more than an hour hears this way.

## How a write ends

`write` never rejects. Its answer (`InstantWrite`) is one of:

| Answer | Meaning |
| --- | --- |
| `{ local: true, value, settled }` | Ran in the replica and was sent, or waits for the socket. |
| `{ local: true, error }` | Refused by the replica. Nothing was written or sent. |
| `{ local: false, reason }` | Not run here: `not-ready`, `no-method`, `unruled`, `unavailable`, `lost` or `too-large`. |

`settled` resolves once:

- `{ ok: true }`: a delta's `applied` listed the write, or the server
  answered it and the replica reached that version, or stopped first.
- `{ ok: false, error }`: the server refused it, with the server's error.
  The rebase has undone it in the replica.
- `{ ok: false, error }` with `forbidden` or `unavailable`: the write was
  still waiting when the object stopped syncing (no access any more, a
  schema mismatch, a row too large to send, `reload`, the session ended) or, in a memory replica,
  was [closed for being idle](#limits). An open replica forgets the write, so it
  is not sent again. The server may already have run it, if it was sent. The
  exception is a server of an older release than the page: a saved replica
  keeps the write, and sends it once
  [the deploy is there](./schema-and-migrations.md#deploying-while-old-pages-are-open).
- `{ ok: false, error }` with `unavailable` after `DeviceSync.stop()`: only
  this tab stopped waiting. The hub still holds the write and sends it, or
  the replica's file keeps it for the next visit.

So read `unavailable` as "not known", not as "not written".

`write` itself answers `local: false` with `unavailable` when the hub went,
or the holder stopped answering, before the outcome was known. The caller
sends the write another way, so it must not also go out from the replica:
the tab tells the next hub to drop it, and a write that a frozen holder runs
late is undone.

## Writes that outlive the browser

A saved replica keeps its waiting writes in its own SQLite file, in two
internal tables:

- `_pending`: one row per waiting write (ID, method, arguments, the time it
  was made, how the device's clock was corrected to get it, the caller), in
  order. The row is written in the transaction
  that runs the write and deleted in the one that settles it, so the rows a
  write changed, how to undo them and the write itself are saved together
  or not at all.
- `_pending_ended`: writes that ended without being applied.

When every tab closes, or the browser crashes, the writes stay in the file.
They are not sent while no tab is open. The next time a tab opens that
object:

1. The holder opens the replica, undoes what the undo log holds and runs
   the saved writes again in order, as the session's current caller, before
   anything reads it.
2. The hub takes them up with no tab waiting, counts them in
   `pendingWrites`, and sends each under its first ID and time.
3. The server answers a write it already ran from its receipt, so it runs
   once. Its answer's `version` confirms the write once the replica reaches
   it.

At step 1, a saved write older than `savedWrites.maxAgeMs` (seven days
unless the host says otherwise) is not sent: it is undone and recorded as
`expired`. The age is measured on the device's own clock, so a device whose
clock is days wrong still keeps its writes as long as the clock stays that
way. If the clock is set far ahead between two visits, a newer write can
look too old. That is the only time the client checks a write's age. A tab
that stays open and offline for longer still sends its writes when the
socket returns, and the server's `writeTooOld` refuses them.

<!-- excerpt: examples/excerpts/browser/writes.tsx#writes-limits -->
```ts
const app: HubApp<Caller> = {
  // …
  savedWrites: { maxAgeMs: 7 * 24 * 60 * 60_000, maxWaiting: 1_000 },
maxWriteBytes: 512 * 1024,
};
```

### Late outcomes

A write whose tab closes before the hub has taken it is sent by the hub, as
long as another tab is open. A write whose tab has closed has nobody waiting
for its `settled`. If the server refuses it, or it was too old or too large to
send, the replica keeps a record until the person has seen it:

<!-- excerpt: examples/excerpts/browser/writes.tsx#writes-late -->
```tsx
import { useLateOutcomes } from "@rowtide/sync/react";

export function LateWrites({ handle }: { handle: DeviceCopyHandle | null }) {
  const { outcomes, clear } = useLateOutcomes(handle);
  if (outcomes.length === 0) return null;
  return (
    <section>
      {outcomes.map(({ id, method, madeAt, outcome, error }) => (
        <p key={id}>
          {method} from {new Date(madeAt).toLocaleString()} {outcome === "refused" ? `was refused: ${error?.code}.` : `was ${outcome === "expired" ? "too old" : "too large"} to send.`}
        </p>
      ))}
      <button type="button" onClick={() => clear()}>
        OK
      </button>
    </section>
  );
}
```

Each outcome has the write's `id` and `method`, `madeAt`, `endedAt`,
`outcome` (`refused`, `expired` or `too-large`) and, for a refusal, the server's `error`.
`clear(ids)` forgets those, `clear()` all of them; they leave the list once
the replica has forgotten them, so a notice that went stays gone. Without React,
`handle.lateOutcomes`, `handle.onLateOutcomes(listener)` and
`handle.clearLateOutcomes(ids?)` are the same thing. A refused write whose
tab did hear `settled` is not listed. The replica keeps the newest 200
records (`MAX_ENDED_WRITES`).

A confirmed write leaves no record: the person sees its rows.

### What does not survive

- **Memory replicas** (`saved: false`). Nothing is saved in memory mode,
  where the browser refuses the private file system, or where the saved
  files stayed busy.
- **A private window.** WebKit refuses the private file system there.
  Chromium and Firefox save the replica, but only until the private session
  ends.
- **Sign-out**, or another person signing in, deletes the person's replicas
  and the writes in them. Warn first: `state.pendingWrites` counts the
  waiting writes of the objects the tab has open.
- **Losing access.** When the server answers `forbidden`, the replica is
  deleted with its waiting writes and its late outcomes.
- **A file the browser evicted, that is damaged, or that the disk failed to
  read three times in a row.** The replica is built again from a snapshot,
  without them. A full disk or a write that fails deletes nothing.
- **`unusedMs` without use** deletes the replica (30 days in the examples).
- **An older build.** A page running 0.1 treats a 0.2 replica as unreadable
  and rebuilds it, without its saved writes. This happens while pages of
  both versions are open after a deploy, and after rolling back. 0.2.0-beta.6
  and earlier do the same to a replica of 0.3.

A schema change does keep them: the replica is built again, its saved writes
and records are carried into the new file, and the writes run over the new
snapshot.

So does a page of this version that meets a replica of 0.3, after a rollback
or in a tab left open across a deploy. A late outcome that 0.3 calls `unknown`
reads `expired` or `too-large` here, which also mean that the server may have
run the write. If the object was wiped while a write waited, 0.3 refuses it. This
version sends it, as it does any write of its own, and it runs in the emptied object.

## Ordering across a reconnect

`LinkWrites` keeps one object's waiting writes in the order they were made.

- A new write goes out at once only when every older one has gone out on the
  current socket. Otherwise it waits.
- On a new socket the link sends `sync` from the open replica first. Once the
  server has answered, and isn't of an older release than the page, it sends
  every waiting write again under its first ID, in order, before any newer
  write.
- The server sends a commit's deltas before the writer's `mutResult`, as
  long as the host calls `afterCommit` before it answers. The replica then
  sees a write's rows before its answer.

## Limits

- **The size of a write.** Its message (method, arguments and ID, as JSON
  in UTF-8) may take 512 KB (`HubApp.maxWriteBytes`,
  `DEFAULT_MAX_WRITE_BYTES`). A larger one answers `too-large` before it
  runs, so it can't sit first in line and never get through. Send it as a
  confirmed write over HTTP, or keep the large part in a file store and
  write its address. A write saved under a higher limit is undone and ends
  as a late outcome when the replica is next opened; those behind it go
  out. If the earlier visit sent it and closed before the answer, the server
  may have run it, as with one that `expired`.
- **A saved replica.** Waiting writes are in the file
  ([above](#writes-that-outlive-the-browser)). There is no time limit while
  the socket is down. Once
  `savedWrites.maxWaiting` writes wait (1,000,
  `DEFAULT_SAVED_WAITING_WRITES`) and the socket is down, the next write
  makes the link `lost`.
- **A memory replica.** Waiting writes live in the hub (the shared worker,
  or the holding tab where there is no `SharedWorker`) and in the tab that
  made them. Closing the last tab loses them: `useLeaveWarning` with
  `state.pendingWrites` and `state.lastTab` warns first. With the
  socket down, the link is `lost` once 200 writes wait
  (`MAX_WAITING_WRITES`) and another is made, or two minutes
  (`MAX_WAITING_MS`) after the first write that couldn't go out or after the
  socket dropped with writes waiting.
- **`lost`** means new writes answer `lost`: they are neither run nor kept.
  Those already waiting stay, and `lost` clears once they have gone out on a
  new socket. The `InstantWrite` type says the tab sends a `lost` write as a
  confirmed write instead; the examples refuse it and say the connection has
  been down too long.
- **A restarted hub.** A tab keeps its own writes until they settle and
  sends them again to a hub that restarted. That hub doesn't know what kind
  of replica it has until a tab opens one. If that takes two minutes, the
  link is `lost`, until a saved replica opens.
- **Closing an object.** When the last tab closes an object, its socket
  closes after 10 seconds (`IDLE_CLOSE_MS`). With writes still waiting the
  link stays and keeps trying to send them:
  - From a saved replica, until they settle, however long that takes.
  - From a memory replica, until they settle, the link is `lost`, or two
    more minutes pass. Then it closes, and the writes settle as
    `unavailable` and are dropped. In an application that closes an object's
    handle when the person moves to another screen, keep the handle open
    until its writes have settled.

## Transaction boundaries

- One object is one Durable Object, and one write is one of its
  transactions. No transaction spans two objects. A change to two objects is
  two writes, each confirmed or refused on its own.
- On the server Rowtide never opens a write's transaction. The host opens
  it, raises the version (`raiseVersion`, or `writesRuledTable` then
  `raiseVersion`), runs the method, records the receipt inside it, and calls
  `afterCommit` after it commits and before it answers the writer.
- In the replica, `CopyRunner.write` runs in whatever transaction the caller
  opened and never commits or rolls back itself.

## Writing methods that replay safely

An instant write runs once in the replica, again at every rebase, and once
more on the server. Write methods so that the same arguments, ID and time
give the same rows:

- Take new row IDs from the arguments, chosen by the tab. The notes example's
  `add` takes the note's `id` from `args`, so the replica's row and the
  server's are the same row.
- Read time from the context's `now`, never from `Date.now()`. The examples
  pass the device's corrected `now` to the server for instant writes when it
  is within two minutes of the server's clock, and the server's own time
  otherwise.
- Don't use random values or anything outside the database.
- Check access inside the method with the caller. The server's check is the
  one that counts.
- Keep server-only checks behind a flag such as the examples'
  `ctx.onServer`: the replica accepts, and the server's refusal undoes the
  write.

### Days later

A saved write may reach the server up to `savedWrites.maxAgeMs` after the
person made it, over whatever everyone else has written since. Check each
instant method against that:

- It must be right over rows that changed meanwhile, or refuse. An edit of
  a row that is gone should refuse (`not_found`), not recreate it. A method
  that sets a whole row from stale arguments overwrites newer work: send
  only what the person changed.
- The server uses its own clock once the device's `now` is no longer
  believable (the examples allow two minutes), so a row's time may differ
  from what the replica showed. The rebase takes the server's.
- A lower `maxAgeMs`, with receipts and `writeTooOld` to match, is the blunt
  tool for methods that can't be made safe.
- After replay, the server's commit order decides. Two people editing one
  row end with whichever write the server committed last.
