# Moving from 0.2 to 0.3

0.3 is the one breaking release before 1.0. This page lists what a host
changes. It grows until 0.3.0 is out.

## Order of the deploy

**Ship 0.2.0-beta.7 or a later 0.2 first,** and leave it live for as long as your people keep
tabs open. Its pages keep the writes that wait in a replica of 0.3. Those of
0.2.0-beta.6 and earlier drop them, as below.

After that, any order. The server speaks both protocols, a page of 0.3 speaks the older one to
a server of 0.2, and a saved replica of 0.2 is upgraded in place with the
writes that wait in it.

**Going back.** A page of 0.2 can't use a replica that 0.3 has opened. It builds
it again from a snapshot. 0.2.0-beta.7 puts the instant writes that waited into
the new one; 0.2.0-beta.6 and earlier lose them.
If the object was wiped while a write waited, 0.3 refuses that write and 0.2 runs it
in the emptied object: its protocol doesn't say which rows a write was made over.

**A tab of 0.2 left open beside one of 0.3 does the same.** It stops updating when
the 0.3 tab opens. When that one closes, the old tab takes the replicas and builds
them again. In 0.2.0-beta.6 and earlier the writes that still waited are lost then,
without a word: only writes made in 0.3 and not sent yet, so mostly those of someone
offline. Ask people to reload such tabs. If you stop serving the old build's worker files, an old tab can't
take the replicas at all: it reads from the server, and nothing is lost.

## What a host changes

