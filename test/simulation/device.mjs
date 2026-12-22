import { CopyHolder, CopyStore, HOLDER_IMMEDIATE_OPS, serveRpc } from "../../src/browser/index.ts";
import { deviceRunner } from "../../examples/shared/device";
import { diskFiles } from "../support/copies.mjs";
import { createHub, fakeToken, LOCATION, TAB_LOCK_PREFIX, TRANSPORT_VERSION } from "../support/transport/app.mjs";
import { definition, identityOf, RULED, SCHEMA_VERSION } from "./definition.mjs";

/**
 * A browser of a simulated run: one person, a disk that outlives it, the
 * package's hub, and tabs, one of which holds the replicas in the package's
 * holder over SQLite WebAssembly. Its sockets, requests and ports are lanes
 * of the world; `cut`, `kill` and the rest are what a run does to it.
 */

const ORIGIN = "https://app.example";
const TOKEN_MS = 10 * 60_000;
const UNUSED_MS = 30 * 24 * 60 * 60_000;
const SPEC = { kind: definition.kind, name: "home", schemaVersion: SCHEMA_VERSION, migrations: definition.migrations };
const OBJECT = { kind: SPEC.kind, name: SPEC.name };
const runner = deviceRunner(definition);

/** The runner's callers are the object's: a token's person under the tests' prefix. */
const asCaller = (person) => ({ userId: person, identity: identityOf(person) });

export class SimDevice {
  hub = null;
  tabs = [];
  online = true;
  /** The write IDs each living tab made and the outcomes it heard. */
  writes = new Map();
  problems = [];
  /** Statements the disk still takes before one fails, or null. */
  failAfter = null;
  /** The writes this browser's hub read a refusal of. */
  #refusals = new Set();
  /** The writes whose end the hub sent a tab, read or not. */
  posted = new Set();
  /** Requests that fail before the network answers again. */
  failRequests = 0;
  /** The run reads the replica itself, which fails nothing. */
  #looking = false;
  #connections = new Set();
  #tabs = 0;
  #calls = 0;

  constructor(world, sqlite3, object, index, person, counts) {
    this.world = world;
    this.sqlite3 = sqlite3;
    this.object = object;
    this.index = index;
    this.person = person;
    this.counts = counts;
    this.name = `${person}-${index}`;
    this.disk = this.#disk();
  }

