import {
  noChannels,
  objectPath,
  sameOriginUrl,
  signOuts,
  socketUrl,
  SyncHub,
  type ReplicaLocation,
  type HubDeps,
  type LinkKeepalive,
  type LinkWire,
  type OpenSocket,
  type SignOutConfig,
} from "../../src/browser/index.ts";

/**
 * What the harness's page, shared worker and SQLite worker share: its names
 * in the browser, its socket and what its tokens say. Every name here is the
 * harness's own; `__HARNESS_TRANSPORT__` and `__HARNESS_BUILD__` are set by
 * the build (build.mjs), so two builds differ as two deploys would.
 */

declare const __HARNESS_TRANSPORT__: number;
declare const __HARNESS_BUILD__: string;

export const BUILD = __HARNESS_BUILD__;
export const TRANSPORT_VERSION = __HARNESS_TRANSPORT__;

const APP = "rowtide-harness";
const POOL = `${APP}-replicas`;

export const names = {
  sharedWorker: `${APP}-sync`,
  sqliteWorker: `${APP}-sync-sqlite`,
  // Every build uses the same holder lock, replica location and sign-out keys.
  holderLock: `${APP}-sync-holder`,
  tabLockPrefix: `${APP}-sync-tab-`,
  hubLockPrefix: `${APP}-sync-hub-`,
  fallbackChannel: `${APP}-sync-fallback`,
  location: { poolName: POOL, root: "/replicas/", suffix: ".sqlite3" } satisfies ReplicaLocation,
  /** The SAH pool keeps its files in a folder named `.` and the pool's name. */
  poolDirectory: `.${POOL}`,
};

export const signOutConfig: SignOutConfig = {
  recordKey: `${APP}:sign-outs`,
  personKey: `${APP}:person`,
  poolDirectory: names.poolDirectory,
  fallbackChannel: names.fallbackChannel,
};

export const makeSignOuts = () => signOuts(signOutConfig);

/** The caller a replica's methods run as. */
export type Caller = { user: string };

export type Claims = { sub: string; exp: number; viewAs?: boolean };

const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An unsigned token: the harness's server reads it, nothing verifies it. */
export const harnessToken = (claims: Claims) => `${encode({ alg: "none" })}.${encode(claims)}.unsigned`;

export function readClaims(token: string): Claims | null {
  try {
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Claims>;
    return typeof claims.sub === "string" && typeof claims.exp === "number" ? (claims as Claims) : null;
  } catch {
    return null;
  }
}

const SOCKET_PROTOCOL = "rowtide-harness.v1";
const TOKEN_PREFIX = "bearer.";

const openSocket: OpenSocket = (url, protocols, handlers) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, protocols);
    let opened = false;
    const timer = setTimeout(() => {
      reject(new Error("The socket didn't open in time."));
      socket.close();
    }, 10_000);
    socket.addEventListener("open", () => {
      opened = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") handlers.message(event.data);
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timer);
      if (opened) handlers.close(event.code, event.reason);
      else reject(new Error(`The socket closed before it opened (${event.code}).`));
    });
  });

function keepalive(ping: () => void, dead: () => void): LinkKeepalive {
  let heardAt = Date.now();
  let waiting: ReturnType<typeof setTimeout> | null = null;
  const ask = () => {
    if (waiting) return;
    ping();
    waiting = setTimeout(() => {
      stop();
      dead();
    }, 5_000);
  };
  const interval = setInterval(ask, 30_000);
  const stop = () => {
    clearInterval(interval);
    if (waiting) clearTimeout(waiting);
    waiting = null;
  };
  return {
    heard() {
      heardAt = Date.now();
      if (waiting) clearTimeout(waiting);
      waiting = null;
    },
    probe() {
      if (Date.now() - heardAt >= 5_000) ask();
    },
    stop,
  };
}

const expiryOf = (token: string) => {
  const claims = readClaims(token);
  return claims ? claims.exp * 1000 : null;
};

export const wire: LinkWire = {
  openSocket,
  protocols: (token) => [SOCKET_PROTOCOL, `${TOKEN_PREFIX}${token}`],
  ping: "ping",
  pong: "pong",
  keepalive,
  close: { noKeepalive: 4000, tokenExpired: 4001, otherPerson: 4003 },
  expiryOf,
  refreshBeforeExpiryMs: 60_000,
  refreshAtLeastAfterMs: 30_000,
};

/** The harness's hub, in its shared worker or, without one, in the holding tab. */
export function createHub(deps: Omit<HubDeps<Caller>, "app">): SyncHub<Caller> {
  return new SyncHub<Caller>({
    ...deps,
    app: {
      transportVersion: TRANSPORT_VERSION,
      hubLockPrefix: names.hubLockPrefix,
      tabLockPrefix: names.tabLockPrefix,
      wire,
      channels: () => noChannels,
      socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
      snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
      tokenClock: { now: Date.now, expiryOf },
      tokenFacts: (token) => {
        const claims = readClaims(token);
        return { person: claims?.sub ?? null, viewAs: claims?.viewAs === true };
      },
      callerOf: (token, person) => {
        const claims = readClaims(token);
        return claims?.sub === person ? { user: person } : null;
      },
    },
  });
}
