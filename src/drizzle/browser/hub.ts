import { noChannels, objectPath, sameOriginUrl, socketUrl, type HubApp, type HubDeps } from "../../browser/index.js";
import { readJwt, type Caller } from "../caller.js";
import type { AppNames } from "./names.js";
import { expiryOf, kitWire, type ReadToken } from "./wire.js";

export type HubOptions = {
  /** Reads a token that is no JWT. It must give the caller the server's `verify` gives. */
  readToken?: ReadToken;
  savedWrites?: HubApp<Caller>["savedWrites"];
  offlineMs?: number;
  maxWriteBytes?: number;
  /** Stands between the hub and the network: for a page's own "work offline" switch, or a test. `online` false tells replicas that silence is expected. */
  network?: HubNetwork;
};

export type HubNetwork = Pick<HubDeps<Caller>, "openSocket" | "fetch" | "online">;

const ANSWER_WITHIN_MS = 5_000;

/** Whether the kit's Worker is there: it refuses a request without a token, in JSON, and wakes no object for it. A captive portal or a proxy's error page answers otherwise. */
const serverAnswers: NonNullable<HubApp<Caller>["reachable"]> = async (object, origin, fetcher = fetch) => {
  const response = await fetcher(`${origin}${objectPath(object)}/snapshot`, { cache: "no-store", signal: AbortSignal.timeout(ANSWER_WITHIN_MS) });
  return response.status < 500 && (response.headers.get("content-type") ?? "").includes("application/json");
};

/**
 * What the kit tells Rowtide's hub: the application's names, its socket,
 * where an object lives and what a token says. A host with one part of its
 * own (`channels`, say) spreads this, replaces that part, and gives the
 * result to `serveHub` and `startSync`.
 */
export function hubApp(names: AppNames, { readToken = readJwt, savedWrites, offlineMs, maxWriteBytes }: HubOptions = {}): HubApp<Caller> {
  return {
    transportVersion: names.transportVersion,
    hubLockPrefix: names.hubLockPrefix,
    tabLockPrefix: names.tabLockPrefix,
    wire: kitWire(readToken),
    channels: () => noChannels,
    socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
    reachable: serverAnswers,
    // A token goes only to this origin.
    snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
    tokenClock: { now: Date.now, expiryOf: expiryOf(readToken) },
    tokenFacts: (token) => ({ person: readToken(token)?.userId ?? null, viewAs: false }),
    callerOf: (token, person) => {
      const caller = readToken(token);
      return caller?.userId === person ? caller : null;
    },
    ...(savedWrites ? { savedWrites } : {}),
    ...(offlineMs !== undefined ? { offlineMs } : {}),
    ...(maxWriteBytes !== undefined ? { maxWriteBytes } : {}),
  };
}
