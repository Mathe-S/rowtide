# Auth and visibility

Rowtide does not authenticate anyone. Your server verifies every token,
derives every caller's role from its own rows and authorizes every write.
Rowtide then filters the rows and columns it sends by that role. The filter
is as good as the caller you give it.

The examples below come from the
[workspace example](../examples/workspace/workspace.ts): an owner, members,
a private column, tasks a member sees only while assigned, and a member who
is removed.

## The trust model

- **Tokens are opaque.** Rowtide never parses or verifies a token. You tell
  it when one expires (`TokenClock.expiryOf`, `LinkWire.expiryOf`). It uses
  that to decide when to reuse a token and when to send a fresh one.
- **The device's reading of a token selects local state.** `HubApp.tokenFacts`
  and `HubApp.callerOf` read a token without verifying it. They decide
  whether the token still belongs to the person whose replicas are open,
  whether replicas stay in memory, and the caller a replica's queries run as.
  A wrong answer gets no extra rows from the server. It can mix up what is
  on the device: show a person rows another person's replica holds, or save
  a replica that should have stayed in memory.
- **The server alone decides access.** You verify the token when a socket
  opens and on every HTTP route. `SocketSyncHost.callerOf` returns the
  verified caller with the role the object derives from its own rows, or
  null for no access. `syncCallerOf` builds that value:

<!-- excerpt: examples/excerpts/worker/auth-and-visibility.ts#caller -->
```ts
import { syncCallerOf } from "@rowtide/sync/core";

// `verified` comes from the server's own token check, or is null.
const caller = syncCallerOf(["owner", "member"], verified, (who) =>
  db.select({ role: members.role }).from(members)
    .where(eq(members.userId, who.userId)).get()?.role ?? null,
);
```

`syncCallerOf` returns null when there is no verified caller, when `roleOf`
returns null, or when it returns a role not in the list. It does not verify
anything itself.

A verified caller has two IDs, `userId` and `identity`. Rowtide keeps
receipts per `identity`, and after a commit it asks `callerOf` once per
`identity` and uses the answer for every socket with it. So an `identity`
must stand for one person, and `callerOf` must not give two sockets with the
same `identity` different roles.

A person must also have one `identity`, whichever way they signed in. The
device keeps replicas and waiting writes per `userId`, also when a session ran
out and the person signs in another way. A write whose answer was lost is then
sent again, and under another `identity` the object finds no receipt for it and
runs it a second time. With several sign-in methods, use the account's own ID
for both.

A device never supplies a role. The replica label it sends in `sync` (schema
version and role) only chooses between a snapshot and a catch-up; everything
sent is filtered for the verified role.

## Who does what

