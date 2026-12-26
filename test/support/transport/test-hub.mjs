import initialize from "@sqlite.org/sqlite-wasm";
import { vi } from "vitest";
import { ReplicaHolder, ReplicaStore, createSqliteLoader, HOLDER_IMMEDIATE_OPS, serveRpc, startDeviceSync } from "../../../src/browser/index.ts";
import { migrations, SCHEMA } from "../replicas.mjs";
import { createHub, fakeToken, KIND, LOCATION, PING, PONG, readToken, tabApp, TOKEN_PROTOCOL_PREFIX, TRANSPORT_VERSION } from "./app.mjs";

/**
 * A hub wired to fakes in Node: real holders (`ReplicaHolder` on real SQLite
 * WebAssembly, files on a fake disk) behind real `MessageChannel`s, tabs
 * that answer token asks, sockets to `FakeObject`s, snapshots and catch-ups
 * fetched from them, and locks a test lets go of to "close" a tab.
 */

export const ORIGIN = "https://app.example";
export const PERSON = "ada";
export const OTHER = "ben";
export const HOUR = 60 * 60_000;
export const BOARD = { kind: KIND, name: "home" };

export const loadSqlite = createSqliteLoader(initialize);
export const boardSpec = (name = BOARD.name, schemaVersion = SCHEMA) => ({ kind: KIND, name, schemaVersion, migrations });
/** A token for `person` good for an hour, unless told otherwise. */
export const tokenFor = (person, claims = {}) => fakeToken({ sub: person, exp: Math.floor((Date.now() + HOUR) / 1000), ...claims });

/** The hub the tests use: the test application, sockets to `server`, no random jitter, and the harness's hooks. */
export function testHub(server, deps = {}) {
  return createHub({ origin: ORIGIN, openSocket: server.openSocket, random: () => 0, testHooks: true, ...deps });
}

/** `startDeviceSync` in a tab whose shared worker is `hub` (a function gives the one running when it is asked); a test tab holds the replicas. Its ports go to `ports` for closing. */
export function tabSync(hub, ports, { locks, person = PERSON, getToken } = {}) {
  vi.stubGlobal("Worker", class {});
  return startDeviceSync(
    {
      person,
      viewAs: false,
      getToken: getToken ?? (async () => tokenFor(person)),
      workers: {
        sharedWorker: () => {
          const channel = new MessageChannel();
          ports.push(channel.port1, channel.port2);
          (typeof hub === "function" ? hub() : hub).connect(channel.port1);
          return { port: channel.port2 };
        },
      },
      locks: locks ?? { request: (_name, callback) => callback() },
      // Never painted: the tab doesn't take the holder lock, a test tab holds.
      afterFirstPaint: () => new Promise(() => undefined),
    },
    tabApp(() => {
      throw new Error("The tests' tabs have a shared worker.");
    }),
  );
}

/** Polls until `check` passes (it throws or returns false until then). */
export async function until(check, timeout = 4_000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      if ((await check()) !== false) return;
    } catch (error) {
      last = error;
    }
    if (Date.now() > end) throw last instanceof Error ? last : new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Web Locks where a test decides when a held lock is let go. */
export class FakeLocks {
  waiting = new Map();

  request = (name, callback) => {
    this.waiting.set(name, callback);
    return Promise.resolve();
  };

  /** The tab holding `name` closed: whoever waits on it gets it. */
  async letGo(name) {
    const callback = this.waiting.get(name);
    this.waiting.delete(name);
    await callback?.();
  }
}

/** Web Locks as the browser grants them: one holder a name, the rest in turn. */
export class QueuedLocks {
  #last = new Map();

  request = (name, callback) => {
    const held = (this.#last.get(name) ?? Promise.resolve()).then(callback);
    this.#last.set(
      name,
      held.catch(() => undefined),
    );
    return held;
  };
}

/** Web Locks as the browser grants them, requests withdrawn by their signal included. */
export class BrowserLocks {
  #queues = new Map();

  request = (name, optionsOrRun, given) => {
    const run = given ?? optionsOrRun;
    const signal = given ? optionsOrRun.signal : undefined;
    const queue = this.#queues.get(name) ?? [];
    this.#queues.set(name, queue);
    return new Promise((resolve, reject) => {
      const entry = { granted: false, start: () => void Promise.resolve().then(run).then(resolve, reject).finally(() => this.#next(name, entry)) };
      signal?.addEventListener("abort", () => {
        if (entry.granted) return;
        queue.splice(queue.indexOf(entry), 1);
        reject(new Error("aborted"));
      });
      queue.push(entry);
      this.#grant(name);
    });
  };

  #next(name, entry) {
    const queue = this.#queues.get(name);
    queue.splice(queue.indexOf(entry), 1);
    this.#grant(name);
  }

  #grant(name) {
    const [first] = this.#queues.get(name);
    if (!first || first.granted) return;
    first.granted = true;
    first.start();
  }
}

