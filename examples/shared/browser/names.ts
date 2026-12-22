import type { ReplicaLocation, SignOutConfig } from "@rowtide/sync/browser";

/**
 * The names one application holds in a browser: its Web Locks, its worker,
 * its storage pool and its `localStorage` keys. They are per origin, so two
 * applications on one origin need different ones. Bump `transportVersion`
 * when a build changes the messages between tabs and the hub.
 */
export type AppNames = {
  transportVersion: number;
  sharedWorker: string;
  sqliteWorker: string;
  holderLock: string;
  tabLockPrefix: string;
  hubLockPrefix: string;
  fallbackChannel: string;
  location: ReplicaLocation;
  signOut: SignOutConfig;
  tokenKey: string;
};

export function appNames(app: string): AppNames {
  const pool = `${app}-replicas`;
  const fallbackChannel = `${app}-sync-fallback`;
  return {
    transportVersion: 3,
    sharedWorker: `${app}-sync`,
    sqliteWorker: `${app}-sync-sqlite`,
    holderLock: `${app}-sync-holder`,
    tabLockPrefix: `${app}-sync-tab-`,
    hubLockPrefix: `${app}-sync-hub-`,
    fallbackChannel,
    location: { poolName: pool, root: "/replicas/", suffix: ".sqlite3" },
    // The SAH pool keeps its files in a folder named `.` and the pool's name.
    signOut: { recordKey: `${app}:sign-outs`, personKey: `${app}:person`, poolDirectory: `.${pool}`, fallbackChannel },
    tokenKey: `${app}:token`,
  };
}

/** Replicas unused for this long are deleted when a store opens. */
export const UNUSED_MS = 30 * 24 * 60 * 60_000;
