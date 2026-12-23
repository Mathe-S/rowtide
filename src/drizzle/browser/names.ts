import type { ReplicaLocation, SignOutConfig } from "../../browser/index.js";

/**
 * The names one application holds in a browser: its Web Locks, its workers,
 * its storage pool and its `localStorage` keys. They are per origin, so two
 * applications on one origin need different ones. They stay the same in
 * every release: a replica under another name would be left behind.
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
};

/** Raised with every change to the messages between tabs and the hub (`src/browser/messages.ts`) that the release before can't read. */
export const TRANSPORT_VERSION = 1;

const APP = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function appNames(app: string): AppNames {
  if (!APP.test(app)) throw new Error(`An application's name is part of its files' and locks' names: "${app}" must be lowercase letters, digits and dashes`);
  const pool = `${app}-replicas`;
  const fallbackChannel = `${app}-sync-fallback`;
  return {
    transportVersion: TRANSPORT_VERSION,
    sharedWorker: `rowtide:hub:${app}`,
    sqliteWorker: `rowtide:replicas:${app}`,
    holderLock: `${app}-sync-holder`,
    tabLockPrefix: `${app}-sync-tab-`,
    hubLockPrefix: `${app}-sync-hub-`,
    fallbackChannel,
    location: { poolName: pool, root: "/replicas/", suffix: ".sqlite3" },
    // The SAH pool keeps its files in a folder named `.` and the pool's name.
    signOut: { recordKey: `${app}:sign-outs`, personKey: `${app}:person`, poolDirectory: `.${pool}`, fallbackChannel },
  };
}

/** What a worker is and for which application, from the name the kit gave it; null for another name. */
export function workerRole(name: string): { role: "hub" | "replicas"; app: string } | null {
  const [, role, app] = /^rowtide:(hub|replicas):(.+)$/.exec(name) ?? [];
  return role && app ? { role: role as "hub" | "replicas", app } : null;
}

/** Replicas unused for this long are deleted when a store opens. */
export const UNUSED_MS = 30 * 24 * 60 * 60_000;
