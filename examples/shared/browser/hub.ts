import { noChannels, objectPath, sameOriginUrl, socketUrl, SyncHub, type HubApp, type HubDeps } from "@rowtide/sync/browser";
import { callerOf, readToken, type Caller } from "../tokens";
import type { AppNames } from "./names";
import { tokenExpiry, wire } from "./wire";

/**
 * The hub: one per origin, in the shared worker, or in the holding tab
 * where a browser has no `SharedWorker`. It keeps one socket per object for
 * every tab. This file tells Rowtide's hub the application's names, its
 * socket, where an object lives and what a token says.
 */
export function createHub(names: AppNames, deps: Omit<HubDeps<Caller>, "app">): SyncHub<Caller> {
  const app: HubApp<Caller> = {
    transportVersion: names.transportVersion,
    hubLockPrefix: names.hubLockPrefix,
    tabLockPrefix: names.tabLockPrefix,
    wire,
    // The examples send nothing of their own over a link's socket.
    channels: () => noChannels,
    socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
    // A token goes only to this origin.
    snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
    tokenClock: { now: Date.now, expiryOf: tokenExpiry },
    tokenFacts: (token) => ({ person: readToken(token)?.sub ?? null, viewAs: false }),
    callerOf: (token, person) => {
      const payload = readToken(token);
      return payload?.sub === person ? callerOf(payload) : null;
    },
  };
  return new SyncHub<Caller>({ ...deps, app });
}

/** The shared worker's whole body: `serveHub(self, names)`. */
export function serveHub(scope: unknown, names: AppNames) {
  const worker = scope as { onconnect: ((event: MessageEvent) => void) | null; location: { origin: string } };
  const hub = createHub(names, { origin: worker.location.origin, locks: navigator.locks ?? null, fetch: (input, init) => fetch(input, init) });
  worker.onconnect = (event) => {
    const port = event.ports[0];
    if (port) hub.connect(port);
  };
}