With [the kit](./kit.md) you do five things of this list, and its object, Worker
and hub do the others: give it a `verify` that checks the token
([how](./kit.md#tokens)), derive the role in `roleOf`, authorize each write
in its method, authorize and filter each query in its method, and call `signOut`.
Keep row data out of the messages of your refusals too: the caller gets them.

What you must do:

- Verify the token on the socket upgrade, on every `auth` message with a
  fresh token, and on the snapshot, catch-up and call routes. The kit does
  this in [sync-object.ts](../src/drizzle/cloudflare/sync-object.ts).
- Put only a verified caller in the socket's attachment (`caller`).
  `SocketSync` reads it from there and trusts it.
- Close a socket whose fresh token names another person.
- Refuse messages on a socket whose token expired. Rowtide asks
  `SocketSyncHost.isExpired`, and calls `closeExpired`, only before it sends
  after a commit or a `notice`. It doesn't check in `receive`, `catchUp` or
  `readSnapshot`.
- Derive the role on the server from the object's rows (`callerOf`,
  `syncCallerOf`). Never accept a role, user ID or replica label from a
  device as proof of anything.
- Accept the socket of a verified person who has no role, and let `sync`
  answer `forbidden`. A refused upgrade looks like a network failure to the
  device, so it keeps its replica and tries again.
- Call `SocketSync.afterCommit` after every commit that writes a ruled
  table, a table a rule depends on, or a table roles come from. Without it,
  an open socket hears of neither new rows nor a revoked role until its
  device next sends `sync` or `rows`.
- Authorize every mutation inside the method, on the server. An instant write
  runs in the replica first, but the server runs it again and its answer is
  the one that counts. The replica's check is a preview.
- Authorize every query your server answers, and filter its rows and columns.
  Visibility rules filter only replicas, not your own routes.
- Pass the verified identity as `caller` to `readReceipt` and
  `recordReceipt`.
- Limit how many sockets one person opens, and how many requests an address
  sends. Rowtide limits only what one socket may ask for: `sync` gets 20
  answers in a row, then one every two seconds. A new socket starts over, and
  the snapshot, catch-up and call routes have no limit. The kit has none either.
- Return null from `HubApp.snapshotUrl` for any path a token must not go to.
  Use `sameOriginUrl`.
- Carry the token in WebSocket subprotocols (`LinkWire.protocols`), never in
  a URL.
- Keep row data and credentials out of your logs and of `wireError`'s
  `data`. `report` hears the error as it was thrown; `data` is sent to the
  device.
- Call `DeviceSync.signOut()` when the person signs out.

What Rowtide does:

- Refuses to compile rules unless every table of the schema you pass has an
  entry. Nothing is sent by default.
- Filters every snapshot, delta and `visible` list by the caller's role. A
  table the role has no entry for sends no rows and no IDs.
- Asks for the caller's role again on `sync`, on `rows` and in every
  `afterCommit`. A new role replaces the replica; no role answers
  `forbidden`.
- Deletes a replica the server answered `forbidden` for.
- Keeps receipts per caller, so another person's write under the same ID is
  their own.
- Passes every snapshot path the server names through your `snapshotUrl`
  before it sends a token there, and its own catch-up path too unless you
  name one (`catchUpUrl`).
- Deletes a person's replicas on sign-out, and when another person's token or
  tab appears ([a view-as session](#sign-out) deletes only its own).

## Visibility rules

`compileVisibility(schema, roles, entries, reader)` compiles one entry per
table; the server and the device code both read the result. Each entry is a
rule or `notSent(reason)`. A table without an entry throws. So does an entry
for something that isn't a table of the schema, a rule that names an unknown
role or column, and a rule on a table whose name starts with `_` (those are
Rowtide's own). `notSent` needs a non-empty reason, for review.

A rule names, per role:

- `rows`: `all`, or a condition evaluated for the caller. A condition that
  returns `undefined` sends nothing.
- `columns`: the columns sent, by their key in the table. The primary key is
  always sent, first, whether or not you list it. Without `columns`, every
  column is sent, including one you add later.
- `scoped`: the role holds only rows whose scope column is the caller's,
  whatever `rows` says.
- `masked`: sent columns that are sent as an expression instead of their
  value. It may read another table
  ([what it costs](#masks-that-read-another-table)).

and, for the whole table:

- `scope`: the column that says whose a row is, and which caller ID it holds
  (`"userId"` or `"identity"`).
- `dependsOn`: tables whose writes change which rows of this table a caller
  sees, or what a mask makes of them. The kit's object finds those that the SQL
  of a condition, a mask or a scope reads (`withDependencies`), so name one only to
  say more of it, or when a condition reads it for some people and not for others.
  To find them it builds each condition for a made-up caller. One that fails on any
  text for an ID is reported, with the phase `definition`, unless the rule has a
  `dependsOn`, if only `[]`.
  A host with an object of its own names them all. Wrap one in `own()` when its
  writes change visibility only for the people its written rows belong to; that
  table needs a rule with a `scope`.
  Wrap one in `on()` when each row depends on [one row](#dependencies-on-one-row)
  of it.
- `history`: a condition for rows kept out of every role's replicas.

A role a rule doesn't name holds nothing of the table.

The workspace rules, written with the kit's `visibility()`
([rules.ts](../src/drizzle/rules.ts)). In `defineObject` a rule that only names rows and
columns has [a shorter form](./kit.md#who-sees-what):

<!-- excerpt: examples/excerpts/worker/auth-and-visibility.ts#rules -->
```ts
documents: visibility(documents, {
  roles: {
    owner: { rows: all },
    // `owner_note` is never sent to a member.
    member: { rows: () => eq(documents.shared, true), columns: ["id", "title", "shared"] },
  },
}),
tasks: visibility(tasks, {
  roles: {
    owner: { rows: all },
    member: {
      rows: (caller, db) => inArray(tasks.id,
        db.select({ id: assignments.taskId }).from(assignments)
          .where(eq(assignments.userId, caller.userId))),
    },
  },
  // Which tasks a member sees changes when assignments are written.
  dependsOn: [assignments],
}),
assignments: visibility(assignments, {
  roles: { owner: { rows: all }, member: { rows: all, scoped: true } },
  scope: { column: assignments.userId, is: "userId" },
}),
```

One commit that adds a shared document, a task and its assignment reaches
three replicas as three sets of rows: the owner gets all three, the assignee
gets all three, and another member gets only the document. No member gets the
owner's note ([the check](../examples/verify/workspace.mjs)).

### Rules and parts

An object may send some tables [in parts](scopes.md). That only narrows what
a rule gives: a row reaches a device when the rule lets it *and* one of the
device's scopes has it. The arguments of a scope come from the device, so
check them; they never prove anything about the person.

### Dependencies on one row

A write to a table in `dependsOn` sends each device the IDs of all the rows
it may hold of the dependent table. That is 280 KB for 5,000 rows. When a
row depends on one row of the other table, say which column names it:

<!-- excerpt: examples/excerpts/worker/auth-and-visibility.ts#on -->
```ts
// A step is seen by whoever sees its task.
steps: visibility(steps, {
  roles: { owner: { rows: all }, member: { rows: (_caller, db) => inArray(steps.taskId, db.select({ id: tasks.id }).from(tasks)) } },
  // A task written lists the steps with its ID in `taskId`, not every step.
  dependsOn: [on(tasks, "taskId")],
}),
```

The list is then only of the rows under the parents that were written. The
other table needs a rule, and a key of one column. `on(own(tasks), "taskId")`
is both.

The list names those parents, so it goes only to someone who heard of each
in the same commit: they got its row, or were told that it left. For anyone
else the whole list goes. The same holds when the role isn't sent the column
or gets it masked, and when over 500 parents were written. So a dependency can
always be written with `on()`; it saves the most where people hold the parents,
or with `own()`
([why](decisions/0004-lists-among-parents.md)).

### Masks that read another table

The change log knows which rows were written, not which values a mask now
gives. So when a table that a mask reads is written, each device with that mask
fetches again all the rows it may hold of the masked table: a commit there
costs about what opening the table does. SQLite tells Rowtide which tables a mask
reads, and a mask over the row's own columns costs nothing more.

- **Name one row with [`on()`](#dependencies-on-one-row)** when the mask reads
  one: then only the rows under what was written are fetched. That goes by the
  same conditions as the short list, so for a role that can't hold the other
  table's rows all are fetched.
- **`own()` holds for masks too.** Use it only when a write to someone else's
  row can't change what the mask gives.
- **Give the other table a rule.** For one with `notSent` nothing says
  whether it was written while a device was away, so every connection fetches
  the rows again. A rule without roles (`roles: {}`) sends nothing and is logged.

### When a rule is applied again

Rowtide applies a rule to the rows a commit wrote, and to the whole table
when a table in `dependsOn` was written. It can't see other reasons for the
answer to change:

- **Something the rule doesn't say**, such as the time, or a table missing
  from `dependsOn` that the kit's object can't find. A row that should have left
  stays in replicas until it is written or its table is reconciled.
- **A rule you edit.** Changing `rows`, `scoped`, `scope`, `history`,
  `dependsOn` or a masked column's expression doesn't change the
  [schema version](./schema-and-migrations.md#the-schema-version), so
  existing replicas keep the rows they hold. To take rows back, ship the
  change with a new migration entry, which replaces every replica. Removing a
  role's column or table, or masking another column, does change the version.

### What rules don't hide

Rules keep rows and column values from a role. These still reach it:

- **The schema.** The device code carries the migrations, and a replica's
  tables are built from all of them. A member's replica has an `owner_note`
  column, but null in every row. Put no private data in a migration, even in a
  statement marked `-- objects only`: it is skipped on the device, but its
  text is still sent.
- **Table names.** A snapshot lists every ruled table, empty where the role
  holds nothing. The `changed` names you pass to `afterCommit` and `notice`
  go to every synced socket as they are.
- **That something changed.** Every commit's version reaches every synced
  socket. A write to a column a role isn't sent sends that role the row
  again, without the column.
- **Some IDs of rows a role can't hold.** A row ID is the primary key, all
  parts of it. In a table sent [in parts](scopes.md#what-it-costs-and-the-limits),
  a device hears the IDs of written rows its role may see in parts it doesn't
  hold. When a row changes, a role with `rows: all` can be told the
  ID of a `history` row, and a scoped role the ID of a row in the caller's
  scope that its `rows` condition leaves out. One whose ID differs from
  theirs only in case or trailing spaces counts as the caller there, since a scope column may
  compare without them. Keep private data out of primary keys.

## Why does this person see this row?

`explainRow` asks the server that question, or why they don't. It puts the row to
each part of its table's rule, with the conditions that rows are sent by, and names
the first that keeps it back. With the kit, call it in a method of the object:

<!-- excerpt: examples/excerpts/worker/kit.ts#explain -->
```ts
export class ExplainedPlanner extends syncObject(planner, { verify }) {
  /** For the Worker, over RPC. It checks that a person of support asks: the object can't know. */
  why(person: string, table: string, id: string): string {
    return this.explainRow({ userId: person, identity: person }, table, id).text;
  }
}
```

`text` says it in words. For a member and a hidden task:

> member doesn't see tasks task-0001. Their role is member. The rule for tasks has
> an entry for member. The row is there. The condition for member doesn't admit it.

The rest of the answer is for code:

| Field | What it says |
| --- | --- |
| `sees`, `role`, `version` | Whether they are sent the row, as whom, and at which version of the object |
| `stoppedBy` | The check that kept it back, or null |
| `checks` | Each check made, in order: `sent`, `role`, `entry`, `exists`, `scoped`, `rows`, `history`, `part` |
| `columns` | How each column is sent to the role: `value`, `masked` or `no` |
| `scopes` | For a table sent [in parts](./scopes.md), the scopes that may hold the row. Pass `{ scopes: [scope("project", id)] }` to ask whether one of them does |

**Decide who may ask.** It answers about anyone, and says whether a row exists that
the asker may not see. It names columns and never gives their values. A method of the
object can be called by any Worker with the binding, so check there that support
or an administrator is asking.

The ID is the row's key as text, or for a key of several columns their JSON array.
It speaks of the rules as they are now. A device may still hold what an
[older rule](#when-a-rule-is-applied-again) sent it.

Without the kit, `explainRow(source, caller, table, id)` is in
`@rowtide/sync/cloudflare`. `source` is what you give `SocketSync`, and `caller`
comes from `syncCallerOf`.

## How rows reach a replica

- **Snapshot.** `snapshotStream` reads the caller's visible rows of every
  ruled table in pages, for a device that asks for them (`acceptsPages`). It
  asks for the caller's role again before each page and ends the answer when
  it changed. `readSnapshot` reads them all in one synchronous turn, for any
  other device. Both throw `forbidden` for a caller with no role. A table the
  role holds nothing of comes back empty, so the device clears it.
- **Deltas.** `SocketSync.afterCommit` sends each synced socket the written
  rows its role may hold. A changed row the caller may not hold is named for
  removal only when the role's `rows` is `all` or, for a scoped role, when
  the row was in the caller's scope before or after the change. Otherwise
  the table is reconciled with a `visible` list of the IDs the caller may
  hold, and the device drops the rows not listed.
- **Rows asked for.** After a `visible` list the device asks for the rows it
  lacks (`rows`). The answer goes through the rules too. An ID the person may
  not hold and an ID that doesn't exist get the same answer. A table without
  a rule is refused with `invalid_args`.
- **Dependencies.** A write to a table in `dependsOn` sends `visible` for the
  dependent table, whole or, with [`on()`](#dependencies-on-one-row), only
  the rows under what was written. Reassigning a task in the workspace moves the task from
  one member's replica to another's though no task row was written.
- **Queries on the server.** One that a replica can't answer reads, in the kit's
  object, the rows the caller's role may see, `history` included
  ([the kit](./kit.md#who-sees-what)). A host with an object of its own filters
  there itself; `visibleTable` gives it a table's rows as a `SELECT`.
- **History.** Sync never sends a row that `history` matches. A query that
  reads such a table can't be sure the replica has every row, so the device
  code's `verdict` returns `history`, the query answers `local: false`, and
  the host asks the server ([device.ts](../src/drizzle/device.ts)). A
  method that can tell its value is whole says so with `complete`. Instant
  writes may still touch these tables, since the server runs them again.

## Role changes and revoked access

`afterCommit` derives the role again for every synced socket, whatever the
commit wrote.

- **A new role** replaces the replica with a snapshot. Roles hold different
  columns, so a kept row could keep the old role's columns. The old rows stay
  until the snapshot begins to arrive.
- **No role** answers `forbidden`. With writes waiting, the link first asks
  which of them ran, for two seconds at most. It stops in phase `forbidden`, and
  the replica is deleted with the writes saved in it. Those that hadn't run then
  end [`refused` with `forbidden`](./writes.md#how-a-write-ends). The link tries
  again once every tab has closed the object and one opens it anew.
- **Rows leaving.** When the owner makes a document private, the `visible`
  list sent after that commit removes it from the members' replicas.

If the role comes from anything but a commit in this object, Rowtide finds
the change at the next commit, `sync` or `rows`. Close the person's sockets
to make their devices reconnect and `sync`.

**Revoking access reaches a device only when the device reaches the
server.** A saved replica opens before the server has answered, and offline
it keeps answering. A person whose access ended while their browser was
closed or offline can read the rows they already had until the server
answers `forbidden`. The same holds when no tab holds the replicas at the
moment of the refusal: the file stays until the server refuses again.

The workspace's `removeMember` deletes the member's assignments and
membership in one transaction. The removed member's page shows no access,
their replica holds no rows, and the server answers their calls with 403
([the check](../examples/verify/workspace.mjs)). A replica stopped for
`forbidden` stays stopped, so the example opens it again, with the kit's
[`reopen`](./kit.md#after-access-changed), after the person creates the workspace.

## Paths, tokens and the wire

The server names the snapshot path in its `snapshot` message: the socket's
own path (`path` in its attachment, else `/live/<kind>/<name>`) and
`/snapshot`. The returning-visit catch-up goes to
`/live/<kind>/<name>/catch-up`, and only when the hub has `fetch`. Both go
through `HubApp.snapshotUrl` first. When it returns null, nothing is fetched
and the token is not sent. If your route is elsewhere, return its absolute
URL from `HubApp.catchUpUrl(object, origin)`, or null for no request: that
URL is used as it is, so name only an origin you trust with the token.

<!-- excerpt: examples/excerpts/browser/auth-and-visibility.ts#paths -->
```ts
import { objectPath, sameOriginUrl, socketUrl, type HubApp } from "@rowtide/sync/browser";

const app: HubApp<Caller> = {
  socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
  // A token goes only to this page's own origin.
  snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
  // …
};
```

`sameOriginUrl(path, origin, prefix = "/live/")` returns an absolute URL
only when the path starts with the prefix, as written and once `..` is
resolved, and stays on the page's own origin. A server message is data: a
bug or a misrouted object could name another host or another route, and the
token would go with the request.

The holder fetches snapshots with the token in `Authorization`,
`credentials: "omit"` and `cache: "no-store"`. The catch-up request carries
the token in `Authorization` too. `socketUrl` uses `ws:` for an `http:` page
and `wss:` otherwise. It accepts a `host` you trust, always over `wss:`; the
socket's token goes to that host.

## Token refresh and expiry

- `TokenSource` keeps one token for every connection and asks you once
  however many connections want one. Its first ask is forced, so you can set
  your clock from a newly issued token (`TokenClock.fresh`). A kept token is
  reused while it has more than `REUSE_TOKEN_WHILE_LEFT_MS` (90 seconds)
  left.
- `TokenRefresh` sends a socket a fresh token (`auth`)
  `refreshBeforeExpiryMs` before expiry. When no tab answers, it asks again
  after `refreshAtLeastAfterMs`. When `expiryOf` returns null, no refresh is
  scheduled. A token may be good for months.
- A null token means signed out, and deletes the person's replicas. When
  `getToken` fails for another reason, such as the network, throw instead.
- The close codes are yours, in `LinkWire.close`. `tokenExpired` reconnects
  at once with a forced fresh token. `otherPerson` ends the session and
  deletes that person's replicas. `noKeepalive` is a dropped socket. So is
  `tryLater`, which you may leave out: the server
  [can't use its storage](./writes.md#when-the-storage-refuses-everything), and until a
  socket stays open the replica goes on as if offline. The
  kit uses 4001, 4002, 4000 and 4003
  ([caller.ts](../src/drizzle/caller.ts)).
- A `token_expired` error on the socket reconnects the same way, at most once
  every 10 seconds. A second one sooner is handled as any other error, so
  nothing loops.

## Sign-out

`DeviceSync.signOut()` deletes the person's replicas, then stops. It doesn't
end your own session or revoke the token.

It first records the sign-out in `localStorage` (`signOuts(config)`), then
asks the hub's holder to delete the files. Without an answer from a holder it
removes the pool's folder itself, which deletes everyone's replicas. It
resolves `"holder"`, `"folder"` or `"later"`; with `"later"`, the next hub
that gets a holder finishes the wipe from the record. Without `localStorage`
there is no record, so nothing finishes it. Tabs of
[another build](./recovery.md#two-builds-open-at-once) are told, and their
session ends as well.

From the call on, the tab opens no replica and starts no sync, also when it
was still starting. When your `beforeWipe` fails, the replicas are deleted all
the same, and `signOut()` then rejects with its error: catch it, and end your
own session anyway. A person who signs in again before a `"later"` was
finished keeps their replicas, and the record of it goes.

The hub also deletes the person's replicas when your token source returns
null, and when a tab or token for another person appears. With no holder at
that moment it does so when one attaches, but only while that hub lives, so
call `signOut()` as well. A holder that couldn't open the files, because
another worker still had them, doesn't count: the wipe stays owed until one
can. When sync starts for a different person than the
last one on this device, `notePerson` records the last one as owed a wipe,
even if no hub saw the change.

A session started with `viewAs`, or whose token says so (`tokenFacts`), keeps
every replica in memory and never saves one. What ending it deletes depends
on how it began:

- **A view from the start** saved nothing. A null token or another person
  deletes its replicas in memory. Files the same person saved in an earlier,
  ordinary session stay until `signOut()` runs for them, or until they have
  been unused for `ReplicaStoreConfig.unusedMs`. A sign-out already recorded for
  that person is still carried out, during the view too.
- **An ordinary session that became a view**, because another tab or a new
  token said so, had saved replicas. They stay on the device during the view
  and are deleted with the rest when the session ends.

A replica file is not encrypted. Its name holds SHA-256 digests of the person
and object names, but inside it are the rows, the person's ID, the object's
name, and waiting writes with their arguments and caller. `localStorage`
holds the ID of the last person and of those still owed a wipe. Treat every
row and column a role is sent as readable by whoever can use that browser
profile.