const personOf = (token) => (token ? readToken(token)?.sub : undefined);

/** Objects reached by sockets, snapshot and catch-up requests. */
export class FakeServer {
  objects = new Map();
  /** `silent`: the connection died without closing (a sleep, a network change): nothing goes either way, pongs included. */
  sockets = [];
  fetches = 0;
  /** Snapshot answers to give instead of the object's, in order. */
  snapshotAnswers = [];
  /** Every catch-up request's path. */
  catchUpRequests = [];
  /** Catch-up answers to give instead of the object's, in order. */
  catchUpAnswers = [];
  /** Tokens the objects refuse at the upgrade, as a real object refuses one expired on its clock. */
  refusedTokens = new Set();

  add(object) {
    this.objects.set(object.path, object);
    return object;
  }

  openSocket = async (url, protocols, handlers) => {
    const object = this.objects.get(new URL(url).pathname);
    const token = protocols.find((protocol) => protocol.startsWith(TOKEN_PROTOCOL_PREFIX))?.slice(TOKEN_PROTOCOL_PREFIX.length);
    const person = personOf(token);
    if (!object || !person || this.refusedTokens.has(token)) throw new Error("refused");
    const entry = { url, open: true, silent: false, connection: null };
    const connection = {
      person,
      synced: null,
      // Messages arrive on a later task, as from a network.
      send: (message) => setTimeout(() => entry.open && !entry.silent && handlers.message(JSON.stringify(message)), 0),
      close: (code, reason) => {
        if (!entry.open) return;
        entry.open = false;
        object.disconnect(connection);
        setTimeout(() => handlers.close(code, reason), 0);
      },
    };
    entry.connection = connection;
    this.sockets.push(entry);
    object.connect(connection);
    return {
      send: (data) => {
        if (!entry.open || entry.silent) return;
        // The object answers pings itself.
        if (data === PING) return void setTimeout(() => entry.open && !entry.silent && handlers.message(PONG), 0);
        object.receive(connection, JSON.parse(data));
      },
      close: () => {
        entry.open = false;
        object.disconnect(connection);
      },
    };
  };

  fetch = async (input, init) => {
    const url = new URL(String(input));
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    const person = personOf(token);
    if (url.pathname.endsWith("/catch-up")) {
      this.catchUpRequests.push(url.pathname);
      const given = this.catchUpAnswers.shift();
      if (given) return given;
      const object = this.objects.get(url.pathname.replace(/\/catch-up$/, ""));
      if (init?.method !== "POST") return Response.json({ error: { code: "bad_message" } }, { status: 405 });
      if (!object) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      if (!person) return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
      return Response.json(object.catchUp(person, JSON.parse(String(init.body))));
    }
    this.fetches++;
    const given = this.snapshotAnswers.shift();
    if (given) return given;
    const object = this.objects.get(url.pathname.replace(/\/snapshot$/, ""));
    if (!object) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (!person) return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    const body = object.snapshot(person);
    return body ? Response.json(body) : Response.json({ error: { code: "forbidden" } }, { status: 403 });
  };

  openSockets(object) {
    return this.sockets.filter((socket) => socket.open && new URL(socket.url).pathname === object.path);
  }
}

const keyOf = (spec) => `${spec.kind}/${spec.name}`;
const objectOf = (spec) => ({ kind: spec.kind, name: spec.name });

/** A tab connected to the hub: it answers token asks and keeps what the hub sends. */
export class TestTab {
  messages = [];
  tokenAsks = 0;
  #nextCall = 1;
  #nextChannel = 1;
  #channels = new Map();

  /** `token(forceRefresh)` is the token this tab hands out. */
  constructor(hub, person, options = {}) {
    this.person = person;
    this.id = options.id ?? crypto.randomUUID();
    this.token = options.token ?? (() => tokenFor(person));
    const channel = new MessageChannel();
    hub.connect(channel.port1);
    this.port = channel.port2;
    this.port.onmessage = (event) => {
      const message = event.data;
      this.messages.push(message);
      if (message.t === "token?") {
        this.tokenAsks++;
        // A token request that fails (offline) isn't a signed-out person.
        try {
          this.send({ t: "token", id: message.id, token: this.token(message.forceRefresh) });
        } catch (error) {
          this.send({ t: "token", id: message.id, token: null, error: error.message });
        }
      }
      if (message.t === "live-opened" || message.t === "live-message" || message.t === "live-closed") this.#live(message);
    };
    this.send({ t: "hello", v: TRANSPORT_VERSION, tab: this.id, person, viewAs: options.viewAs ?? false, wipes: options.wipes ?? [] });
  }

