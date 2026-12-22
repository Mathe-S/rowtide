import { signOuts, startDeviceSync, type DeviceSync, type TabApp } from "@rowtide/sync/browser";
import { createHub } from "./hub";
import type { AppNames } from "./names";
import type { Session } from "./session";

/**
 * A tab's side of sync. `workers` creates the application's two worker
 * entry files: they are named in the application so its bundler emits them.
 */
export type Workers = { shared: () => SharedWorker; sqlite: () => Worker };

/** Calls `listener` when the tab is looked at again or the network is back. */
function onWake(listener: () => void): () => void {
  const visible = () => document.visibilityState === "visible" && listener();
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("online", listener);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("online", listener);
  };
}

/** Deletes the person's replicas when no sync runs in this tab to do it. */
export const deleteReplicas = (names: AppNames, person: string) => signOuts(names.signOut).signOutDeviceCopies(person, null);

export function startSync(
  names: AppNames,
  workers: Workers,
  session: Session,
  person: string,
  onProblem?: (object: string, message: string) => void,
): DeviceSync {
  const app: TabApp = {
    transportVersion: names.transportVersion,
    tabLockPrefix: names.tabLockPrefix,
    holderLock: names.holderLock,
    fallbackChannel: names.fallbackChannel,
    createSharedWorker: workers.shared,
    createSqliteWorker: workers.sqlite,
    // Where a browser has no `SharedWorker`, the holding tab runs the hub itself.
    createHub: () => createHub(names, { origin: location.origin, locks: null, fetch: (input, init) => fetch(input, init) }),
    onWake,
    signOuts: signOuts(names.signOut),
  };
  return startDeviceSync({ person, viewAs: false, getToken: (options) => session.token(options), onProblem }, app);
}
