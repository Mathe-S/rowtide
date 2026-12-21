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
  for the replica to show the version the server answered with.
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
- The link is not past the drop limits. Otherwise `lost`.
- The method ran without an unexpected throw. A throw that `refusal` doesn't
  map to a wire error is `unavailable`. So is a write to a BLOB column, which
  the undo log can't record.

## Running a write in the replica

`CopyWrites.write` runs each write in its own transaction, inside a
savepoint. While it runs, triggers on every table record how to take it back
in the replica's `_undo` table: one entry per changed row, with the row as
it was. A write that is refused or can't run is rolled back to the savepoint
and leaves nothing behind. A write that ran joins the list of waiting writes.

The undo log lives in the replica file and is written in the write's own
transaction. A worker that dies with writes waiting leaves a replica that
knows them. The next holder undoes those entries and runs the hub's waiting
writes again before anything reads the replica.

## Rebase: `drain`

Everything that waits for a replica (deltas, `visible` lists, the server's
answers and refusals) goes into one `drain` call, in one transaction:

1. Undo every waiting write, newest first.
2. Apply the server's messages in order.
3. Drop the writes a delta's `applied` lists, the writes the server refused,
   and the writes the server answered at a version the replica has reached.
4. Run the remaining writes again, in order, with their original ID and
   `now`.
5. Commit. Tabs hear about the change once, after the commit.

When the messages are only deltas that confirm the oldest waiting writes in
order, and the rows they carry already equal the replica's, nothing is
undone or rerun: those writes' undo entries are dropped and the version moves
("confirmed in place").

A write that no longer runs after a rebase (a delta removed its row) stays
listed with no effect until the server answers it. Each undo step must change
exactly one row. If one doesn't, the replica can't be trusted: it is emptied
for a snapshot (`UndoConflictError`), and the waiting writes run again over
the snapshot.

## Write IDs, receipts and retries

Each instant write gets an ID from the tab (`crypto.randomUUID()`) and a
`now` from the device clock, corrected by the offset learned from the
server's `authOk`. Both stay the same on every run and every send.

On the server the host makes a repeated ID harmless:

```ts
import { raiseVersion, readReceipt, recordReceipt } from "@rowtide/sync/cloudflare";

const recorded = readReceipt(sql, caller.identity, id);
if (recorded) return { ok: true, value: recorded.value };
const { version, value } = ctx.storage.transactionSync(() => {
  const version = raiseVersion(sql, Date.now());
  const value = method.run(context, args);
  // Inside the write's transaction: a failure rolls back with the write.
  recordReceipt(sql, caller.identity, id, value, version, Date.now(), RECEIPT_MS);
  return { version, value };
});
socketSync.afterCommit(written, version, changedTables);
```

This is a shortened form of the examples'
[`#mutate`](../examples/shared/sync-object.ts).

- Receipts are per caller. Pass the verified identity, so another person's
  write under the same ID is their own.
- `recordReceipt` drops a few receipts older than `keepMs` each time. The
  receipt answers retries for as long as you keep it. Keep it at least as
  long as a device may send a write it saved: `RECEIPT_KEEP_MS`, seven
  days, matches the client's default (`savedWrites.maxAgeMs`). If you set
  one, set the other.
- Before reading the receipt, refuse a write made longer ago than you keep
  receipts: `if (writeTooOld(deviceNow, Date.now(), RECEIPT_MS)) throw
  refusal`. Its receipt may be gone, so running it could run it a second
  time. The examples refuse it with `conflict`.
- A delta's `applied` lists the caller's mutation IDs committed in its
  version range, among receipts recorded in the last hour
  (`APPLIED_WINDOW_MS`). A device that comes back later sends its writes
  again, the receipts answer them, and the answer's `version` confirms each
  write once the replica reaches it.
- Confirmed writes use the same receipts when the host sends a mutation ID
  with them, as the examples do.

## How a write ends

`write` never rejects. Its answer (`InstantWrite`) is one of:

| Answer | Meaning |
| --- | --- |
| `{ local: true, value, settled }` | Ran in the replica and was sent, or waits for the socket. |
| `{ local: true, error }` | Refused by the replica. Nothing was written or sent. |
| `{ local: false, reason }` | Not run here: `not-ready`, `no-method`, `unruled`, `unavailable` or `lost`. |

`settled` resolves once:

- `{ ok: true }`: a delta's `applied` listed the write, or the server
  answered it and the replica reached that version.
- `{ ok: false, error }`: the server refused it (`error` with its ID). The
  rebase has undone it in the replica.
- `{ ok: false, error }` with `forbidden` or `unavailable`: the link stopped
  or closed with the write still waiting, or the tab stopped. The server may
  still have run a write it was sent. The replica forgets a write whose tab
  heard this, so it is never sent again.

`write` answers `unavailable` when the hub went before it could answer. The
replica may already have saved the write; the tab tells the next hub to
drop it, because the caller now sends it another way.

## Writes that outlive the browser

A saved replica keeps its waiting writes in its own SQLite file, in two
internal tables:

