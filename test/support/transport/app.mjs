import { createReplicaRunner, scope } from "../../../src/core/index.ts";
import { objectPath, sameOriginUrl, signOuts, socketUrl, SyncHub } from "../../../src/browser/index.ts";
import { migrations, SCHEMA } from "../replicas.mjs";

// A host application for the transport tests, as small as Rowtide lets one
// be: its names, its socket protocol (ping text, close codes, the token in a
// subprotocol), unsigned tokens whose payload the hub reads, a stand-in for
// the application's own channels on a link's socket, and device code over
// the cards fixture (test/support/replicas.mjs).

export const TRANSPORT_VERSION = 4;
export const TAB_LOCK_PREFIX = "test-sync-tab:";
export const HUB_LOCK_PREFIX = "test-sync-hub:";
export const HOLDER_LOCK = "test-sync-holder";
export const FALLBACK_CHANNEL = "test-sync";
export const LOCATION = { poolName: "test-replicas", root: "/replicas/", suffix: ".sqlite3" };

export const SOCKET_PROTOCOL = "test-sync.v1";
export const TOKEN_PROTOCOL_PREFIX = "token.";
export const PING = "ping";
export const PONG = "pong";
export const CLOSE_NO_KEEPALIVE = 4000;
export const CLOSE_TOKEN_EXPIRED = 4001;
export const CLOSE_OTHER_PERSON = 4003;
export const CLOSE_TRY_LATER = 4004;
/** The object's message ID rule: what a channel's IDs must still meet once prefixed. */
export const MESSAGE_ID = /^[\w-]{1,64}$/;

// ---- Tokens -------------------------------------------------------------------

const toBase64Url = (text) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromBase64Url = (text) => atob(text.replaceAll("-", "+").replaceAll("_", "/"));

/**
 * An unsigned token: `<payload>.sig`, the payload JSON `{ sub, exp, view? }`
 * (`exp` in seconds). `view` marks a read-only view of another person's
 * data. Nothing here verifies it: a device only chooses local state by it.
 */
export function fakeToken(claims) {
  return `${toBase64Url(JSON.stringify(claims))}.sig`;
}

/** The payload, or null when it can't be read. */
export function readToken(token) {
  try {
    const payload = JSON.parse(fromBase64Url(token.split(".")[0] ?? ""));
    return payload && typeof payload.sub === "string" && typeof payload.exp === "number" ? payload : null;
  } catch {
    return null;
  }
}

export const tokenExpiry = (token) => {
  const payload = readToken(token);
  return payload ? payload.exp * 1000 : null;
};

export const tokenFacts = (token) => {
  const payload = readToken(token);
  return { person: payload?.sub ?? null, viewAs: payload ? payload.view !== undefined : false };
};

export const callerOf = (token, person) => {
  const payload = readToken(token);
  if (payload?.sub !== person) return null;
  return { userId: payload.sub, identity: `test|${payload.sub}`, exp: payload.exp, view: payload.view !== undefined };
};

// ---- The socket's keepalive -------------------------------------------------------

export const KEEPALIVE_MS = 30_000;
/** How long a probed socket has to answer. */
export const PROBE_MS = 5_000;

/** A ping every `KEEPALIVE_MS`; nothing heard since the last one means dead. `probe` asks now, with `PROBE_MS` to answer. */
function keepalive(ping, dead) {
  let unanswered = false;
  let probe = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(interval);
    clearTimeout(probe);
    probe = null;
  };
  const end = () => {
    if (stopped) return;
    stop();
    dead();
  };
  const send = () => {
    unanswered = true;
    try {
      ping();
    } catch {
      // The close handler finds it.
    }
  };
  const interval = setInterval(() => {
    if (probe) return;
    if (unanswered) return end();
    send();
  }, KEEPALIVE_MS);
  return {
    heard() {
      unanswered = false;
      clearTimeout(probe);
      probe = null;
    },
    probe() {
      if (stopped || probe) return;
      send();
      probe = setTimeout(end, PROBE_MS);
    },
    stop,
  };
}

