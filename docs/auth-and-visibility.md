# Auth and visibility

Rowtide does not authenticate anyone. The host's server verifies every
token, derives every caller's role from its own rows and authorizes every
write. Rowtide then filters what leaves the server by that role, so each
replica holds only the rows and columns its person may see.

The examples below come from the
[workspace example](../examples/workspace/definition.ts): an owner, members,
a private column, tasks a member sees only while assigned, and a member who
is removed.

## The trust model

- **Tokens are opaque.** Rowtide never parses or verifies a token. The host
  tells it when one expires (`TokenClock.expiryOf`, `LinkWire.expiryOf`), and
  that only schedules refreshes.
- **The device's reading of a token selects local state.** `HubApp.tokenFacts`
  and `HubApp.callerOf` read a token without verifying it. They choose which
  person's replicas to open, whether replicas stay in memory, and the caller
  a replica's queries run as. A wrong answer here can only expose rows that
  are already on the device.
- **The server alone decides access.** It verifies the token when a socket
  opens and on every HTTP route. `SocketSyncHost.callerOf` returns the
  verified caller with the role the object derives from its own rows, or
  null for no access. `syncCallerOf` builds that value:

```ts
import { syncCallerOf } from "@rowtide/sync/core";

// `verified` comes from the server's own token check.
const caller = syncCallerOf(["owner", "member"], verified, (who) =>
  db.select({ role: members.role }).from(members)
    .where(eq(members.userId, who.userId)).get()?.role ?? null,
);
```

`syncCallerOf` returns null when there is no verified caller, when `roleOf`
returns null, or when it returns a role not in the list. A device never
supplies a role. The replica label it sends back in `sync` (schema version
and role) only chooses between a snapshot and a catch-up; everything sent is
filtered for the verified role.

## Who does what

What you must do:

- Verify the token on the socket upgrade, on every `auth` message with a
  fresh token, and on the snapshot, catch-up and call routes. The examples do
  this in [sync-object.ts](../examples/shared/sync-object.ts).
- Close a socket whose fresh token names another person. Close a socket whose
  token expired (`SocketSyncHost.isExpired` and `closeExpired`).
- Derive the role on the server from the object's rows (`callerOf`,
  `syncCallerOf`). Never accept a role, user ID or replica label from a
  device as proof of anything.
- Authorize every mutation inside the method, on the server. An instant write
  runs in the replica first, but the server runs it again and its answer is
  the one that counts. The replica's check is a preview.
- Pass the verified identity as `caller` to `readReceipt` and
  `recordReceipt`.
- Return null from `HubApp.snapshotUrl` for any path a token must not go to.
  Use `sameOriginUrl`.
- Carry the token in WebSocket subprotocols (`LinkWire.protocols`), never in
  a URL.
- Give every table a visibility entry, and keep row data and credentials out
  of `report`, `wireError` data and `onProblem` messages.
- Call `signOut()` when the person signs out.

What Rowtide does:

- Refuses to compile rules unless every table has an entry. Nothing is sent
  by default.
- Filters every snapshot, delta and `visible` list by the receiving socket's
  verified role. A table the role has no entry for sends nothing, not even
  IDs to remove.
- Checks the caller's role again at every commit, on `sync` and on `rows`.
  A new role replaces the replica; no role answers `forbidden`.
- Deletes a replica the server answered `forbidden` for.
- Keeps receipts per caller, so another person's write under the same ID is
  their own.
- Passes every server-named path through your `snapshotUrl` before it sends
  a token there.
- Deletes a person's replicas on sign-out, and when another person's token or
  tab appears.

## Visibility rules

