import { signOuts, startDeviceSync, type DeviceSync, type TabApp } from "@rowtide/sync/browser";
import { createHub } from "./hub";
import type { AppNames } from "./names";
import type { Session } from "./session";

/**
 * A tab's side of sync. `workers` creates the application's two worker
 * entry files: they are named in the application so its bundler emits them.
 * `shared` is given the schema versions of the page's device code, for the
 * worker's name: a deploy that only adds a migration leaves the worker's file
 * and URL as they were, and a hub follows one schema version of an object.
 */
export type Workers = { shared: (schemas: string) => SharedWorker; sqlite: () => Worker };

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
  schemas: string,
  session: Session,
  person: string,
  onProblem?: (object: string, message: string) => void,
): DeviceSync {
  const app: TabApp = {
    transportVersion: names.transportVersion,
    tabLockPrefix: names.tabLockPrefix,
    holderLock: names.holderLock,
    fallbackChannel: names.fallbackChannel,
    createSharedWorker: () => workers.shared(schemas),
    createSqliteWorker: workers.sqlite,
    // Where a browser has no `SharedWorker`, the holding tab runs the hub itself.
    createHub: () => createHub(names, { origin: location.origin, locks: null, fetch: (input, init) => fetch(input, init) }),
    onWake,
    signOuts: signOuts(names.signOut),
  };
  return startDeviceSync({ person, viewAs: false, getToken: (options) => session.token(options), onProblem }, app);
}
