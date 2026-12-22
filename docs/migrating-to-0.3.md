# Moving from 0.2 to 0.3

0.3 is the one breaking release before 1.0. This page lists what a host
changes. It grows until 0.3.0 is out.

## Names

Every public name now says "replica" where it said "copy". The names on the
left are gone; there are no aliases.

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
| `CopySnapshot` | `ReplicaSnapshot` | browser |
| `CopyState` | `ReplicaState` | browser |
| `CopyStatus` | `ReplicaStatus` | browser |
| `CopyStep` | `ReplicaStep` | browser |
| `CopyStore` | `ReplicaStore` | browser |
| `CopyStore.openCopy` | `ReplicaStore.openReplica` | browser |
| `CopyStore.wipeCopy` | `ReplicaStore.wipeReplica` | browser |
| `CopyStoreConfig` | `ReplicaStoreConfig` | browser |
| `CopyStoreOptions` | `ReplicaStoreOptions` | browser |
| `CopyTableError` | `ReplicaTableError` | browser |
| `copyWrite` | `replicaWrite` | browser |
| `CopyWrites` | `ReplicaWrites` | browser |
| `createCopy` | `createReplica` | browser |
| `DeviceCopy` | `Replica` | browser |
| `DeviceCopyHandle` | `ReplicaHandle` | browser |
| `DeviceCopyOptions` | `ReplicaOptions` | browser |
| `holdCopies` | `holdReplicas` | browser |
| `LinkHost.wipeCopy` | `LinkHost.wipeReplica` | browser |
| `OpenCopyInput` | `OpenReplicaInput` | browser |
| `OpenedCopy` | `OpenedReplica` | browser |
| `PendingWrites.forCopy` | `PendingWrites.forReplica` | browser |
| `upgradeCopy` | `upgradeReplica` | browser |
| `watchCopy` | `watchReplica` | browser |
| `WipeCopyArgs` | `WipeReplicaArgs` | browser |
| `CopyInboxItem` | `ReplicaInboxItem` | browser, core |
| `CopyMigrations` | `ReplicaMigrations` | browser, core |
| `CopyObject` | `ReplicaObject` | browser, core |
| `CopyWrite` | `ReplicaWrite` | browser, core |
| `CopyReader` | `ReplicaReader` | react |
| `copyReader` | `replicaReader` | react |
| `useCopyQuery` | `useReplicaQuery` | react |
| `useCopyStatus` | `useReplicaStatus` | react |
| `useCopyWrite` | `useReplicaWrite` | react |

The same words changed in the messages between tabs, hub and holder (the
opening step `copy-opened` is `replica-opened`). Raise the transport version
you give the hub and the tabs, as for any change to those messages.