1. The [names](#names), and the transport version of the hub and the tabs.
2. **The snapshot route** answers in pages when asked. Without this
   everything works, in one piece as before.

   ```ts
   // In the Worker: acceptsPages(request.headers.get("accept"))
   const body = pages
     ? snapshotStream(source, { caller, schemaVersion, report })
     : JSON.stringify(readSnapshot(source, caller(), schemaVersion));
   ```

   `acceptsPages` is in `/core` and `snapshotStream` in `/cloudflare`. `pages` is what the
   first one said: when your Worker and your object are apart, hand it to the object
   with the call. The stream may go over RPC, and is the body of the response.
   `caller` is a function here: it is asked again before each page, so it
   must read the role anew. The type stays `application/json`. If a proxy of
   yours caches or keys by `Accept`, don't let it: `cache-control: no-store`.
3. **A write names the object's life** in `life`, beside `now`. Pass it to
   `writeOfAnotherLife(sql, life)` after the receipt check, and refuse with
   `conflict` ([why](writes.md#write-ids-receipts-and-retries)). If your
   object checks incoming messages against a schema, let `life` through.
4. **Socket messages.** If your object checks or lists what a device may
   send, add `follow` and `unfollow`. If you make the sync tables in migrations of your own,
   add `_sync_meta`; `reconcileTriggers` makes it when it is missing.
5. **`settled` says how a write ended** in `outcome` instead of `ok`:

   | 0.2 | 0.3 |
   | --- | --- |
   | `ok: true` | `confirmed` |
   | `ok: false` with the server's error | `refused`, with `error` |
   | `ok: false` with `unavailable`, on a reload or a stopped tab | `kept`: it is sent later, so don't call it a failure |
   | `ok: false` with `unavailable` or `forbidden`, otherwise | `refused` when it never went out, `unknown` when it may have run |
   | `ok: false` for a write too old to send | `expired`: it didn't run, and is undone |

   A late outcome is `refused`, `expired` or `unknown`. What was `too-large`
   is `refused` with `too_large` ([all of them](writes.md#how-a-write-ends)).
6. **Let `outcome` through** if your object checks or lists what a device may
   send, as with `follow`.
7. **Offline, people go on past the token** for seven days. `offlineMs: 0` in
   what you give `SyncHub` keeps what 0.2 did
   ([what that means](writes.md#offline-past-the-token)). `getToken` must
   throw or reject when it can't reach your server; null means signed out.
8. **Optional: `migrateWrite`**, for writes that wait across a change of schema
   ([how](schema-and-migrations.md#writes-that-wait-across-a-deploy)). Without
   it they are sent as they are, as in 0.2.
9. **Optional: `on()`**, for a dependency where each row hangs on one row of
   the other table ([how](auth-and-visibility.md#dependencies-on-one-row)).
   It isn't part of the schema version, so no replica is replaced for it.
10. **Optional: scopes**, for an object too large to hold whole
   ([how](scopes.md)). Pass `scopes` to `compileVisibility`, keep them in the
   rules you give `SocketSync`, and pass `scopes` and `needs` to
   `createReplicaRunner`. A page of 0.2 can't read an object with scopes: it
   is asked to reload for the new schema version.
11. **Optional: `reachable`**, in what you give `SyncHub`: whether your server answers.
   Without it, five seconds after your server goes down lists are empty and new writes
   fail, as in 0.2. With it the replica goes on as if offline
   ([how](recovery.md)). When it throws, that is a no:

   ```ts
   reachable: async ({ kind, name }, origin, fetcher = fetch) => {
     // Any answer of your own server will do, a refusal too.
     const response = await fetcher(`${origin}/live/${kind}/${name}/snapshot`, { cache: "no-store", signal: AbortSignal.timeout(5_000) });
     return response.status < 500;
   },
   ```
12. **Optional: [the kit](kit.md)**, four new entries for Drizzle tables. A host with
   its own object needn't move to it.

### What behaves differently

You change nothing for these, unless you counted on the old way:

- **Your triggers and CHECKs on a device** work with instant writes only. They used
  to run over the server's rows too
  ([how your schema works there](schema-and-migrations.md#triggers-checks-and-generated-columns)).
- **`signOut()` rejects when your `beforeWipe` fails**, once the replicas are deleted.
  Catch it and go on signing out.
- **A write's ID has 1 to 200 characters.** `recordReceipt` refuses any other with
  `invalid_args`.
- **A mask that reads another table** has its rows fetched again when that table is
  written, if `dependsOn` names it
  ([what it costs](auth-and-visibility.md#masks-that-read-another-table)).
- **`tablesReachingRules` finds more**: tables whose triggers write a ruled one. Call it
  after your migrations ran.
- **One socket gets 20 whole answers in a row**, then one every two seconds
  (`SyncLimits.wholeAnswers`).
- **`watch` and `watchReplica` don't give an equal answer again.** If you took one as a
  sign that something changed, use `onChange`.

### From a copy of `examples/shared/`

That folder is gone, and [the kit](kit.md) does its job. If your application began
as a copy of it, you can keep the copy, with the changes above, or replace it:

| The copy | The kit |
| --- | --- |
| `define.ts`, `tokens.ts`, `protocol.ts`, `device.ts`, `tracking.ts` | `@rowtide/sync/drizzle`. `defineObject` has shorter forms; `defineSync` and `visibility` are still there. `text` and `flag` now describe an argument and no longer read one: write `args: { id: text(40) }`, and take the checked value as the method's second parameter. |
| `sync-object.ts`, `worker.ts`, `auth.ts` | `syncObject`, `syncWorker` or `routeSync`, `signedTokens` |
| `browser/hub.ts`, `holder.ts`, `tab.ts`, `names.ts`, `wire.ts` | `serveSync`, in one worker file |
| `browser/react.tsx` | `createClient` |
| `browser/session.ts` | nothing: keep it. `getToken` is its `token`, and `person` of `SyncProvider` the `userId` it names |
| `browser/shell.tsx` | nothing: it was the examples' page |

- Give `createClient` the same `app` you gave `appNames`. The files and locks then
  have the names they had, and saved replicas stay. The kit takes lowercase letters,
  digits and dashes, 41 at most. If yours has others, keep the copy, or lose the
  replicas and the writes that wait in them.
- A method that someone without a role calls, such as the one that makes the object,
  needs `anyone: true`. Without it the kit answers `forbidden`, and the compiler can't
  tell you.
- Migrations that ran are remembered in the same table, `_migrations`. Keep their
  tags.
- The socket's subprotocol is another, and `/api/<kind>/<name>/call` is now
  `/live/<kind>/<name>/call`. A page of the old build that is still open can't
  connect to the new object until it is reloaded, and nothing tells it to. It goes on
  over HTTP if your Worker also takes the old address: rewrite it to the new one and
  hand the request to `routeSync`.
- **Don't change the form of your tokens in the same deploy.** The copy's tokens have
  two parts, and `signedTokens` makes JWTs of three. An open page of the old build
  can't read a JWT, takes that for signed out, and deletes the person's replicas
  with the writes that wait in them. So keep your own `issueToken` and
  `verifyToken` at first. Call the second in `verify`: null for a token that isn't
  valid, `throw new Refusal("token_expired")` for one that ran out. Give your reader of
  tokens, which answers `{ userId, identity, exp }`, to both sides as `readToken`: in
  `hub` of `createClient`, and in the second argument of `serveSync`. Go over to
  `signedTokens` once no old page is open. It needs a secret of 16 characters or more.

## Names

Every public name now says "replica" where it said "copy". The names on the
left are gone; there are no aliases.

Some names have left the package, since only Rowtide itself used them: the
steps that build and upgrade a replica's file (`createCopy`, `upgradeCopy`,
`rebuildCopy`, `readHeader`, `installUndoLog`, `installSavedWrites` and what
goes with them), `deviceStorage`, `copyWrite`, `askHubToSignOut`, four waits of
the link, and in `/cloudflare` `changedScopes`, `loggedVersions`,
`appliedReceipts`, `countChangedRows` and `logSize`. What `/browser` repeated from
`/core` is in `/core` alone. [Public names](api.md) lists all that is left.

| 0.2 | 0.3 | Entry |
|---|---|---|
| `CopyMethods` | `ReplicaMethods` | core |
| `CopyOutcome` | `ReplicaOutcome` | core |
| `CopyQueryAttempt` | `ReplicaQueryAttempt` | core |
| `CopyRunInput` | `ReplicaRunInput` | core |
| `CopyRunner` | `ReplicaRunner` | core |
| `CopyRunResult` | `ReplicaRunResult` | core |
| `CopyStorage` | `ReplicaStorage` | core |
| `CopyVerdict` | `ReplicaVerdict` | core |
| `CopyWriteAttempt` | `ReplicaWriteAttempt` | core |
| `CopyWriteInput` | `ReplicaWriteInput` | core |
| `CopyWriteResult` | `ReplicaWriteResult` | core |
| `createCopyRunner` | `createReplicaRunner` | core |
| `SYNC_COPY_FORMAT` | `SYNC_REPLICA_FORMAT` | core |
| `syncCopySchema` | `syncReplicaSchema` | core |
| `COPY_FORMAT` | `REPLICA_FORMAT` | browser |
| `CopyAnswer` | `ReplicaAnswer` | browser |
| `CopyArgs` | `ReplicaArgs` | browser |
| `CopyChange` | `ReplicaChange` | browser |
| `CopyClosedError` | `ReplicaClosedError` | browser |
| `CopyFiles` | `ReplicaFiles` | browser |
| `CopyGoneError` | `ReplicaGoneError` | browser |
| `CopyHeader` | `ReplicaHeader` | browser |
| `CopyHolder` | `ReplicaHolder` | browser |
| `CopyHolder.wipeCopy` | `ReplicaHolder.wipeReplica` | browser |
| `CopyInspection` | `ReplicaInspection` | browser |
| `CopyLocation` | `ReplicaLocation` | browser |
| `CopyMigrationError` | `ReplicaMigrationError` | browser |
| `CopyMode` | `ReplicaMode` | browser |
| `copyPath` | `replicaPath` | browser |
| `CopyPhase` | `ReplicaPhase` | browser |
| `CopyQueryArgs` | `ReplicaQueryArgs` | browser |
| `CopySnapshot` | `SyncSnapshot` | core |
| `CopyState` | `ReplicaState` | browser |
| `CopyStatus` | `ReplicaStatus` | browser |
| `CopyStep` | `ReplicaStep` | browser |
| `SignOuts.removeCopyFolder` | `SignOuts.removeReplicaFolder` | browser |
| `SignOuts.signOutDeviceCopies` | `SignOuts.signOutReplicas` | browser |
| `CopyStore` | `ReplicaStore` | browser |
| `CopyStore.openCopy` | `ReplicaStore.openReplica` | browser |
| `CopyStore.wipeCopy` | `ReplicaStore.wipeReplica` | browser |
| `CopyStoreConfig` | `ReplicaStoreConfig` | browser |
| `CopyStoreOptions` | `ReplicaStoreOptions` | browser |
| `CopyTableError` | `ReplicaTableError` | browser |
| `CopyWrites` | `ReplicaWrites` | browser |
| `DeviceCopy` | `Replica` | browser |
| `DeviceCopyHandle` | `ReplicaHandle` | browser |
| `DeviceCopyOptions` | `ReplicaOptions` | browser |
| `holdCopies` | `holdReplicas` | browser |
| `LinkHost.wipeCopy` | `LinkHost.wipeReplica` | browser |
| `OpenCopyInput` | `OpenReplicaInput` | browser |
| `OpenedCopy` | `OpenedReplica` | browser |
| `PendingWrites.forCopy` | `PendingWrites.forReplica` | browser |
| `watchCopy` | `watchReplica` | browser |
| `WipeCopyArgs` | `WipeReplicaArgs` | browser |
| `CopyInboxItem` | `ReplicaInboxItem` | core |
| `CopyMigrations` | `ReplicaMigrations` | core |
| `CopyObject` | `ReplicaObject` | core |
| `CopyWrite` | `ReplicaWrite` | core |
| `CopyReader` | `ReplicaReader` | react |
| `copyReader` | `replicaReader` | react |
| `useCopyQuery` | `useReplicaQuery` | react |
| `useCopyStatus` | `useReplicaStatus` | react |
| `useCopyWrite` | `useReplicaWrite` | react |

The same words changed in the messages between tabs, hub and holder (the
opening step `copy-opened` is `replica-opened`). Raise the transport version
you give the hub and the tabs, as for any change to those messages.