  #disk() {
    const disk = diskFiles(this.sqlite3);
    const open = disk.files.open;
    disk.files.open = async (path) => {
      const db = await open(path);
      const exec = db.exec.bind(db);
      db.exec = (...args) => {
        const text = typeof args[0] === "string" ? args[0] : (args[0]?.sql ?? "");
        // Undoing is what's left when a statement fails, so that one works.
        if (this.failAfter !== null && !this.#looking && !/^\s*ROLLBACK/i.test(String(text)) && this.failAfter-- <= 0) {
          this.failAfter = null;
          this.counts.failedStatements++;
          throw new Error("disk I/O error (simulated)");
        }
        return exec(...args);
      };
      return db;
    };
    return disk;
  }

  caller() {
    return asCaller(this.person);
  }

  // ---- The browser --------------------------------------------------------------

  start(tabs = 1) {
    this.locks = new Map();
    const hub = createHub({
      app: { callerOf: (_token, person) => asCaller(person) },
      origin: ORIGIN,
      openSocket: (url, protocols, handlers) => this.#openSocket(hub, protocols, handlers),
      fetch: (input, init) => this.#fetch(input, init),
      locks: {
        request: (name, granted) => {
          // The hub's own lock is free; a tab's is granted once that tab is gone.
          if (!name.startsWith(TAB_LOCK_PREFIX)) return Promise.resolve(granted());
          return new Promise((resolve) => this.locks.set(name, () => resolve(granted())));
        },
      },
      random: () => 0,
      online: () => this.online,
    });
    this.hub = hub;
    for (let at = 0; at < tabs; at++) this.newTab();
    this.hold(0);
  }

  /** The browser goes, with everything but its disk. */
  stop() {
    for (const connection of [...this.#connections]) connection.cut();
    for (const tab of this.tabs) tab.end();
    this.tabs = [];
    const { hub } = this;
    this.hub = null;
    // What only the hub had goes with it.
    for (const write of this.writes.values()) write.left = false;
    this.#refusals.clear();
    // Its timers go with it.
    hub.close();
    this.#releaseDisk();
    this.locks.clear();
    this.lock && this.world.close(this.lock);
    this.lock = null;
  }

  #releaseDisk() {
    this.copy = null;
    this.failAfter = null;
    this.disk.files.release();
  }

  // ---- Tabs ------------------------------------------------------------------------

  newTab() {
    const { world } = this;
    const id = `${this.name}-tab-${++this.#tabs}`;
    const channel = world.channel(`${id} port`, this);
    const post = channel.one.postMessage;
    channel.one.postMessage = (message, transfer) => {
      if (message.t === "settled") this.posted.add(message.id);
      if (message.t === "answer") this.#answered(tab, message);
      post(message, transfer);
    };
    const tab = { id, port: channel.other, holder: null, status: null, answers: new Map(), asked: new Map(), attached: false, end: null };
    tab.end = () => {
      channel.close();
      tab.holder?.close();
      tab.holder = null;
    };
    this.hub.connect(channel.one);
    const read = channel.one.onmessage;
    channel.one.onmessage = (event) => {
      if (event.data.t === "holder") tab.attached = true;
      read(event);
    };
    channel.other.onmessage = ({ data }) => this.#heard(tab, data);
    channel.other.postMessage({ t: "hello", v: TRANSPORT_VERSION, tab: id, person: this.person, viewAs: false, wipes: [] });
    channel.other.postMessage({ t: "open", object: SPEC });
    this.tabs.push(tab);
    return tab;
  }

  /**
   * The tab's page crashes: its ports stop at once, and the hub hears of its
   * lock later. Or it `leaves`, as when a person closes it: what it posted
   * still arrives, and its goodbye after that. Not one whose holder the hub
   * hasn't read of: the next holder can't come before it.
   */
  closeTab(at, leaves = false) {
    const [tab] = this.tabs.splice(at, 1);
    if (!tab) return;
    const held = tab.holder !== null;
    if (leaves && (!held || tab.attached)) {
      // A tab whose replica has no rows asks no hub (`DeviceSync.#write`).
      for (const write of tab.asked.values()) write.left = write.ready;
      tab.port.postMessage({ t: "bye" });
      tab.port.onmessage = null;
      tab.holder?.close();
      tab.holder = null;
    } else tab.end();
    for (const connection of [...this.#connections]) if (connection.from === tab) connection.cut();
    if (held) this.#releaseDisk();
    const name = `${TAB_LOCK_PREFIX}${tab.id}`;
    this.lock ??= this.world.lane(`${this.name} locks`, this);
    const { hub } = this;
    const letGo = () => {
      if (this.hub !== hub) return;
      const granted = this.locks.get(name);
      // The hub hasn't read the tab's hello yet.
      if (!granted) return hub && this.world.send(this.lock, letGo);
      this.locks.delete(name);
      granted();
    };
    if (this.locks.has(name)) this.world.send(this.lock, letGo);
    return held;
  }

  /** The tab gets the replicas: a holder of its own over the disk, on a port the hub is handed. */
  hold(at) {
    const tab = this.tabs[at];
    if (!tab || this.tabs.some((other) => other.holder)) return false;
    const { world, sqlite3 } = this;
    const config = { location: LOCATION, loadSqlite: async () => sqlite3, unusedMs: UNUSED_MS };
    let store = null;
    const holder = new CopyHolder({
      openStore: async (mode) => {
        store = await CopyStore.open({ mode, sqlite3, files: this.disk.files }, config);
        const openCopy = store.openCopy.bind(store);
        store.openCopy = async (options) => {
          const copy = await openCopy(options);
          if (tab.holder) this.copy = copy;
          return copy;
        };
        return store;
      },
      fetch: (input, init) => this.#fetch(input, init, tab),
      loadRunner: async () => runner,
    });
    const channel = world.channel(`${tab.id} holder`, this);
    serveRpc(channel.other, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
    tab.attached = false;
    tab.port.postMessage({ t: "holder", generation: `${tab.id}-holder` }, [channel.one]);
    tab.holder = { close: () => channel.close() };
    this.counts.holders++;
    return true;
  }

  #heard(tab, message) {
    switch (message.t) {
      case "token?":
        return tab.port.postMessage({ t: "token", id: message.id, token: this.#token() });
      case "status":
        if (tab === this.tabs[0]) this.log?.(`${this.name} status ${JSON.stringify(message.status)}`);
        tab.status = message.status;
        return;
      case "answer":
        tab.answers.get(message.id)?.(message);
        return void tab.answers.delete(message.id);
      case "settled": {
        const write = this.writes.get(message.id);
        if (!write) return void this.problems.push(["told", `${message.id} settled, which no one made`]);
        if (write.heard) this.problems.push(["told", `${write.method} ${message.id} settled twice: ${JSON.stringify([write.heard, message])}`]);
        write.heard = message;
        return;
      }
      case "checked":
        this.counts.checksums++;
        if (message.mismatches.length) this.problems.push(["replica", `${this.name} differs at ${message.version}: ${JSON.stringify(message.mismatches)}`]);
        return;
      case "late":
        for (const outcome of message.outcomes) {
          const write = this.writes.get(outcome.id);
          if (write) write.late = outcome;
        }
        return;
    }
  }

  #token() {
    return fakeToken({ sub: this.person, exp: Math.floor((this.world.now + TOKEN_MS) / 1000) });
  }

  /** An instant write in a tab, as `DeviceCopyHandle.write` sends it. */
  write(at, method, args, id) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab) return;
    const call = ++this.#calls;
    const write = { id, method, args, accepted: false, heard: null, late: null, tab, ready: (tab.status?.version ?? null) !== null };
    this.writes.set(id, write);
    tab.asked.set(call, write);
    tab.answers.set(call, ({ value }) => {
      if (value?.local && "value" in value) {
        write.accepted = true;
        this.counts.accepted++;
      } else write.refused = true;
    });
    tab.port.postMessage({ t: "call", id: call, op: "write", object: OBJECT, write: { id, method, args } });
  }

  /** The hub answered a tab, which may have closed and never read it. */
  #answered(tab, { id, value }) {
    const write = tab.asked.get(id);
    if (!write) return;
    tab.asked.delete(id);
    // Told to send it another way, just before it closed: nobody did (docs/limitations.md).
    if (!value?.local) write.left = false;
    else if ("value" in value && write.left) write.accepted = true;
  }

  wake() {
    this.tabs[0]?.port.postMessage({ t: "wake" });
  }

  // ---- The network ------------------------------------------------------------------

  #openSocket(hub, protocols, handlers) {
    const { world, object } = this;
    return new Promise((resolve, reject) => {
      if (this.hub !== hub || !this.online) return reject(new Error("offline"));
      const up = world.lane(`${this.name} up`, this);
      const down = world.lane(`${this.name} down`, this);
      let ws = null;
      let open = true;
      let opened = false;
      const connection = {
        up,
        down,
        /** The path is gone: what was on its way is lost. `heard`: the device notices at once. */
        cut: (heard = true) => {
          if (!open) return;
          open = false;
          this.#connections.delete(connection);
          world.close(up);
          world.close(down);
          if (ws) object.gone(ws);
          if (!opened) reject(new Error("cut"));
          else if (heard) handlers.close(1006, "cut");
        },
      };
      this.#connections.add(connection);
      const closed = (code, reason) => {
        // The object's goodbye comes after what it sent before.
        world.send(down, () => {
          if (!open) return;
          open = false;
          this.#connections.delete(connection);
          world.close(up);
          world.close(down);
          if (opened) handlers.close(code, reason);
          else reject(new Error(reason));
        });
      };
      world.send(up, () => {
        ws = object.accept(
          protocols,
          (data) => {
            this.log?.(`${this.name} <= ${data.slice(0, 300)}`);
            world.send(down, () => {
              this.log?.(`${this.name}    reads ${data.slice(0, 80)}`);
              if (!open) return;
              const { t, id } = data.startsWith("{") ? JSON.parse(data) : {};
              if (t === "error" && id) this.#refusals.add(id);
              handlers.message(data);
            });
          },
          closed,
        );
        world.send(down, () => {
          if (!ws) return connection.cut();
          opened = true;
          this.counts.sockets++;
          resolve({
            send: (data) => {
              this.log?.(`${this.name} => ${open ? "" : "(closed) "}${data.slice(0, 300)}`);
              if (!open) return;
              const { t, id } = data.startsWith("{") ? JSON.parse(data) : {};
              if (t === "mut" && this.#refusals.has(id)) this.problems.push(["told", `${id} is sent again after its refusal`]);
              world.send(up, () => object.receive(ws, data));
            },
            close: () => connection.cut(false),
          });
        });
      });
    });
  }

  /** `from`: the tab whose worker asks, which takes the request with it when it closes. */
  #fetch(input, init, from = null) {
    const { world, object } = this;
    return new Promise((resolve, reject) => {
      if (!this.online || this.failRequests > 0) {
        if (this.failRequests > 0) this.failRequests--;
        this.counts.failedRequests++;
        return reject(new Error("offline"));
      }
      const lane = world.lane(`${this.name} request`, this);
      const connection = {
        from,
        cut: () => {
          this.#connections.delete(connection);
          world.close(lane);
          reject(new Error("cut"));
        },
      };
      this.#connections.add(connection);
      init?.signal?.addEventListener("abort", () => connection.cut());
      const url = new URL(String(input));
      const token = String(init?.headers?.authorization ?? new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      world.send(lane, () => {
        const { status, body } = object.request(url.pathname, token, init?.body);
        const text = JSON.stringify(body);
        world.send(lane, () => {
          this.#connections.delete(connection);
          world.close(lane);
          resolve({ ok: status < 300, status, json: async () => JSON.parse(text), text: async () => text });
        });
      });
    });
  }

  /** `heard` false: the connection died without a close, and only a ping finds out. */
  cut(heard = true) {
    for (const connection of [...this.#connections]) connection.cut(heard);
  }

  get connected() {
    return [...this.#connections].some((connection) => connection.up);
  }

  // ---- What it says and holds ----------------------------------------------------------

  /** Current by its own word, with nothing on its way and no write waiting. */
  get quiet() {
    return this.#look(() => this.#quiet());
  }

  #look(read) {
    this.#looking = true;
    try {
      return read();
    } finally {
      this.#looking = false;
    }
  }

  #quiet() {
    const status = this.tabs[0]?.status;
    if (!this.copy || this.copy.closed || !this.connected || status?.phase !== "current") return false;
    return !this.world.busy(this) && this.copy.pending === 0 && this.copy.undo.writes().length === 0;
  }

  /**
   * The writes that wait and that the replica's rows don't show. One the
   * object ran is left out: a later commit may have written over it. So is
   * one to a card that was gone, made again since by a write after it.
   */
  unseen() {
    if (!this.copy || this.copy.closed) return [];
    return this.#look(() =>
      this.copy.savedWrites.all().filter(({ id, method, args }, at, list) => {
        if (method !== "cards.append" || this.object.everRan.has(id)) return false;
        const marks = this.copy.db.selectValue("SELECT body FROM cards WHERE id = ?", [args.id])?.split("+");
        if (!marks || marks.includes(args.mark)) return false;
        return !list.slice(at + 1).some((later) => later.method === "cards.create" && later.args.mark === marks[0]);
      }),
    );
  }

  /** How the replica differs from what the person may see now. */
  differences() {
    return this.#look(() => this.#differences());
  }

  #differences() {
    const { copy, object } = this;
    const visible = object.visible(this.caller());
    const found = [];
    for (const table of RULED) {
      const allowed = visible.get(table);
      const columns = allowed?.columns.length ? allowed.columns : ["rowid"];
      const held = copy.db.selectArrays(`SELECT ${columns.map((column) => `"${column}"`).join(", ")} FROM "${table}"`).map((row) => JSON.stringify(row));
      const want = [...(allowed?.rows.values() ?? [])];
      const [a, b] = [held.sort().join("\n"), want.sort().join("\n")];
      if (a !== b) found.push(`${table}: holds [${held.join(" ")}], may see [${want.join(" ")}]`);
    }
    return found;
  }
}
