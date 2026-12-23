import { signOuts, startDeviceSync, SyncHub, TokenSource, type DeviceSync, type DeviceSyncOptions, type HubApp, type HubDeps } from "../../browser/index.js";
import type { SyncIdentity } from "../../core/index.js";
import { readJwt, type Caller } from "../caller.js";
import type { AppNames } from "./names.js";
import { onWake } from "./wake.js";
import { expiryOf, type ReadToken } from "./wire.js";

/**
 * Makes the application's worker file, as each of the kit's two workers. The
 * file is named in the application, as `new URL(…, import.meta.url)`, so its
 * bundler emits it. Pass the name on: it says which worker it is.
 */
export type Workers = { shared(name: string): SharedWorker; sqlite(name: string): Worker };

/** Deletes the person's replicas when no sync runs in this tab to do it. */
export const deleteReplicas = async (names: AppNames, person: string): Promise<void> => void (await signOuts(names.signOut).signOutReplicas(person, null));

/** The person last seen on this device, whose replicas may be here. */
export function lastPerson(names: AppNames): string | null {
  try {
    return localStorage.getItem(names.signOut.personKey);
  } catch {
    return null; // Storage is closed to this page: nothing was saved.
  }
}

/** Starts sync in this tab for the person signed in. `hubApp` makes the kit's `app`. */
export function startSync<C extends SyncIdentity = Caller>(
  names: AppNames,
  workers: Workers,
  options: DeviceSyncOptions,
  app: HubApp<C>,
  network?: Pick<HubDeps<C>, "openSocket" | "fetch" | "online">,
): DeviceSync {
  return startDeviceSync(options, {
    transportVersion: names.transportVersion,
    tabLockPrefix: names.tabLockPrefix,
    holderLock: names.holderLock,
    fallbackChannel: names.fallbackChannel,
    createSharedWorker: () => workers.shared(names.sharedWorker),
    createSqliteWorker: () => workers.sqlite(names.sqliteWorker),
    // Where a browser has no `SharedWorker`, the holding tab runs the hub itself.
    createHub: () => new SyncHub<C>({ origin: location.origin, locks: null, fetch: (input, init) => fetch(input, init), ...network, app }),
    onWake,
    signOuts: signOuts(names.signOut),
  });
}

/** The host's tokens, each asked for once and kept until it is about to run out. */
export const tokenSource = (getToken: DeviceSyncOptions["getToken"], readToken: ReadToken = readJwt): TokenSource =>
  new TokenSource((forceRefresh) => getToken({ forceRefresh }), { now: Date.now, expiryOf: expiryOf(readToken) });