  send(message, transfer = []) {
    this.port.postMessage(message, transfer);
  }

  open(spec = boardSpec()) {
    this.send({ t: "open", object: spec });
  }

  close(spec = boardSpec()) {
    this.send({ t: "close", object: objectOf(spec) });
  }

  /** A socket on an application channel of the object's link, as `DeviceSync.liveSocket` asks for one; null when refused. */
  liveSocket(handlers, spec = boardSpec()) {
    const channel = this.#nextChannel++;
    return new Promise((resolve) => {
      this.#channels.set(channel, { handlers, open: false, resolve });
      this.send({ t: "live-open", channel, object: objectOf(spec) });
    });
  }

  #live(message) {
    const channel = this.#channels.get(message.channel);
    if (!channel) return;
    if (message.t === "live-opened") {
      channel.open = true;
      channel.resolve?.({
        send: (data) => {
          if (channel.open) this.send({ t: "live-send", channel: message.channel, data });
        },
        close: () => {
          channel.open = false;
          if (this.#channels.delete(message.channel)) this.send({ t: "live-close", channel: message.channel });
        },
      });
      channel.resolve = null;
    } else if (message.t === "live-message") {
      if (channel.open) channel.handlers.message(message.data);
    } else {
      this.#channels.delete(message.channel);
      if (channel.open) channel.handlers.close(message.code, message.reason);
      else channel.resolve?.(null);
    }
  }

  /** Hands the hub a port to `holder`, as a holder tab does. */
  hold(holder, generation = crypto.randomUUID()) {
    const channel = new MessageChannel();
    serveRpc(channel.port1, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
    this.send({ t: "holder", generation }, [channel.port2]);
    return channel;
  }

  inspect(spec = boardSpec()) {
    return this.#answer({ op: "inspect", object: objectOf(spec) });
  }

  /** A query over the replica, as `ReplicaHandle.query` sends it. */
  query(method, args = {}, spec = boardSpec()) {
    return this.#answer({ op: "query", object: objectOf(spec), method, args });
  }

  /** An instant write, as `ReplicaHandle.write` sends it; `id` is the write's. */
  write(method, args, id = crypto.randomUUID(), spec = boardSpec()) {
    return this.#answer({ op: "write", object: objectOf(spec), write: { id, method, args } });
  }

  /** `ReplicaHandle.pendingWrites`, `cancelWrite` and `outcome`. */
  waiting(spec = boardSpec()) {
    return this.#answer({ op: "waiting", object: objectOf(spec) });
  }

  cancel(write, spec = boardSpec()) {
    return this.#answer({ op: "cancel", object: objectOf(spec), write });
  }

  outcome(write, spec = boardSpec()) {
    return this.#answer({ op: "outcome", object: objectOf(spec), write });
  }

  /** The `settled` the hub sent for a write, if any. */
  settled(id) {
    return this.messages.find((message) => message.t === "settled" && message.id === id);
  }

  /** The latest `writes` count the hub sent for the object. */
  writes(spec = boardSpec()) {
    return this.messages.filter((message) => message.t === "writes" && message.object === keyOf(spec)).at(-1);
  }

  /** The latest `late` list the hub sent for the object. */
  late(spec = boardSpec()) {
    return this.messages.filter((message) => message.t === "late" && message.object === keyOf(spec)).at(-1)?.outcomes;
  }

  async #answer(call) {
    const id = this.#nextCall++;
    this.send({ t: "call", id, ...call });
    let answer;
    await until(() => {
      answer = this.messages.find((message) => message.t === "answer" && message.id === id);
      return answer !== undefined;
    });
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  }

  /** The latest status the hub sent for the object. */
  status(spec = boardSpec()) {
    return this.messages.filter((message) => message.t === "status" && message.object === keyOf(spec)).at(-1)?.status;
  }

  state() {
    return this.messages.filter((message) => message.t === "state").at(-1)?.state;
  }

  changes(spec = boardSpec()) {
    return this.messages.filter((message) => message.t === "changed" && message.object === keyOf(spec));
  }
}

/** A holder on the fake disk, with a clock, and the test device code for boards when given; `loadRunner` loads it otherwise. */
export function testHolder(sqlite3, disk, server, now = Date.now, runner = null, { loadRunner = async (kind) => (kind === KIND ? runner : null) } = {}) {
  const config = { location: LOCATION, loadSqlite: async () => sqlite3, unusedMs: 30 * 24 * HOUR };
  return new ReplicaHolder({
    openStore: (mode) => ReplicaStore.open(mode === "saved" ? { mode, sqlite3, files: disk.files, now } : { mode, sqlite3, now }, config),
    fetch: server.fetch,
    loadRunner,
  });
}
