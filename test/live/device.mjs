import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { ReplicaHolder, ReplicaStore, createSqliteLoader, HOLDER_IMMEDIATE_OPS, serveRpc, SyncHub } from "../../src/browser/index.ts";
import { appNames, hubApp } from "../../src/drizzle/browser/index.ts";
import { UNUSED_MS } from "../../src/drizzle/browser/names.ts";
import { deviceRunner } from "../../src/drizzle/index.ts";
import { definition, SCHEMA_VERSION } from "./definition.mjs";

/**
 * One person's browser against the test Worker: the package's hub, one tab
 * and a holder with a replica in memory, over real sockets and requests.
 */

const names = appNames("live");
const loadSqlite = createSqliteLoader(() => sqlite3InitModule());
const runner = deviceRunner(definition);

export class LiveDevice {
  status = null;
  /** By ID: `{ id, mark, args, accepted, heard }`. */
  writes = new Map();
  problems = [];
  #sockets = new Set();
  #answers = new Map();
  #calls = 0;

  constructor(client, object, user) {
    this.client = client;
    this.user = user;
    this.spec = { kind: definition.kind, name: object, schemaVersion: SCHEMA_VERSION, migrations: definition.migrations };
    const hub = new SyncHub({
      app: hubApp(names),
      origin: client.origin,
      locks: null,
      fetch: (input, init) => fetch(input, init),
      online: () => true,
      openSocket: (url, protocols, handlers) => this.#openSocket(url, protocols, handlers),
    });
    const tab = new MessageChannel();
    const files = new MessageChannel();
    const holder = new ReplicaHolder({
      openStore: async () => {
        const store = await ReplicaStore.open({ mode: "memory" }, { location: names.location, loadSqlite, unusedMs: UNUSED_MS });
        const openReplica = store.openReplica.bind(store);
        store.openReplica = async (options) => (this.replica = await openReplica(options));
        return store;
      },
      fetch: (input, init) => fetch(input, init),
      loadRunner: async () => runner,
    });
    serveRpc(files.port1, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
    this.port = tab.port2;
    this.port.onmessage = ({ data }) => void this.#heard(data);
    hub.connect(tab.port1);
    this.port.postMessage({ t: "hello", v: names.transportVersion, tab: `${user}-tab`, person: user, viewAs: false, wipes: [] });
    this.port.postMessage({ t: "open", object: this.spec });
    this.port.postMessage({ t: "holder", generation: `${user}-holder` }, [files.port2]);
    this.close = () => {
      hub.close();
      for (const port of [tab.port1, tab.port2, files.port1, files.port2]) port.close();
    };
  }

  #openSocket(url, protocols, handlers) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, protocols);
      let opened = false;
      const end = (code, reason) => {
        if (!this.#sockets.delete(ws)) return;
        if (opened) handlers.close(code, reason);
        else reject(new Error(`closed (${code})`));
      };
      this.#sockets.add(ws);
      ws.cut = () => {
        ws.onmessage = ws.onclose = null;
        ws.close();
        end(1006, "cut");
      };
      ws.onerror = () => {};
      ws.onopen = () => {
        opened = true;
        resolve({ send: (data) => ws.send(data), close: () => ws.close(1000) });
      };
      ws.onmessage = ({ data }) => handlers.message(data);
      ws.onclose = ({ code, reason }) => end(code, reason);
    });
  }

  /** Every connection drops, with what was on its way. */
  cut() {
    for (const ws of [...this.#sockets]) ws.cut();
  }

  async #heard(message) {
    if (message.t === "token?") {
      // As a tab answers: no token at all means signed out, a failed request doesn't.
      const answer = await this.client.signIn(this.user).then(
        (token) => ({ token }),
        (error) => ({ token: null, error: error.message }),
      );
      return this.port.postMessage({ t: "token", id: message.id, ...answer });
    }
    if (message.t === "status") this.status = message.status;
    if (message.t === "answer") {
      this.#answers.get(message.id)?.(message);
      this.#answers.delete(message.id);
    }
    if (message.t === "settled") {
      const write = this.writes.get(message.id);
      if (!write || write.heard) return void this.problems.push(`${message.id} settled ${write ? "twice" : "though no one made it"}`);
      write.heard = message;
    }
    if (message.t === "checked") {
      if (message.mismatches.length) this.problems.push(`differs at ${message.version}: ${JSON.stringify(message.mismatches)}`);
    }
  }

  write(args) {
    const call = ++this.#calls;
    const write = { id: crypto.randomUUID(), args, accepted: false, heard: null };
    this.writes.set(write.id, write);
    this.#answers.set(call, ({ value }) => {
      write.accepted = Boolean(value?.local && "value" in value);
      if (!write.accepted) write.notRun = true;
    });
    this.port.postMessage({ t: "call", id: call, op: "write", object: { kind: this.spec.kind, name: this.spec.name }, write: { id: write.id, method: "rows.append", args } });
    return write;
  }

  get waiting() {
    return [...this.writes.values()].filter((write) => !write.heard && !write.notRun).length;
  }

  get quiet() {
    return this.status?.phase === "current" && this.waiting === 0 && this.replica && !this.replica.closed && this.replica.pending === 0;
  }

  rows() {
    return this.replica.db.selectArrays("SELECT id, owner, body FROM rows ORDER BY id").map((row) => JSON.stringify(row));
  }
}
