# Public names

Every name the package exports, by entry. Nothing else is public: the
package's `exports` allow no deep import, and
[a test](../test/names.test.mjs) keeps this page and the code the same.

Each entry has two groups:

- **Kept.** From 1.0 on, a change that breaks one of these needs a new major
  version. That covers its arguments, its answer and what the guides say it
  does.
- **Engine parts.** The pieces the kept ones are made of. They are exported
  because another entry uses them, or for someone building another host,
  test or tool on them. They may change in a minor version, and the
  [changelog](../CHANGELOG.md) says so when they do.

A field may be added to an answer, and an optional one to an argument, at any
time. The messages between a device and an object, and the files on a device,
follow [rules of their own](protocol.md#changing-any-of-this).

Three entries are outside the promise until they have been used more:
`@rowtide/sync/tanstack-db`, since TanStack DB is a release candidate, and
`@rowtide/sync/inspector` and `@rowtide/sync/testing`, tools for development.

## `@rowtide/sync/core`

Rules, scopes, the schema version and the replica's side of methods. For both ends.

**Kept:**
`all`, `CATCH_UP_WINDOW_MS`, `Clock`, `compileVisibility`,
`createReplicaRunner`, `Json`, `MAX_MUTATION_ID_LENGTH`, `MAX_SCOPE_SIZE`, `MAX_SCOPES`,
`MAX_SYNC_ROW_IDS`, `MigrateWrite`, `NotLocalReason`, `NotSent`, `notSent`,
`on`, `OnDependency`, `own`, `OwnDependency`, `parseSyncClientMessage`,
`ReplicaInboxItem`, `ReplicaMethods`, `ReplicaMigrations`, `ReplicaObject`,
`ReplicaRunner`, `ReplicaStorage`, `ReplicaVerdict`, `ReplicaWrite`,
`RoleInput`, `RowId`, `RowsRead`, `RuleInput`, `SchemaReader`, `scope`,
`ScopeInput`, `scopeKey`, `ScopeOf`, `ScopeRef`, `SYNC_PROTOCOL`,
`SYNC_REPLICA_FORMAT`, `SyncCaller`, `syncCallerOf`, `SyncErrorCode`,
`SyncIdentity`, `SyncRefusal`, `syncReplicaSchema`, `syncSchemaVersion`,
`tablesDependingOn`, `VerifiedCaller`, `VersionedTable`, `WireError`,
`WriteOrigin`, `WriteOutcome`, `WriteSettled`.

**Engine parts:**
`acceptsPages`, `CheckMessage`, `Checksum`, `checksumOf`, `CompiledRole`,
`CompiledScope`, `CompiledTables`, `DeltaMessage`, `ErrorMessage`,
`FollowedMessage`, `isScope`, `isSyncSnapshot`, `migrationsIn`,
`MutationResult`, `ReplicaCheck`, `ReplicaOutcome`, `ReplicaQueryAttempt`,
`ReplicaRunInput`, `ReplicaRunResult`, `ReplicaWriteAttempt`,
`ReplicaWriteInput`, `ReplicaWriteResult`, `rowIdSql`, `RowsMessage`,
`scopeOf`, `ScopeRows`, `SNAPSHOT_PAGES`, `SnapshotLine`, `SnapshotTable`,
`SyncClientMessage`, `SyncMessage`, `SyncRows`, `SyncServerMessage`,
`SyncSnapshot`, `SyncTableChanges`, `TableChecksum`, `TableRule`,
`UnfollowedMessage`, `VisibleMessage`.

## `@rowtide/sync/browser`

Tab, hub and holder, for a host that doesn't use the kit.

**Kept:**
`ChangedRows`, `createSqliteLoader`, `DEFAULT_MAX_WRITE_BYTES`,
`DEFAULT_OFFLINE_MS`, `DEFAULT_SAVED_WAITING_WRITES`, `DeviceCode`,
`deviceCode`, `DeviceCodeLoaders`, `DeviceObjectSpec`, `DeviceSync`,
`DeviceSyncOptions`, `DeviceSyncState`, `DeviceSyncStatus`, `FedRows`, `Hold`,
`HOLDER_GONE`, `HOLDER_IMMEDIATE_OPS`, `HolderDeps`, `HoldOptions`,
`holdReplicas`, `HubApp`, `HubDeps`, `HubState`, `InstantWrite`,
`LateOutcome`, `LinkClientMessage`, `LinkInspection`, `LinkKeepalive`,
`LinkServerMessage`, `LinkSocket`, `LinkWire`, `MAX_ENDED_WRITES`,
`MAX_WAITING_MS`, `MAX_WAITING_WRITES`, `memoryFiles`, `MutMessage`,
`noChannels`, `NoMoreFilesError`, `objectPath`, `OpenReplica`, `OpenSocket`, `openStoreRetrying`,
`opfsFiles`, `REPLICA_FORMAT`, `ReplicaAnswer`, `ReplicaChange`,
`ReplicaClosedError`, `ReplicaFiles`, `ReplicaGoneError`, `ReplicaHandle`,
`ReplicaHolder`, `ReplicaInspection`, `ReplicaLocation`,
`ReplicaMigrationError`, `ReplicaMode`, `ReplicaPhase`, `ReplicaPoint`,
`ReplicaStatus`, `ReplicaStep`, `ReplicaStore`, `ReplicaStoreConfig`,
`ReplicaStoreOptions`, `ReplicaTableError`, `REUSE_TOKEN_WHILE_LEFT_MS`,
`RowsFeed`, `RpcError`, `RpcHandler`, `RpcPort`, `sameOriginUrl`,
`savedOrMemoryFiles`, `ScopeHandle`, `ScopeState`, `serveRpc`,
`SignOutConfig`, `SignOuts`, `signOuts`, `SocketChannels`, `SocketHandlers`,
`socketUrl`, `startDeviceSync`, `SyncDiagnostic`, `SyncHub`, `TabApp`,
`TabHub`, `TabInspection`, `TableRows`, `TabWrites`, `TokenAsk`,
`TokenClock`, `TokenSource`, `UnconfirmedWrite`, `UndoConflictError`,
`WaitingWrite`, `WatchedQuery`, `watchReplica`, `WriteAnswer`, `WriteEnding`,
`WriteLimits`, `WriteMade`, `WriteNotLocalReason`.

**Engine parts:**
`Backoff`, `BEHIND_READS_MS`, `CaughtUp`, `CheckMismatch`, `CheckResult`,
`DeltaResult`, `DeviceSqlCursor`, `DeviceSqlIterator`, `DeviceSqlStorage`,
`DeviceSqlValue`, `digest`, `DrainArgs`, `DrainResult`, `DroppedWrites`,
`FIRST_RETRY_MS`, `ForgetArgs`, `HOLDER_STALL_MS`, `HolderDrainResult`,
`HolderHandle`, `HolderWriteResult`, `HubMessage`, `IDLE_CLOSE_MS`,
`LAST_RETRY_MS`, `LinkCounters`, `LinkHost`, `LinkWrites`, `LinkWritesHost`,
`MadeWrite`, `OBJECT_ONLY`, `objectKey`, `ObjectLink`, `OpenArgs`,
`OpenedReplica`, `OpenReplicaInput`, `PendingWrite`, `PendingWrites`,
`personFolder`, `quote`, `RememberArgs`, `ReplaceOptions`, `ReplaceResult`,
`Replica`, `ReplicaArgs`, `ReplicaHeader`, `ReplicaOptions`, `replicaPath`,
`ReplicaQueryArgs`, `ReplicaState`, `ReplicaWrites`, `RowsAnswer`, `RowsArgs`,
`RowsAsked`, `RpcClient`, `SAVED_STORE_RETRIES_MS`, `SavedWrites`,
`SCHEMA_RETRY_MS`, `ScopeResult`, `SessionHint`, `SnapshotEnd`,
`SnapshotOutcome`, `SnapshotResult`, `SnapshotStart`, `StopReason`,
`TableShape`, `TabMessage`, `TabWrite`, `TokenRefresh`, `TokenRefreshHost`,
`UndoLog`, `UseScopesArgs`, `VisibleResult`, `WatchSource`, `WipePersonArgs`,
`WipeReplicaArgs`, `WriteArgs`, `WritesMessage`.

## `@rowtide/sync/cloudflare`

The object's side, for a host that doesn't use the kit.

**Kept:**
`APPLIED_WINDOW_MS`, `createSyncTables`, `explainRow`, `MIN_SYNC_PROTOCOL`,
`nextPruneDelay`, `Parts`, `PRUNE_INTERVAL_MS`, `pruneChanges`,
`raiseVersion`, `readReceipt`, `readSnapshot`, `RECEIPT_KEEP_MS`,
`reconcileTriggers`, `recordReceipt`, `restartVersions`, `RowCheck`,
`RowExplanation`, `snapshotStream`, `SocketSync`, `SocketSyncHost`,
`SocketSyncState`, `SqlBuilder`, `storageRefuses`, `SyncCounters`, `SyncLimits`, `SyncReply`,
`SyncSource`, `syncState`, `VisibleIds`, `visibleIds`, `VisibleRows`,
`visibleRows`, `writeOfAnotherLife`, `writeTooOld`.

**Engine parts:**
`ChangedRows`, `changedRows`, `LIFE_SQL`, `LoggedRules`, `logReaches`,
`MAX_CATCH_UP_ROWS`, `MAX_DELTA_ROWS`, `MAX_DELTA_SIZE`, `objectLife`,
`PAGE_SIZE`, `PartFilter`, `PRUNE_ROWS_PER_RUN`, `ranges`, `RowFilter`,
`snapshotLines`, `SnapshotPages`, `split`, `splitList`, `SYNC_TABLES_SQL`,
`tablesReachingRules`, `triggerName`, `triggerStatements`,
`UnsentMessageError`, `VisibilityRules`, `visibleTable`, `writesRuledTable`.

## `@rowtide/sync/react`

Hooks over a `DeviceSync`.

**Kept:**
`LateOutcomeSource`, `REACHED_TIMEOUT_MS`, `ReplicaReader`, `replicaReader`,
`TypedAnswer`, `useHeldTooLong`, `useLateOutcomes`, `useLeaveWarning`,
`useReplicaQuery`, `useReplicaStatus`, `useReplicaWrite`, `useScope`,
`useSyncState`.

## `@rowtide/sync/drizzle`

The kit: definitions both ends share.

**Kept:**
`all`, `ArgsInput`, `ArgsOf`, `Caller`, `CLOSE_NO_KEEPALIVE`,
`CLOSE_OTHER_PERSON`, `CLOSE_TOKEN_EXPIRED`, `CLOSE_TRY_LATER`, `Db`, `defineObject`,
`defineSync`, `drizzleSql`, `Field`, `flag`, `integer`, `isExpired`, `Method`,
`MethodContext`, `MethodKit`, `methodOf`, `Methods`, `Migration`,
`migrations`, `Mutation`, `notSent`, `ObjectDefinition`, `ObjectInput`,
`ObjectSpec`, `objectSpec`, `on`, `oneOf`, `optional`, `own`, `parseArgs`,
`PartCondition`, `PING`, `PONG`, `Query`, `readJwt`, `Refusal`, `refusalOf`,
`refusalText`, `RoleRows`, `RoleRule`, `RowCondition`, `RowsOf`, `rowsOf`,
`Rule`, `Schema`, `schemaVersionOf`, `scope`, `Scopes`, `SOCKET_PROTOCOL`,
`socketProtocols`, `StandardSchema`, `syncCallerFor`, `SyncRules`,
`TableKeys`, `text`, `TOKEN_PROTOCOL_PREFIX`, `tokenOf`, `Visibility`,
`visibility`, `wireError`.

**Engine parts:**
`AnyObject`, `deviceRunner`, `instantOf`, `replicaVerdict`, `rowsRead`,
`ruleTexts`, `StatementTables`, `tableNames`, `tablesIn`, `Tracked`,
`trackedStorage`, `withDependencies`.

## `@rowtide/sync/drizzle/browser`

The kit's worker and hub.

**Kept:**
`AppNames`, `appNames`, `browserSocket`, `deleteReplicas`, `expiryOf`,
`hubApp`, `HubNetwork`, `HubOptions`, `keepalive`, `lastPerson`,
`ObjectLoaders`, `onWake`, `ReadToken`, `RunnerLoaders`, `serveHolder`,
`serveHub`, `serveSync`, `startSync`, `tokenSource`, `Workers`.

## `@rowtide/sync/drizzle/cloudflare`

The kit's object and Worker.

**Kept:**
`Answer`, `answered`, `Bindings`, `Call`, `isLocal`, `migrate`, `refused`,
`Route`, `routeSync`, `rulesProblem`, `schemaProblem`, `SignedTokens`,
`signedTokens`, `SyncObject`, `syncObject`, `SyncObjectClass`,
`SyncObjectOptions`, `syncWorker`, `SyncWorkerOptions`, `Verify`.

## `@rowtide/sync/drizzle/react`

The kit's page.

**Kept:**
`Client`, `createClient`, `createSync`, `LiveAnswer`, `LiveReplica`,
`refusalText`, `Sync`, `SyncOptions`, `SyncStatus`, `WriteEnd`.

## `@rowtide/sync/tanstack-db`

The adapter for TanStack DB.

**May change:**
`ReplicaTables`, `replicaTables`, `TableCollection`, `TableOptions`,
`TableUnavailableError`.

## `@rowtide/sync/inspector`

The inspector's panel.

**May change:**
`Inspector`, `InspectorOptions`, `openInspector`.

## `@rowtide/sync/testing`

For [an application's browser tests](./testing.md), in Node.

**May change:**
`connectionTo`, `TestConnection`.