export const wire = {
  openSocket: async () => {
    throw new Error("The tests open sockets through the hub's `openSocket`.");
  },
  protocols: (token) => [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`],
  ping: PING,
  pong: PONG,
  keepalive,
  close: { noKeepalive: CLOSE_NO_KEEPALIVE, otherPerson: CLOSE_OTHER_PERSON, tokenExpired: CLOSE_TOKEN_EXPIRED, tryLater: CLOSE_TRY_LATER },
  expiryOf: tokenExpiry,
  refreshBeforeExpiryMs: 60_000,
  refreshAtLeastAfterMs: 1_000,
};

// ---- The application's channels on a link's socket -------------------------------------

/**
 * A stand-in for an application's own traffic on a link's socket: each
 * channel's message IDs go out prefixed with the channel's number, so the
 * answers can find their way back, and a channel that closes takes its
 * subscriptions with it (`unsub`). Nothing else: no pings answered, no
 * merging of what two tabs ask for.
 */
export function testChannels(tell) {
  const open = new Map();
  let next = 1;
  const key = (tab, channel) => `${tab}\u0000${channel}`;
  const remove = (tab, channel) => {
    const entry = open.get(key(tab, channel));
    if (!entry) return [];
    open.delete(key(tab, channel));
    return [...entry.subs].map((id) => JSON.stringify({ t: "unsub", id }));
  };
  return {
    add(tab, channel, socketOpen) {
      open.set(key(tab, channel), { tab, channel, prefix: `c${next++}-`, subs: new Set() });
      if (socketOpen) tell(tab, { t: "live-opened", channel });
    },
    socketOpened() {
      for (const entry of open.values()) tell(entry.tab, { t: "live-opened", channel: entry.channel });
    },
    outgoing(tab, channel, data) {
      const entry = open.get(key(tab, channel));
      if (!entry) return null;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return null;
      }
      // The link carries the socket's token and sync: a channel's own go nowhere.
      if (message.t === "auth" || message.t === "sync") return null;
      if (typeof message.id !== "string") return data;
      const id = `${entry.prefix}${message.id}`;
      if (message.t === "sub") entry.subs.add(id);
      if (message.t === "unsub") entry.subs.delete(id);
      return JSON.stringify({ ...message, id });
    },
    fromSync: () => undefined,
    incoming(message) {
      if (typeof message.id !== "string") return false;
      for (const entry of open.values()) {
        if (!message.id.startsWith(entry.prefix)) continue;
        tell(entry.tab, { t: "live-message", channel: entry.channel, data: JSON.stringify({ ...message, id: message.id.slice(entry.prefix.length) }) });
        return true;
      }
      return false;
    },
    remove,
    removeTab(tab) {
      return [...open.values()].filter((entry) => entry.tab === tab).flatMap((entry) => remove(tab, entry.channel));
    },
    closeAll(code, reason) {
      for (const entry of [...open.values()]) tell(entry.tab, { t: "live-closed", channel: entry.channel, code, reason });
      open.clear();
    },
  };
}

// ---- The hub and the tab ------------------------------------------------------------

export const hubApp = {
  transportVersion: TRANSPORT_VERSION,
  hubLockPrefix: HUB_LOCK_PREFIX,
  tabLockPrefix: TAB_LOCK_PREFIX,
  wire,
  channels: testChannels,
  socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
  snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
  tokenClock: { now: () => Date.now(), expiryOf: tokenExpiry },
  tokenFacts,
  callerOf,
};

/** The hub with the test application; `deps` as `HubDeps` without `app`, `app` to change part of it, and `Hub` for another build's. */
export function createHub({ app, Hub = SyncHub, ...deps }) {
  return new Hub({ ...deps, app: { ...hubApp, ...app } });
}

export const testSignOuts = signOuts({ recordKey: "test:sign-outs", personKey: "test:person", poolDirectory: `.${LOCATION.poolName}`, fallbackChannel: FALLBACK_CHANNEL });

/** What a tab's `startDeviceSync` is given; the workers come from the test's options. */
export const tabApp = (createHub) => ({
  transportVersion: TRANSPORT_VERSION,
  tabLockPrefix: TAB_LOCK_PREFIX,
  holderLock: HOLDER_LOCK,
  fallbackChannel: FALLBACK_CHANNEL,
  createSharedWorker: () => {
    throw new Error("The tests hand each tab its shared worker.");
  },
  createSqliteWorker: () => {
    throw new Error("The tests' tabs don't start SQLite workers.");
  },
  createHub,
  onWake: () => () => undefined,
  signOuts: testSignOuts,
});

// ---- Device code over the cards fixture ------------------------------------------------

export const KIND = "board";

class Refusal extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_TABLES = { editor: ["cards", "card_tags", "card_comments"], reader: ["cards", "card_tags"] };

const attempt = (run) => {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
};
const rows = (sql, query, ...bindings) => sql.exec(query, ...bindings).toArray();
const myCards = (sql, caller) => rows(sql, "SELECT id, body FROM cards WHERE owner = ? ORDER BY id", caller?.userId ?? null);
const text = (value) => {
  const body = typeof value === "string" ? value.trim() : "";
  if (!body || body.length > 200) throw new Refusal("invalid_args");
  return body;
};

const queries = {
  "cards.mine": { tables: ["cards"], run: (sql, { caller }) => myCards(sql, caller) },
  "cards.count": { tables: ["cards"], run: (sql) => rows(sql, "SELECT count(*) AS n FROM cards")[0].n },
  "cards.get": { tables: ["cards"], rows: ({ args }) => ({ cards: [{ id: [args?.id ?? null] }] }), run: (sql, { args }) => rows(sql, "SELECT id, body FROM cards WHERE id = ?", args?.id ?? null)[0] ?? null },
  // `notes` is never sent to a replica.
  "cards.withNotes": { tables: ["cards", "notes"], run: (sql, { caller }) => ({ cards: myCards(sql, caller), notes: 0 }) },
};

/** Each takes its new row's ID from the arguments and nothing timed but `now`, and refuses before it writes. */
const mutations = {
  "cards.create": {
    read: ["cards"],
    written: ["cards"],
    run(sql, { args, caller, now }) {
      const body = text(args?.body);
      if (typeof args?.id !== "string" || !UUID.test(args.id)) throw new Refusal("invalid_args");
      if (rows(sql, "SELECT id FROM cards WHERE id = ?", args.id).length) throw new Refusal("conflict");
      sql.exec("INSERT INTO cards (id, owner, body) VALUES (?, ?, ?)", args.id, caller.userId, body);
      return { id: args.id, createdAt: now };
    },
  },
  "cards.setBody": {
    read: ["cards"],
    written: ["cards"],
    run(sql, { args, caller, now }) {
      const body = text(args?.body);
      const [card] = rows(sql, "SELECT owner FROM cards WHERE id = ?", args?.id ?? null);
      if (!card) throw new Refusal("not_found", "Card not found.");
      if (card.owner !== caller?.userId) throw new Refusal("forbidden", "That card isn't yours.");
      sql.exec("UPDATE cards SET body = ? WHERE id = ?", body, args.id);
      return { id: args.id, body, changedAt: now };
    },
  },
  // Only an editor's replica has a rule for `card_comments`.
  "comments.write": {
    read: [],
    written: ["card_comments"],
    run(sql, { args }) {
      sql.exec("INSERT INTO card_comments (id, card_id, body) VALUES (?, ?, ?)", args.id, args.cardId, text(args.body));
      return args.id;
    },
  },
};

/** The cards fixture's device code: queries and instant mutations, ruled per role. `cards.add` exists on the object only. */
const device = {
  kind: KIND,
  schemaVersion: SCHEMA,
  migrations,
  verdict: (role, tables) => (tables.every((table) => (ROLE_TABLES[role] ?? []).includes(table)) ? null : "unruled"),
  query(method) {
    const query = Object.hasOwn(queries, method) ? queries[method] : undefined;
    return query && ((storage, input) => ({ outcome: attempt(() => query.run(storage.sql, input)), tables: query.tables, ...(query.rows ? { rows: query.rows(input) } : {}) }));
  },
  instant: Object.keys(mutations).sort(),
  mutation(method) {
    const mutation = Object.hasOwn(mutations, method) ? mutations[method] : undefined;
    return mutation && ((storage, input) => ({ outcome: attempt(() => mutation.run(storage.sql, input)), read: mutation.read, written: mutation.written }));
  },
  refusal: (error) => (error instanceof Refusal ? { code: error.code, ...(error.message !== error.code ? { data: { message: error.message } } : {}) } : null),
};
export const runner = createReplicaRunner(device);

/** The same over a replica that holds its cards by owner: the ones about the person's own need that part. */
export const runnerInParts = createReplicaRunner({
  ...device,
  scopes: new Map([["owner", { name: "owner", args: (who) => typeof who === "string", tables: new Set(["cards"]) }]]),
  needs: (method, args) => (method === "cards.count" ? undefined : scope("owner", args?.of ?? "ada")),
});
