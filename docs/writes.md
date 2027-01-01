# Writes

A write either runs in the replica first and waits for the server
(an instant write), or goes straight to the server (a confirmed write). This
page explains when a write may be instant, how the replica rebases waiting
writes onto the server's changes, how retries stay idempotent, and how each
write ends.

For the API itself see [the low-level entries](./low-level.md#optimistic-writes). The
[notes example](../examples/notes/notes.ts) has instant writes that the
replica refuses, that the server refuses, and that are made offline. With
[the kit](./kit.md#how-a-write-ends), `useWrite` chooses between the two ways and
its object keeps the receipts. What this page asks of your methods holds with it
too.

## Confirmed and instant writes

- **Confirmed.** The host sends the write to the server, for example over
  HTTP with a client-chosen mutation ID, as the kit does with `POST` to
  `/live/<kind>/<name>/call` ([client.ts](../src/drizzle/react/client.ts)). The replica changes
  only when the commit's delta arrives. `ReplicaReader.reached(version)` waits
  for the replica to show the version the server answered with. It gives up
  after ten seconds (`REACHED_TIMEOUT_MS`), or when the replica stops
  syncing.
- **Instant.** `ReplicaHandle.write` (or `useReplicaWrite`) runs the method in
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
- The hub knows who writes. It has the session's token, or a tab gives it
  one; a token with more than 90 seconds left is used again
  (`REUSE_TOKEN_WHILE_LEFT_MS`). When no token comes, a saved replica
  [goes on as the same person](#offline-past-the-token) for a while. Otherwise
  `not-ready`.
- The link is not past [the drop limits](#limits). Otherwise `lost`.
- Its message is no larger than [a write may be](#limits). Otherwise
  `too-large`.
- The method ran without an unexpected throw. A throw that `refusal` doesn't
  map to a wire error is `unavailable`. So is a change to, or the removal
  of, a row that holds a BLOB: the undo log can't record the old value.
  Adding such a row works.

## Running a write in the replica

`ReplicaWrites.write` runs each write in its own transaction, inside a
savepoint. While it runs, triggers on every table with a primary key record
how to take it back in the replica's `_undo` table: one entry per change to
a row, with the row as it was. A write that is refused or can't run is
rolled back to the savepoint and leaves nothing behind. A write that ran
joins the list of waiting writes.

The undo log lives in the replica file and is written in the write's own
transaction. A worker that dies with writes waiting leaves a replica that
knows them. The next holder undoes those entries and runs the waiting
writes again before anything reads the replica.

## Offline past the token

A token runs out within minutes or hours, and an app offline can't get
another. In a saved replica, queries and instant writes go on as the person
the last token named, for `HubApp.offlineMs` after that token was last seen
(seven days, `DEFAULT_OFFLINE_MS`; 0 stops with the token). The replica
remembers who that was, so this holds for a browser opened again without a
connection too. A replica in memory stops with the token.

`getToken` has to fail when it can't reach your server (throw or reject), and
answer null only for a person who is signed out: null ends the session.

Nothing is sent without a fresh token, and the server checks each write as it
arrives. So this decides what a person sees and may write down offline, not
what they may do:

- **The same person comes back.** A new token, a new socket, and the writes go.
- **Someone else signs in.** The session ends, and the replica is deleted
  with the writes in it. The tabs that made them hear `refused` with
  `unauthenticated`, or `unknown` for one that was sent. None is ever sent as
  the other person.
- **Their access ended meanwhile.** The server refuses `sync`, and says which
  of the writes had run on an earlier visit. The replica is deleted, and then the
  tabs hear that the others are `refused` with `forbidden`. They hear `unknown`
  when no tab could delete it within five seconds: a later visit may still send them.
- **They are gone for longer.** Queries and writes answer `not-ready` until
  there is a token. What waits stays, for as long as
  [`savedWrites.maxAgeMs`](#writes-that-outlive-the-browser).

A person whose access you withdraw can go on reading what their device holds
until it is online again, or for `offlineMs`. Lower it where that matters.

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
import { raiseVersion, readReceipt, RECEIPT_KEEP_MS, recordReceipt, syncState, writeOfAnotherLife, writeTooOld } from "@rowtide/sync/cloudflare";

const recorded = readReceipt(sql, caller.identity, id);
if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
// No receipt, but old enough that one may have been dropped: it may have run.
if (writeTooOld(deviceNow, Date.now(), RECEIPT_KEEP_MS)) throw new Refusal("conflict");
// Made over the rows of an object that was wiped since.
if (writeOfAnotherLife(sql, life)) throw new Refusal("conflict");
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

This is a shortened form of the `#mutate` in the kit's
[object](../src/drizzle/cloudflare/sync-object.ts). A write runs once as long as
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
  ([below](#writes-that-outlive-the-browser)). The kit refuses with
  `conflict`. The check goes by the device's time, so a clock that runs
  ahead makes a write look newer than it is. A write sent without a time, as
  the kit's confirmed writes are, passes it.
- **A write made in another life of the object is refused**
  (`writeOfAnotherLife`), not run: the object was wiped since, and its
  receipts with it ([more](./recovery.md#an-object-that-started-over)). The
  device sends the life as `life` in `mut`. A write without one passes.

- **An ID has 1 to 200 characters** (`MAX_MUTATION_ID_LENGTH`).
  `recordReceipt` refuses any other with `invalid_args`, and the write rolls
  back with it. The kit refuses it before the method runs.

Receipts are per caller. Pass the verified identity, so another person's
write under the same ID is their own. Confirmed writes use the same receipts
when the host sends a mutation ID with them, as the kit does. The kit sends such
a write once more, under the same ID, when the answer is lost.

The arguments need a check of their own: text cut in the middle of an emoji holds
half a character, of which the object and a replica each store something else. A
row with it in its key then never reaches a device. The kit replaces such halves
with `\ufffd` in every string of the described arguments, on both sides. Without the
kit, do the same in the code both sides run, with `toWellFormed()` on every
string before the method sees it. A method that cuts text itself, with or without
the kit, must do so on what it cut.

### When the storage refuses everything

Past an account's [spending limit](https://developers.cloudflare.com/durable-objects/platform/spend-management/)
every statement in an object fails, while messages on its open sockets still arrive.
Nothing is wrong with a write that comes then. But an answer with its ID, `internal`
too, ends it on its device. So give none, and close the socket:

<!-- excerpt: examples/excerpts/worker/writes.ts#writes-later -->
```ts
import { storageRefuses } from "@rowtide/sync/cloudflare";

override async webSocketMessage(ws: WebSocket, data: string) {
  // What was on its way as the object closed the socket still comes. It mustn't run ahead of a write without an answer.
  if (ws.readyState !== WebSocket.READY_STATE_OPEN) return;
  const { id, ...write } = JSON.parse(data) as { id: string };
  try {
    ws.send(JSON.stringify({ t: "mutResult", id, ...this.mutate(ws, write) }));
  } catch (error) {
    const wire = wireError(error);
    // Nothing is wrong with the write, and any answer would end it on its device.
    if (wire.code === "internal" && storageRefuses(this.ctx.storage.sql)) return ws.close(CLOSE_TRY_LATER, "try again later");
    ws.send(JSON.stringify({ t: "error", id, error: wire }));
  }
}
```

Name the code in the device's `LinkWire.close.tryLater`, and have
`SocketSyncHost.closeTryLater` close with it too. The device then keeps its writes,
connects again after a backoff and sends them in order, and its replica answers as it
does offline. The kit's object does all this, and does it also when the look for the
receipt fails, before anything of yours has run. Over HTTP it answers `unavailable`.

An object that is full isn't one that refuses everything: it answers, and a write that
needs room ends with `internal`.

### How a device learns of a commit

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
| `{ local: false, reason }` | Not run here: `not-ready`, `no-method`, `unruled`, `not-held` or `unscoped` ([parts](scopes.md#say-what-each-method-needs)), `unavailable`, `lost` or `too-large`. |

`settled` resolves once, with an `outcome`:

| `outcome` | What it says | In the replica |
| --- | --- | --- |
| `confirmed` | The server ran it: a delta's `applied` listed it, or the server answered it and the replica reached that version, or stopped first. | Its rows stay. |
| `refused`, with `error` | The server refused it, or it was never sent. It didn't run, and nothing sends it again ([one exception](./limitations.md#waiting-writes)). The server's error, or one of Rowtide's: `forbidden`, `unauthenticated` or `unavailable` for a write that was never sent, `cancelled`, `too_old_schema`, `too_large`. | Undone. |
| `expired` | It didn't run and won't: it was too old to send. | Undone. |
| `kept` | Not over yet: this page stops, the write stays on the device, and a later page sends it, or says that the server had refused it. | Saved in the file. |
| `unknown`, sometimes with `error` | It was sent, no answer came, and none can any more. It ran once or not at all. Or the person's access ended, and the replica that may still send it couldn't be deleted. | Gone with the replica. |

A refusal leaves no receipt. When a write went out on a socket that dropped, and
again on the next one, the first copy can arrive after the second was refused. It
is checked like any other, so it runs if it is allowed by then, say because the
person got their role back in between. That takes a message delayed for longer than
a reconnect.

A refusal is told once the replica has recorded it. In the moment when one tab
hands the replicas over to another, it waits for the next one; if the browser
closes first, the write goes out again on the next visit.

`kept` is what a tab hears when it stops (`DeviceSync.stop()`), is asked to
reload, or when the replica stops for a schema or a row it can't hold. Also when
the shared worker starts again after the tab closed the write's object. A tab that
stays hears it once a replica has the write. The
write ends later, and then shows among the
[late outcomes](#late-outcomes) if it wasn't confirmed.

`unknown` is rare. It takes a write that was sent, a socket that dropped
before the answer, and an end that comes before the next socket: the person
signed out, or the replica was in memory and its last tab closed. Say that it
may not have been saved, not that it wasn't. Where Rowtide can still ask the
server, as when access ends or on a later page, it does so before it says anything.

**Asking by ID.** `ReplicaHandle.outcome(id)` asks the server whether a write
ran, and answers from its receipt: `{ ran: true }`, `{ ran: false }`, or null
when it can't be asked now (no connection). It works for
any write that has a receipt, so also for a confirmed write you sent over
HTTP and got no answer to. A person can ask about their own writes only.
`ran: false` is not a promise: a write on its way may still arrive, and one
from before the receipts that are kept has none.

`write` itself answers `local: false` with `unavailable` when the hub went,
or the holder stopped answering, before the outcome was known. The caller
sends the write another way, so it must not also go out from the replica:
the tab tells the next hub to drop it, and a write that a frozen holder runs
late is undone.

## What waits, and taking it back

`ReplicaHandle.pendingWrites()` lists the writes that wait for the server, of
this visit and of earlier ones: `id`, `method`, `args`, `madeAt` (on the
server's clock) and `sent`. `cancelWrite(id)` takes back one that was never
sent: it is undone here, taken out of the file, and its tab hears `refused`
with `cancelled`. It answers false when the write isn't waiting, may have been
sent, or can't be taken out of the file now, and then nothing has changed. Writes
made after it wait for that answer, since they may build on it.

<!-- excerpt: examples/excerpts/browser/writes.tsx#writes-pending -->
```ts
export async function undoLast(handle: ReplicaHandle): Promise<boolean> {
  const waiting = await handle.pendingWrites();
  const last = waiting.at(-1);
  // One that was sent may have run: undo that with a write of its own.
  return last !== undefined && !last.sent && (await handle.cancelWrite(last.id));
}
```

The list is empty until the replica is open. There is no event for it: ask
again when `DeviceSyncState.pendingWrites` changes, which counts them.

## Writes that outlive the browser

A saved replica keeps its waiting writes in its own SQLite file, in two
internal tables:

- `_pending`: one row per waiting write (ID, method, arguments, the time it
  was made, how the device's clock was corrected to get it, the caller, the
  schema it was made for, whether it may have been sent), in order. The row
  is written in the transaction that runs the write and deleted in the one that settles it, so the rows a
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

Before it sends a write for the first time, the hub has the replica save that
it may have been sent. So the next visit knows which ones surely never ran.

At step 1, a write made with other code is
[brought over](./schema-and-migrations.md#writes-that-wait-across-a-deploy), and
one older than `savedWrites.maxAgeMs` (seven days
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
  offlineMs: 7 * 24 * 60 * 60_000,
};
```

### Late outcomes

A write whose tab closes before the hub has taken it is sent by the hub, as
long as another tab is open.

A write whose tab has closed has nobody waiting for its `settled`. If it ends
without being confirmed, the replica keeps a record until the person has seen
it:

<!-- excerpt: examples/excerpts/browser/writes.tsx#writes-late -->
```tsx
import { useLateOutcomes } from "@rowtide/sync/react";

export function LateWrites({ handle }: { handle: ReplicaHandle | null }) {
  const { outcomes, clear } = useLateOutcomes(handle);
  if (outcomes.length === 0) return null;
  return (
    <section>
      {outcomes.map(({ id, method, madeAt, outcome, error }) => (
        <p key={id}>
          {method} from {new Date(madeAt).toLocaleString()}{" "}
          {outcome === "refused" ? `was refused: ${error?.code}.` : outcome === "expired" ? "was too old to send." : "may not have been saved."}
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
`outcome` (`refused`, `expired` or `unknown`) and, for a refusal, the `error`.
One that can't go out any more and may have been sent on an earlier visit
isn't shown at once: the hub first asks the server whether it ran. If it did,
nothing is shown. If it surely didn't, it is `refused` or `expired`. It is
`unknown` when the server can't say: the write is older than
its receipts, or it was asked at least three times on a live connection and
said nothing.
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
  deleted. How its waiting writes ended is told to the tabs that made them,
  or as late outcomes, which are then in the hub's memory alone: they are lost
  if the browser closes before anyone has seen them.
- **A file the browser evicted, that is damaged, or that the disk failed to
  read three times in a row.** The replica is built again from a snapshot,
  without them. A full disk or a write that fails deletes nothing.
- **`unusedMs` without use** deletes the replica (30 days in the kit). Opening
  it, a write in it and a change from the server are uses.
- **More than `maxAgeMs` before the server takes them**, also when it was reached and
  [its storage refused](#when-the-storage-refuses-everything).

A replica that [makes room for another](./limitations.md#local-retention) is never one
with writes in it.

A schema change does keep them
([how](./schema-and-migrations.md#writes-that-wait-across-a-deploy)).

## Ordering across a reconnect

`LinkWrites` keeps one object's waiting writes in the order they were made.

- A new write goes out at once only when every older one has gone out on the
  current socket. Otherwise it waits.
- On a new socket the link sends `sync` from the open replica first. Once the
  server has answered it, and with the schema version of this page's code, the
  link sends every waiting write again under its first ID, in order, before
  any newer write. A server of another schema gets none of them.
- A write that the replica has as never sent goes out once the replica has saved
  that it does. While a replica opens, that waits too, for five seconds at most.
- The server sends a commit's deltas before the writer's `mutResult`, as
  long as the host calls `afterCommit` before it answers. The replica then
  sees a write's rows before its answer.

## Limits

- **The size of a write.** Its message (method, arguments and ID, as JSON
  in UTF-8) may take 512 KB (`HubApp.maxWriteBytes`,
  `DEFAULT_MAX_WRITE_BYTES`). A larger one answers `too-large` before it
  runs, so it can't sit first in line and never get through. Send it as a
  confirmed write over HTTP, or keep the large part in a file store and
  write its address. A write saved under a higher limit is undone when the
  replica is next opened and ends as `refused` with `too_large`; those behind
  it go out. The kit's object takes 1 MB
  ([`maxCallBytes`](./kit.md#the-durable-object)), over HTTP too: with a higher
  limit here, raise that as well.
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
  confirmed write instead; the kit doesn't send it, and its write ends with
  `unavailable`.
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
    `unknown`, or as `refused` with `unavailable` when they were never sent.
    In an application that closes an object's handle when the person moves to another screen, keep the handle open
    until its writes have settled.

## Transaction boundaries

- One object is one Durable Object, and one write is one of its
  transactions. No transaction spans two objects. A change to two objects is
  two writes, each confirmed or refused on its own.
- On the server the engine never opens a write's transaction. The host opens
  it (the kit's object does it for you), raises the version (`raiseVersion`, or `writesRuledTable` then
  `raiseVersion`), runs the method, records the receipt inside it, and calls
  `afterCommit` after it commits and before it answers the writer.
- In the replica, `ReplicaRunner.write` runs in whatever transaction the caller
  opened and never commits or rolls back itself.

## Writing methods that replay safely

An instant write runs once in the replica, again at every rebase, and once
more on the server. Write methods so that the same arguments, ID and time
give the same rows:

- Take new row IDs from the arguments, chosen by the tab. The notes example's
  `add` takes the note's `id` from `args`, so the replica's row and the
  server's are the same row.
- Read time from the context's `now`, never from `Date.now()`. The kit's object
  passes the device's corrected `now` to the method for instant writes when it
  is within two minutes of the server's clock, and the server's own time
  otherwise.
- Don't use random values or anything outside the database.
- Check access inside the method with the caller. The server's check is the
  one that counts.
- Keep checks that only the server can make behind a flag such as the kit's
  `onServer`: the replica accepts, and the server's refusal undoes the
  write. The code is still in the browser. A rule that must stay secret goes into the
  kit's [`guard`](./kit.md#rules-only-the-server-has).

### Days later

A saved write may reach the server up to `savedWrites.maxAgeMs` after the
person made it, over whatever everyone else has written since. Check each
instant method against that:

- It must be right over rows that changed meanwhile, or refuse. An edit of
  a row that is gone should refuse (`not_found`), not recreate it. A method
  that sets a whole row from stale arguments overwrites newer work: send
  only what the person changed.
- The server uses its own clock once the device's `now` is no longer
  believable (the kit allows two minutes), so a row's time may differ
  from what the replica showed. The rebase takes the server's.
- A lower `maxAgeMs`, with receipts and `writeTooOld` to match, is the blunt
  tool for methods that can't be made safe.
- After replay, the server's commit order decides. Two people editing one
  row end with whichever write the server committed last.
