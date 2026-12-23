import type { DeviceSync, DeviceSyncOptions, HolderDeps, ReplicaLocation } from "@rowtide/sync/browser";
import { type createSqliteLoader, openStoreRetrying, ReplicaStore, SAVED_STORE_RETRIES_MS } from "@rowtide/sync/browser";
import { useLeaveWarning, useSyncState } from "@rowtide/sync/react";
import { useEffect, useState } from "react";

/** docs/setup.md's browser code, for a host that starts sync itself. */

declare const getToken: DeviceSyncOptions["getToken"];

export function useSync(person: string | null): DeviceSync | null {
  // #region setup-use-sync
  const [sync, setSync] = useState<DeviceSync | null>(null);
  useEffect(() => {
    if (!person) return;
    let stopped = false;
    let started: DeviceSync | null = null;
    void import("./setup-tab").then(({ startSync }) => {
      if (stopped) return;
      started = startSync({ person, viewAs: false, getToken });
      setSync(started);
    });
    return () => {
      stopped = true;
      setSync(null);
      void started?.stop();
    };
  }, [person]);
  // #endregion setup-use-sync
  return sync;
}

export function LeaveWarning({ sync }: { sync: DeviceSync | null }) {
  // #region setup-leave-warning
  const state = useSyncState(sync);
  useLeaveWarning(state !== null && state.pendingWrites > 0 && !state.saved && state.lastTab);
  // #endregion setup-leave-warning
  return null;
}

export function storeOpener(location: ReplicaLocation, loadSqlite: ReturnType<typeof createSqliteLoader>): Pick<HolderDeps<unknown>, "openStore"> {
  const unusedMs = 30 * 24 * 60 * 60_000;
  return {
    // #region setup-open-store
    openStore: (mode) =>
      openStoreRetrying(mode, (options) => ReplicaStore.open(options, { location, loadSqlite, unusedMs }), SAVED_STORE_RETRIES_MS),
    // #endregion setup-open-store
  };
}