`compileVisibility(schema, roles, entries, reader)` turns one entry per table
into plain data that the server and the device code both read. Each entry is
a rule or `notSent(reason)`. A table without an entry throws, so does an
entry for something that isn't a table of the schema, a rule that names an
unknown role or column, and a rule on a table whose name starts with `_`
(those are Rowtide's own). `notSent` needs a non-empty reason, for review.

A rule names, per role:

- `rows`: `all`, or a condition evaluated for the caller.
- `columns`: the columns sent, by their key in the table. The primary key is
  always sent first. Without `columns`, every column is sent.
- `scoped`: the role holds only rows whose scope column is the caller's.
- `masked`: sent columns that are sent as an expression instead of their
  value.

and, for the whole table:

- `scope`: the column that says whose a row is, and which caller ID it holds
  (`"userId"` or `"identity"`).
- `dependsOn`: tables whose writes change which rows of this table a caller
  sees. Wrap one in `own()` when its writes change visibility only for the
  people its written rows belong to; that table needs a rule with a `scope`.
- `history`: rows kept out of replicas.

The workspace rules, written with the examples' `visibility()` helper
([define.ts](../examples/shared/define.ts)):

```ts
documents: visibility(documents, {
  roles: {
    owner: { rows: all },
    // A member's replica has no `owner_note` column at all.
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
gets all three, and another member gets only the document.

## How rows reach a replica

- **Snapshot.** `readSnapshot` reads the caller's visible rows of every ruled
  table in one synchronous turn and reports the version it read at. It
  throws `forbidden` for a caller with no role. A table the role holds
  nothing of comes back empty, so the device clears it.
- **Deltas.** After each commit, `SocketSync.afterCommit` sends each synced
  socket the rows its role may hold. A changed row the caller may no longer
  hold is named for removal only when they could have held it: their role
  sees the whole table, or it is scoped and the row was theirs before or
  after the change. Otherwise the table is reconciled with a `visible` list,
  and the device drops the IDs not listed.
- **Dependencies.** A write to a table in `dependsOn` sends `visible` for the
  dependent table. Reassigning a task in the workspace moves the task from
  one member's replica to another's though no task row was written.
- **History.** Rows matched by `history` never leave the server. A query
  that reads such a table answers `local: false` with reason `history`, and
  the host asks the server. Instant writes may still touch these tables,
  since the server runs them again.

## Role changes and revoked access

The role is derived again at every commit for every synced socket.

- **A new role** replaces the replica with a snapshot. Roles hold different
  columns, so a kept row could keep the old role's columns.
- **No role** answers `forbidden`. The link stops in phase `forbidden`, its
  waiting writes end refused with `forbidden`, and the replica is deleted.
  If no holder tab is alive at that moment, the file stays until the server
  refuses again, and nothing reads it meanwhile. The link tries again when a
  tab opens the object anew.
- **Rows leaving.** When the owner makes a document private, it leaves the
  members' replicas with the next delta.

The workspace's `removeMember` deletes the member's assignments and
membership in one transaction. The removed member's replica empties, the
page shows no access, and the server answers their calls with 403
([the check](../examples/verify/workspace.mjs)). The example opens the replica
again with a new `attempt` after access changes, because a replica stopped
for `forbidden` stays stopped until a tab opens it anew.

## Paths, tokens and the wire

The server names the snapshot path in its `snapshot` message (by default
`/live/<kind>/<name>/snapshot`). The returning-visit catch-up goes to
`/live/<kind>/<name>/catch-up`, and only when the hub has `fetch`. Both go
through `HubApp.snapshotUrl` first. When it returns null the link refuses to
fetch, and the token is not sent.

```ts
import { objectPath, sameOriginUrl, socketUrl } from "@rowtide/sync/browser";

const app = {
  socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
  // A token goes only to `/live/...` on this page's own origin.
  snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
  // ...
};
```

`sameOriginUrl(path, origin, prefix = "/live/")` returns an absolute URL
only when the path starts with the prefix and resolves to the page's own
origin. A server message is data: a bug or a misrouted object could name
another host, and the token would go with the request. The holder fetches
snapshots with the token in `Authorization`, `credentials: "omit"` and
`cache: "no-store"`. `socketUrl` accepts a `host` the application trusts,
always over `wss:`.

## Token refresh and expiry

- `TokenSource` keeps one token for every connection and asks the host once
  however many connections want one. Its first ask is forced, so the host
  can set its clock from a newly issued token (`TokenClock.fresh`). A kept
  token is reused while it has more than `REUSE_TOKEN_WHILE_LEFT_MS` (90
  seconds) left.
- `TokenRefresh` sends a socket a fresh token (`auth`)
  `refreshBeforeExpiryMs` before expiry. When no tab answers, it asks again
  after `refreshAtLeastAfterMs`. A null token means signed out.
- The close codes are the host's, in `LinkWire.close`. `tokenExpired`
  reconnects at once with a forced fresh token. `otherPerson` ends the
  session and deletes that person's replicas. `noKeepalive` is a dropped
  socket. The examples use 4001, 4002 and 4000
  ([protocol.ts](../examples/shared/protocol.ts)).
- A `token_expired` error on the socket reconnects the same way, at most once
  every 10 seconds. A second one sooner is passed on, so nothing loops.

## Sign-out

`DeviceSync.signOut()` deletes the person's replicas, then stops. It first
records the sign-out in `localStorage` (`signOuts(config)`), then asks the
hub's holder to delete the files. Without a holder it removes the pool's
folder itself. It resolves `"holder"`, `"folder"` or `"later"`; with
`"later"`, the next hub that gets a holder finishes the wipe from the record.

The same wipe runs when the host's token source returns null, and when a tab
or token for another person appears. `notePerson` records the previous
person as owed a wipe even if no hub saw the change. A session started with
`viewAs` keeps every replica in memory and never writes a file. Replica file
names hold SHA-256 digests of the person and object names, not the names.