- `_pending`: one row per waiting write (ID, method, arguments, the time it
  was made, the caller), in order. The row is written in the transaction
  that runs the write and deleted in the one that settles it, so the rows a
  write changed, how to undo them and the write itself are saved together
  or not at all.
- `_pending_ended`: writes that ended without being applied.

When every tab closes, or the browser crashes, the writes stay in the file.
The next time a tab opens that object:

1. The holder opens the replica, undoes what the undo log holds and runs
   the saved writes again in order, as the session's current caller, before
   anything reads it.
2. The hub takes them up with no tab waiting, counts them in
   `pendingWrites`, and sends each under its first ID and time.
3. The server answers a write it already ran from its receipt, so it runs
   once. Its answer's `version` confirms the write once the replica reaches
   it.

A saved write older than `savedWrites.maxAgeMs` (seven days unless the host
says otherwise) is not sent: it is undone and recorded as `expired`.

```ts
const app: HubApp<Caller> = {
  // …
  savedWrites: { maxAgeMs: 7 * 24 * 60 * 60_000, maxWaiting: 1_000 },
};
```

### Late outcomes

A write taken up from the file has no tab waiting for its `settled`. If the
server refuses it, or it expired, the replica keeps a record until the
person has seen it:

```tsx
import { useLateOutcomes } from "@rowtide/sync/react";

const late = useLateOutcomes(handle); // a DeviceCopyHandle, or null
// late.outcomes: { id, method, madeAt, endedAt, outcome: "refused" | "expired", error? }[]
// late.clear(ids?) once the person has seen them
```

Without React, `handle.lateOutcomes`, `handle.onLateOutcomes(listener)` and
`handle.clearLateOutcomes(ids?)` are the same thing. A refused write whose
tab did hear `settled` is not listed. The replica keeps the newest 200
records (`MAX_ENDED_WRITES`).

A confirmed write leaves no record: the person sees its rows.

### What does not survive

- **Memory replicas.** Where the browser refuses the private file system,
  and in memory mode, nothing is saved (`saved: false`).
- **Sign-out** deletes the replica and the writes in it. Warn first:
  `state.pendingWrites` counts them.
- **30 days unused** (`unusedMs`) deletes the replica, as before.
- **A schema change** rebuilds the replica from a snapshot; its saved
  writes and records are carried into the new one and run over the snapshot.
- **An older build.** A page running 0.1 treats a 0.2 replica as unreadable
  and rebuilds it, without its saved writes. This happens while pages of
  both versions are open after a deploy, and after rolling back.

On `lost`, the write was neither run nor kept. The `InstantWrite` type says
the tab sends it as a confirmed write instead; the examples refuse it and
say the connection has been down too long.

## Ordering across a reconnect

`LinkWrites` keeps one object's waiting writes in the order they were made.

- A new write goes out at once only when every older one has gone out on the
  current socket. Otherwise it waits.
- On a new socket the link sends `sync` first, then every waiting write again
  under its first ID, in order, before any newer write.
- The server sends a commit's deltas before the writer's `mutResult`, so the
  replica sees a write's rows before its answer.

## Limits

- **A saved replica.** Waiting writes are in the file
  ([above](#writes-that-outlive-the-browser)). There is no time limit while
  the socket is down. Past `savedWrites.maxWaiting` waiting writes (1,000,
  `DEFAULT_SAVED_WAITING_WRITES`) the link is `lost` and new writes answer
  `lost`.
- **A memory replica.** Waiting writes live in the hub (the shared worker,
  or the holding tab where there is no `SharedWorker`) and in the tab that
  made them. Closing the last tab loses them: `useLeaveWarning` with
  `state.pendingWrites` and `state.lastTab` warns first. Past 200 waiting
  writes (`MAX_WAITING_WRITES`), or two minutes (`MAX_WAITING_MS`) after
  the first write that couldn't go out, the link is `lost`.
- **`lost`** clears once the waiting writes have gone out on a new socket.
- **A restarted hub.** A tab keeps its own writes until they settle and
  sends them again to a hub that restarted.
- **Idle links.** When the last tab closes an object, its socket closes after
  10 seconds (`IDLE_CLOSE_MS`). With writes still waiting it stays until they
  settle, pass the drop limits, or two more minutes pass. A saved replica
  keeps what is still waiting then, for the next time the object opens.

## Transaction boundaries

- One object is one Durable Object, and one write is one of its
  transactions. No transaction spans two objects. A change to two objects is
  two writes, each confirmed or refused on its own.
- On the server Rowtide never opens a transaction. The host opens it, raises
  the version (`raiseVersion`, or `writesRuledTable` then `raiseVersion`),
  runs the method, records the receipt inside it, and calls `afterCommit`
  after it commits and before it answers the writer.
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
  pass the device's corrected `now` to the server for instant writes when the
  clock is within two minutes of the server's.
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
- A lower `maxAgeMs` is the blunt tool for methods that can't be made safe.
- After replay, the server's commit order decides. Two people editing one
  row end with whichever write the server committed last.
