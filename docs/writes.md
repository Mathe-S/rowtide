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
  receipt answers retries for as long as you keep it (the examples keep
  seven days).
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
  still have run a write it was sent.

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

- **Memory only.** Waiting writes live in the hub (the shared worker, or the
  holding tab where there is no `SharedWorker`) and in the tab that made
  them. Closing the last tab, or losing the hub, loses them. A tab keeps
  its own writes until they settle and sends them again to a hub that
  restarted. `useLeaveWarning` with `state.pendingWrites` and
  `state.lastTab` warns before the last tab closes.
- **Drop limits.** While the socket is down, past 200 waiting writes
  (`MAX_WAITING_WRITES`), or two minutes (`MAX_WAITING_MS`) after the first
  write that couldn't go out, the link is `lost`. New writes answer
  `lost`. The writes already waiting still go on reconnect, and `lost` clears
  once they have gone out.
- **Idle links.** When the last tab closes an object, its socket closes after
  10 seconds (`IDLE_CLOSE_MS`). With writes still waiting it stays until they
  settle, pass the drop limits, or two more minutes pass.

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
- After replay, the server's commit order decides. Two people editing one
  row end with whichever write the server committed last.
