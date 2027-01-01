import { feedRows } from "../../src/browser/rows-feed.ts";
import * as browser from "../../src/browser/index.ts";
import { deviceRunner } from "../../src/drizzle/index.ts";
import * as previous from "../support/previous.mjs";
import { diskFiles } from "../support/replicas.mjs";
import { createHub, fakeToken, LOCATION, TAB_LOCK_PREFIX, TRANSPORT_VERSION } from "../support/transport/app.mjs";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { scopeKey } from "../../src/core/index.ts";
import { replicaTables } from "../../src/tanstack-db/index.ts";
import { argsIn, identityOf, migrateWrite, NO_PART, RULED, WATCHED, watchedRunner } from "./definition.mjs";

/**
 * A browser of a simulated run: one person, a disk that outlives it, the
 * package's hub, and tabs, one of which holds the replicas in the package's
 * holder over SQLite WebAssembly. Its sockets, requests and ports are lanes
 * of the world; `cut`, `kill` and the rest are what a run does to it.
 */

const ORIGIN = "https://app.example";
const TOKEN_MS = 10 * 60_000;
const UNUSED_MS = 30 * 24 * 60 * 60_000;
/** What each release of the application gives a page for a kind: its version and migrations, and its device code. */
const codes = new Map();
function codeOf(releases) {
  if (!codes.has(releases))
    codes.set(
      releases,
      Object.fromEntries(
        Object.entries(releases).map(([release, { definition: its, schemaVersion, form }]) => [
          release,
          { spec: { schemaVersion, migrations: its.migrations }, runner: { ...deviceRunner(its), ...watchedRunner(its), ...(form === 2 ? { migrateWrite } : {}) } },
        ]),
      ),
    );
  return codes.get(releases);
}
const keyOf = ({ kind, name }) => `${kind}/${name}`;
/** An object, and what a browser has of it: the code of each release, and the replica while one is open. */
const placeOf = (object) => ({ object, key: keyOf(object), at: { kind: object.kind, name: object.name }, code: codeOf(object.releases), replica: null });
/** Its browser code: this one's, and the release's before. */
const BUILDS = { now: browser, before: previous.browser };

/** The runner's callers are the object's: a token's person under the tests' prefix. */
const asCaller = (person) => ({ userId: person, identity: identityOf(person) });

/** Whether an answer is of an earlier version than another; those of two openings of a replica don't compare. */
const trails = (answer, other) => answer.version < other.version && answer.point?.opening === other.point?.opening;
const newerOf = (newest, answer) => (trails(answer, newest) ? newest : answer);
const NOTHING_READ = { version: -1 };

export class SimDevice {
  hub = null;
  tabs = [];
  online = true;
  /** The device says it is online though nothing gets through: a server that is down. */
  serverDown = false;
  /** The write IDs each living tab made and the outcomes it heard. */
  writes = new Map();
  /** The release its pages had when the browser started, and the one the site serves: a page opened anew gets that. */
  release = 1;
  site = 1;
  /** The two releases have one shared worker (`oneWorker`): a tab opened later is of the site's, on the hub of those before it. */
  oneWorker = false;
  problems = [];
  /** Refusals of its writes the object has sent, and those it has read. */
  refusalsSent = 0;
  refusalsRead = 0;
  /** Statements the disk still takes before one fails, or null. */
  failAfter = null;
  /** The writes this browser's hub read a refusal of. */
  #refusals = new Set();
  /** The writes whose end the hub sent a tab, read or not. */
  posted = new Set();
  /** Those it told every tab the end of (`late`). */
  #over = new Set();
  /** The writes the object was sent, and counts what the hub read of a tab and answered: in which order writes were made. */
  #sent = new Set();
  #seen = 0;
  /** Writes that the hub asked the tab holding the replicas to save as sent, and since when, until it has. */
  #unsaid = new Map();
  /** Those whose replica couldn't save that. */
  #unsaved = new Set();
  /** Writes that a replica lists with who made them. */
  #called = new Set();
  /** Requests that fail before the network answers again. */
  failRequests = 0;
  /** When its browser last opened the site. */
  #started = null;
  /** A read failed, and the tabs are told to ask again in a second, as the link does (`ObjectLink.#readAgainLater`). */
  #rereads = false;
  /** The run reads the replica itself, which fails nothing. */
  #looking = false;
  #connections = new Set();
  #tabs = 0;
  #calls = 0;
  /** The place each tab took in the holder lock's queue, and the replicas' times in one's hands. */
  #turns = 0;
  #holds = 0;
  /** How often its hub let the replicas go for another of its tabs, and what happened that could be a reason. */
  passes = 0;
  changes = 0;

  /**
   * `objects`: the one every tab has open, unless `opens` says which of them
   * its first has. `parts`: those its first tab uses, when the object sends its
   * cards in parts, and how long one is kept after.
   */
  constructor(world, sqlite3, objects, index, person, counts, build = "now", parts = null, opens = [0]) {
    this.places = objects.map(placeOf);
    this.opens = opens;
    this.parts = parts;
    this.build = build;
    this.world = world;
    this.sqlite3 = sqlite3;
    this.index = index;
    this.person = person;
    this.counts = counts;
    this.name = `${person}-${index}`;
    this.disk = this.#disk();
  }

  #disk() {
    const disk = diskFiles(this.sqlite3);
    const { open, openAnew } = disk.files;
    const failing = (db) => {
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
    disk.files.open = async (path, urgent) =>
      failing(
        await open(path, urgent).catch((error) => {
          if (error.name === "NoMoreFilesError") this.counts.crowded++;
          throw error;
        }),
      );
    disk.files.openAnew = (path) => failing(openAnew(path));
    return disk;
  }

  caller() {
    return asCaller(this.person);
  }

  /** The replica of the first object, whose rows the tabs show. */
  get replica() {
    return this.places[0].replica;
  }

  // ---- The browser --------------------------------------------------------------

  start(tabs = 1) {
    this.locks = new Map();
    // A replica not opened for that long is deleted, with what waits in it (docs/limitations.md).
    if (this.build === "before" && this.#started !== null && this.world.now - this.#started > UNUSED_MS) this.#undo();
    this.#started = this.world.now;
    if (this.release !== this.site) {
      this.counts.releases++;
      this.release = this.site;
      // The build before drops what waited when the schema changes.
      if (this.build === "before") this.#undo();
    }
    this.wasBefore ||= this.build === "before";
    this.#startHub();
    for (let at = 0; at < tabs; at++) this.newTab();
    this.hold();
  }

  #startHub() {
    const hub = createHub({
      Hub: BUILDS[this.build].SyncHub,
      app: { callerOf: (_token, person) => asCaller(person), reachable: async () => this.online, ...(this.parts ? { scopeMs: this.parts.keepMs } : {}) },
      origin: ORIGIN,
      openSocket: (url, protocols, handlers) => this.#openSocket(hub, this.#placeAt(url), protocols, handlers),
      fetch: (input, init) => this.#fetch(input, init),
      locks: {
        request: (name, granted) => {
          // The hub's own lock is free; a tab's is granted once that tab is gone.
          if (!name.startsWith(TAB_LOCK_PREFIX)) return Promise.resolve(granted());
          return new Promise((resolve) => this.locks.set(name, () => resolve(granted())));
        },
      },
      random: () => 0,
      online: () => this.online || this.serverDown,
    });
    this.hub = hub;
  }

  /**
   * The browser ends the shared worker and starts it again (WebKit): the tabs
   * stay, with the SQLite worker of the one that holds the replicas, and each
   * introduces itself to the new hub (`DeviceSync.#handBack`).
   */
  restartHub() {
    if (!this.hub || !this.tabs.length || this.build !== "now") return false;
    this.#hubForgets();
    // The new hub hears from each object which version it has.
    this.changes += 1 + this.places.length;
    for (const connection of [...this.#connections]) if (!connection.from) connection.cut();
    // What a closed tab had posted and only the hub had goes with it.
    for (const write of this.writes.values()) if (!this.tabs.includes(write.tab)) write.left = false;
    this.#refusals.clear();
    this.locks.clear();
    // The new hub answers no read before it has opened them itself.
    for (const place of this.places) place.replica = null;
    this.query = null;
    this.rows = null;
    const { hub } = this;
    this.hub = null;
    for (const tab of this.tabs) tab.leaveHub();
    hub.close();
    this.#startHub();
    for (const tab of this.tabs) {
      // Asked, and no answer read: the tab sends it another way, and no hub may.
      for (const write of this.writes.values()) {
        if (write.tab !== tab || write.accepted || write.refused) continue;
        write.refused = true;
        tab.unanswered.push(write);
      }
      tab.asked.clear();
      tab.answers.clear();
      this.#introduce(tab);
      this.#forget(tab);
      for (const write of this.writes.values()) {
        if (write.tab !== tab || !write.accepted || write.heard) continue;
        const place = this.places.findIndex(({ at }) => at === write.at);
        const object = tab.opens.has(place) ? write.at : { ...write.at, ...this.places[place].code[tab.release].spec };
        tab.port.postMessage({ t: "resend", object, write: { id: write.id, method: write.method, args: write.args, now: write.now, life: write.life } });
      }
      tab.holder?.attach();
    }
    return true;
  }

  /** What a URL is of. */
  #placeAt(url) {
    const { pathname } = new URL(String(url));
    return this.places.find(({ object }) => pathname === object.path || pathname.startsWith(`${object.path}/`));
  }

  /** The browser goes, with everything but its disk. */
  stop() {
    this.#hubForgets();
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

  /**
   * The browser opens the site again with another build's code, over the
   * same disk. The one before can't read the files of this one: it takes new
   * ones, and the writes that waited are gone. False when it has that build.
   */
  update(build) {
    if (build === this.build) return false;
    this.stop();
    if (build === "before") this.#undo();
    this.build = build;
    this.start();
    return true;
  }

  #undo() {
    for (const write of this.writes.values()) write.undone = true;
  }

  /** A replica unused for that long is deleted with what waits in it, and no one hears (docs/limitations.md). One used since isn't. */
  #unused(path) {
    const place = this.places.find((other) => other.path === path);
    if (!place || this.world.now - place.usedAt <= UNUSED_MS) return;
    for (const write of this.writes.values()) if (write.object === place.object) write.undone = true;
  }

  /** The page does what it was asked: it loads the site again. False when it wasn't asked. */
  reload() {
    if (!this.hub) return false;
    const at = this.tabs.findIndex((tab) => [...tab.statuses.values()].some(({ phase }) => phase === "reload"));
    if (at < 0) return false;
    if (this.oneWorker) {
      const { asked, opens } = this.tabs[at];
      const held = this.closeTab(at, true);
      // It closed before it could send these another way (docs/limitations.md).
      for (const write of asked.values()) write.left = false;
      this.newTab([...opens]);
      if (held) this.hold();
      return true;
    }
    this.stop();
    this.start();
    return true;
  }

  #releaseDisk() {
    for (const place of this.places) place.replica = null;
    this.query = null;
    this.rows = null;
    this.failAfter = null;
    this.disk.files.release();
  }

  // ---- Tabs ------------------------------------------------------------------------

  /** `opens`: which of the objects it has open. `release`: that of a page the browser had kept. */
  newTab(opens = this.opens, release = this.oneWorker ? this.site : this.release) {
    this.changes++;
    if (this.tabs.some((other) => other.release !== release)) this.counts.beside++;
    const id = `${this.name}-tab-${++this.#tabs}`;
    const statuses = new Map();
    const first = this.places[0].key;
    const tab = { id, release, opens: new Set(opens), statuses, get status() { return statuses.get(first) ?? null; }, turn: ++this.#turns, port: null, holder: null, answers: new Map(), asked: new Map(), unanswered: [], attached: false, leaveHub: null, end: null, watches: [] };
    tab.end = () => {
      this.#unwatch(tab);
      tab.leaveHub();
      tab.holder?.close();
      tab.holder = null;
    };
    this.#introduce(tab);
    this.tabs.push(tab);
    if (this.parts && this.tabs.length === 1) this.use(0, this.parts.used);
    return tab;
  }

  /** The tab says hello to the hub on a port of its own, and what it has open. */
  #introduce(tab) {
    const channel = this.world.channel(`${tab.id} port`, this);
    const post = channel.one.postMessage;
    channel.one.postMessage = (message, transfer) => {
      if (message.t === "settled" && message.outcome !== "kept") this.posted.add(message.id);
      if (message.t === "late") for (const { id } of message.outcomes) this.#over.add(id);
      if (message.t === "answer") this.#answered(tab, message);
      post(message, transfer);
    };
    tab.port = channel.other;
    tab.leaveHub = () => channel.close();
    this.hub.connect(channel.one);
    const read = channel.one.onmessage;
    channel.one.onmessage = (event) => {
      if (event.data.t === "holder") tab.attached = true;
      const write = event.data.t === "call" && event.data.op === "write" && this.writes.get(event.data.write.id);
      if (write) write.reached = ++this.#seen;
      read(event);
    };
    channel.other.onmessage = ({ data }) => this.#heard(tab, data);
    channel.other.postMessage({ t: "hello", v: TRANSPORT_VERSION, tab: tab.id, person: this.person, viewAs: false, wipes: [] });
    if (this.oneWorker) channel.other.postMessage({ t: "holder-wait", waits: true });
    for (const at of tab.opens) this.#open(tab, at);
  }

  #open(tab, at) {
    const { at: object, code } = this.places[at];
    tab.opens.add(at);
    tab.port.postMessage({ t: "open", object: { ...object, ...code[tab.release].spec } });
  }

  /** The tab names the writes it got no answer to (`DeviceSync.#forgetUnanswered`). */
  #forget(tab) {
    for (const { at, id } of tab.unanswered) tab.port.postMessage({ t: "forget", object: at, ids: [id] });
  }

  /** A tab opens one more of the objects, or closes one it has open. False when it does already, or has no other. */
  look(at, object, opens) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab || !this.places[object] || tab.opens.has(object) === opens || (!opens && tab.opens.size === 1)) return false;
    this.changes++;
    if (opens) {
      this.#open(tab, object);
      this.#forget(tab);
    } else {
      const { key, at: closed } = this.places[object];
      tab.opens.delete(object);
      tab.statuses.delete(key);
      if (object === 0) this.#unwatch(tab);
      tab.port.postMessage({ t: "close", object: closed });
    }
    return true;
  }

  /** The parts a tab uses from now on; its first tab does after a restart too. */
  use(at, used) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab) return false;
    if (tab === this.tabs[0]) this.parts.used = used;
    tab.used = used;
    tab.port.postMessage({ t: "scopes", object: this.places[0].at, used });
    return true;
  }

  /** Whether the replica holds every part its tabs use, but for one no object gives. */
  get complete() {
    if (!this.parts || !this.replica || this.replica.closed) return true;
    return this.#ofReplica().every(({ used = [] }) => used.every((key) => key === NO_PART || this.replica.scopes.has(key)));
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
    this.changes++;
    const held = tab.holder !== null;
    if (leaves && (!held || tab.attached)) {
      // A tab whose replica has no rows asks no hub (`DeviceSync.#write`). The build before left such a write to its tab.
      for (const write of tab.asked.values()) write.left = write.ready && this.build !== "before";
      tab.port.postMessage({ t: "bye" });
      tab.port.onmessage = null;
      this.#unwatch(tab);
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

  /** The tabs with the object open and the release of its replica that is open: the others ask the server. */
  #ofReplica({ key, code, replica } = this.places[0]) {
    return this.tabs.filter((tab) => tab.statuses.has(key) && code[tab.release].spec.schemaVersion === replica?.schemaVersion);
  }

  /** The replica, if the tab's link reads it: not once that stopped for its schema version, though the replica may be open yet, nor while it waits behind a tab of another. */
  #readBy(tab) {
    const { replica } = this;
    return replica && !replica.closed && this.#ofReplica().includes(tab) && !["schema-mismatch", "reload", "waiting"].includes(tab.status?.phase) ? replica : null;
  }

  /** The hub let the replicas go (`DeviceSync.#queueAgain`): the tab waits for the lock behind the others, and the first of them gets it. */
  #yielded(tab, generation) {
    if (tab.holder && tab.generation !== generation) return;
    tab.turn = ++this.#turns;
    if (!tab.holder) return;
    tab.holder.close();
    tab.holder = null;
    this.#releaseDisk();
    this.counts.passed++;
    this.passes++;
    this.hold();
  }

  /** The first tab in the lock's queue gets the replicas: a holder of its own over the disk, on a port the hub is handed. */
  hold() {
    const [tab] = [...this.tabs].sort((a, b) => a.turn - b.turn);
    if (!tab || this.tabs.some((other) => other.holder)) return false;
    const { world, sqlite3 } = this;
    const { ReplicaHolder, ReplicaStore, HOLDER_IMMEDIATE_OPS, serveRpc } = BUILDS[this.build];
    const open = this.build === "now" ? "openReplica" : "openCopy";
    const config = { location: LOCATION, loadSqlite: async () => sqlite3, unusedMs: UNUSED_MS };
    let store = null;
    // A worker that is gone opens and deletes no file, though it was about to.
    let gone = false;
    const { files: all } = this.disk;
    const files = {
      ...all,
      open: (path, urgent) => (gone ? new Promise(() => undefined) : all.open(path, urgent)),
      remove: (path) => {
        if (gone) return;
        // As the store opens, it deletes those unused.
        if (!store) this.#unused(path);
        else if (this.disk.given.most < Number.POSITIVE_INFINITY) this.counts.madeRoom++;
        all.remove(path);
      },
    };
    const holder = new ReplicaHolder({
      openStore: async (mode) => {
        store = await ReplicaStore.open({ mode, sqlite3, files }, config);
        const openReplica = store[open].bind(store);
        store[open] = async (options) => {
          const replica = await openReplica(options);
          if (!gone) Object.assign(this.places.find(({ key }) => key === keyOf(options.object)), { replica, path: replica.path, usedAt: world.now });
          return replica;
        };
        return store;
      },
      fetch: (input, init) => this.#fetch(input, init, tab),
      loadRunner: async (kind) => this.places.find(({ object }) => object.kind === kind).code[tab.release].runner,
    });
    const opens = Object.assign(holder.open.bind(holder), { places: new Map() });
    holder.open = async (args) => {
      const place = this.places.find(({ key }) => key === keyOf(args.object));
      place.named = false;
      const opened = await opens(args);
      const { object } = place;
      opens.places.set(opened.id, place);
      // Given up as the replica opened: too old, or nothing the next release can bring over.
      if (opened.writes) for (const write of this.writes.values()) if (write.object === object && write.saved && !opened.writes.some(({ id }) => id === write.id)) write.givenUp = true;
      if (!gone && keyOf(args.object) === this.places[0].key) {
        this.query = (method) => holder.query({ id: opened.id, method, args: null, caller: this.caller() });
        this.rows = (tables) => holder.rows({ id: opened.id, tables });
      }
      return opened;
    };
    const remember = holder.remember?.bind(holder);
    if (remember)
      holder.remember = (args) => {
        if (!gone && opens.places.has(args.id)) opens.places.get(args.id).named = true;
        return remember(args);
      };
    const forget = holder.forget.bind(holder);
    holder.forget = (args) => {
      for (const id of args.ids) this.#called.delete(id);
      return forget(args);
    };
    const marks = holder.markSent?.bind(holder);
    if (marks)
      holder.markSent = (args) => {
        // They go out though the disk failed (docs/limitations.md).
        for (const id of args.ids) this.#unsaved.add(id);
        marks(args);
        for (const id of args.ids) for (const each of [this.#unsaid, this.#unsaved]) each.delete(id);
      };
    const write = holder.write.bind(holder);
    holder.write = async (args) => {
      const result = await write(args);
      if (!gone && result.local && "value" in result) opens.places.get(args.id).usedAt = world.now;
      return result;
    };
    tab.generation = `${tab.id}-holder-${++this.#holds}`;
    let channel = null;
    tab.holder = {
      /** Gives the hub a port to the worker, as each new hub needs. */
      attach: () => {
        channel?.close();
        channel = world.channel(`${tab.id} holder`, this);
        const ask = channel.one.postMessage;
        channel.one.postMessage = (data, transfer) => {
          if (data.op === "markSent") for (const id of data.args.ids) if (!this.#unsaid.has(id)) this.#unsaid.set(id, world.now);
          ask(data, transfer);
        };
        serveRpc(channel.other, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
        tab.attached = false;
        tab.port.postMessage({ t: "holder", generation: tab.generation }, [channel.one]);
      },
      close: () => {
        gone = true;
        channel.close();
      },
    };
    tab.holder.attach();
    this.counts.holders++;
    return true;
  }

  /** The queries a tab shows, kept as `DeviceSync.watch` keeps them, but for their runs: those are answered at once, so that they take no lane. */
  #watch(tab) {
    tab.watches = WATCHED.map((method) => {
      const watch = { method, runs: 0, spared: 0, given: null, newest: NOTHING_READ, highest: NOTHING_READ, back: null };
      watch.stop = BUILDS.now.watchReplica(
        {
          run: async () => {
            watch.runs++;
            watch.spared = 0;
            const answer = await this.#ask(tab, method);
            if (answer.local) watch.newest = newerOf(watch.newest, answer);
            return answer;
          },
          onChange: (changed) => {
            watch.changed = changed;
            return () => undefined;
          },
          onStatus: (heard) => {
            watch.heard = heard;
            return () => undefined;
          },
        },
        (answer) => {
          if (answer.local && trails(answer, watch.highest)) watch.back = `${tab.id} shows ${method} at ${answer.version} after ${watch.highest.version}`;
          if (answer.local) watch.highest = answer;
          watch.given = answer;
        },
      );
      return watch;
    });
    this.#collect(tab);
  }

  /** The same rows as TanStack DB collections, with a live query over two of them. A tab keeps them as it keeps its queries. */
  #collect(tab) {
    const listeners = { changed: new Set(), heard: new Set(), status: new Set() };
    const listen = (set) => (listener) => (set.add(listener), () => set.delete(listener));
    const source = {
      read: async (tables) => {
        const replica = this.#readBy(tab);
        if (!replica || !this.rows) return { local: false, reason: "not-ready" };
        if (tab.status?.phase === "stalled") return { local: false, reason: "unavailable" };
        this.#look(() => replica.scopes);
        // One that fails is tried again in a while.
        tab.fed.failed = true;
        const answer = await this.#read(() => this.rows(tables));
        tab.fed.failed = !answer.local && answer.reason === "unavailable";
        if (answer.local) {
          this.counts.fed += Object.values(answer.tables).filter((rows) => rows.whole === false).length;
          tab.fed.newest = newerOf(tab.fed.newest, answer);
        }
        return structuredClone(answer);
      },
      onChange: listen(listeners.changed),
      onStatus: listen(listeners.heard),
    };
    const tables = replicaTables({ key: tab.id, feedRows: (listener) => feedRows(source, listener), subscribe: listen(listeners.status), holdScope: () => ({ release() {} }) });
    const cards = createCollection(tables.collection({ table: "cards", getKey: (card) => card.id }));
    const tags = createCollection(tables.collection({ table: "card_tags", getKey: ({ card_id, tag }) => `${card_id} ${tag}` }));
    const tagged = createLiveQueryCollection((q) => q.from({ tag: tags }).join({ card: cards }, ({ tag, card }) => eq(tag.card_id, card.id), "inner").select(({ tag, card }) => ({ id: card.id, tag: tag.tag, body: card.body })));
    tagged.subscribeChanges(() => undefined);
    const tell = (set) => (...args) => set.forEach((listener) => listener(...args));
    tab.fed = { cards, tags, tagged, newest: NOTHING_READ, failed: false, changed: tell(listeners.changed), heard: tell(listeners.heard), status: tell(listeners.status), stop: () => [tagged, cards, tags].forEach((collection) => void collection.cleanup()) };
  }

  /** How a tab's collections differ from the replica. */
  #unfed({ id, fed }) {
    const { db, shown, rowChanges } = this.replica;
    if (!fed || fed.failed || trails({ version: shown, point: rowChanges.point }, fed.newest) || [fed.cards, fed.tags].some(({ status }) => status !== "ready")) return null;
    this.counts.refed++;
    const plain = (rows) => JSON.stringify(rows.map((row) => JSON.stringify(row)).sort());
    const held = {
      cards: fed.cards.toArray.map((card) => [card.id, card.owner, card.body]),
      tags: fed.tags.toArray.map((tag) => [tag.card_id, tag.tag]),
      tagged: fed.tagged.toArray.map((tag) => [tag.id, tag.tag, tag.body]),
    };
    const now = {
      cards: db.selectArrays("SELECT id, owner, body FROM cards"),
      tags: db.selectArrays("SELECT card_id, tag FROM card_tags"),
      tagged: db.selectArrays("SELECT c.id, t.tag, c.body FROM card_tags t JOIN cards c ON c.id = t.card_id"),
    };
    for (const name of Object.keys(now)) if (plain(held[name]) !== plain(now[name])) return `${id} has its ${name} as ${plain(held[name])}, and the replica as ${plain(now[name])}`;
    return null;
  }

  #unwatch(tab) {
    for (const watch of tab.watches) watch.stop();
    tab.watches = [];
    tab.fed?.stop();
    tab.fed = null;
  }

  /** As the link answers (`ObjectLink.query`). */
  async #ask(tab, method) {
    const replica = this.#readBy(tab);
    if (!replica || !this.query) return { local: false, reason: "not-ready" };
    if (tab.status?.phase === "stalled") return { local: false, reason: "unavailable" };
    // Read once and kept: not one of the disk's statements.
    this.#look(() => replica.scopes);
    return this.#read(() => this.query(method));
  }

  async #read(run) {
    try {
      return await run();
    } catch {
      const { hub } = this;
      if (!this.#rereads)
        setTimeout(() => {
          this.#rereads = false;
          if (this.hub === hub) for (const tab of this.tabs) this.#heard(tab, { t: "changed", tables: [] });
        }, 1_000);
      this.#rereads = true;
      return { local: false, reason: "unavailable" };
    }
  }

  /** What a tab shows and the replica no longer says, once nothing is on its way. A replica that syncs again may trail what was shown. */
  async outdated() {
    if (this.build !== "now" || this.world.busy(this) || this.#rereads) return null;
    for (const tab of this.tabs) {
      if (tab.fed && (await this.#ask(tab, "how many cards")).local) {
        const wrong = this.#look(() => this.#unfed(tab));
        if (wrong) return wrong;
      }
      for (const watch of tab.watches) {
        if (watch.back) return watch.back;
        const now = await this.#ask(tab, watch.method);
        const { given, newest } = watch;
        // One that its rules kept off the replica stays with the object (`watchReplica`), also when the person's role changes.
        if (!now.local || !given || trails(now, newest) || ["unruled", "unscoped"].includes(given.reason)) continue;
        this.counts.reread++;
        if (watch.spared) this.counts.spared++;
        watch.spared = 0;
        if (!given.local || JSON.stringify(given.value) !== JSON.stringify(now.value)) return `${tab.id} shows ${watch.method} as ${JSON.stringify(given)}, and the replica says ${JSON.stringify(now)}`;
      }
    }
    return null;
  }

  #heard(tab, message) {
    const place = this.places.find(({ key }) => key === message.object) ?? this.places[0];
    // Closed since: it was on its way.
    if (message.t === "status" && !tab.opens.has(this.places.indexOf(place))) return;
    if (message.t === "status" && message.status.phase === "reload" && this.oneWorker && tab.release === 2) this.problems.push(["told", `${tab.id} has the newest release and is told to reload`]);
    if (place !== this.places[0]) {
      if (message.t === "status") return void tab.statuses.set(place.key, message.status);
      // No tab shows its rows.
      if (["changed", "scopes"].includes(message.t)) return;
    }
    switch (message.t) {
      case "changed":
        tab.fed?.changed(message.tables, message.changedRows);
        for (const watch of tab.watches) {
          const { runs } = watch;
          watch.changed(message.tables, message.changedRows);
          if (watch.runs === runs && watch.given?.local && watch.given.tables.some((table) => message.tables.includes(table))) watch.spared++;
          else if (watch.runs > runs) this.counts.reran++;
        }
        return;
      case "state":
        tab.fed?.heard(false);
        for (const watch of tab.watches) watch.heard(false);
        return;
      case "token?":
        // No connection, no token: the page's own request fails too.
        return tab.port.postMessage({ t: "token", id: message.id, ...(this.online ? { token: this.#token() } : { token: null, error: "offline" }) });
      case "status":
        if (tab === this.tabs[0]) this.log?.(`${this.name} status ${JSON.stringify(message.status)}`);
        // A query goes to the hub after the tab opened the object there, and so do these: from here on the tab hears of changes.
        if (!tab.status && this.build === "now") this.#watch(tab);
        tab.statuses.set(place.key, message.status);
        for (const watch of tab.watches) watch.heard(message.status.phase === "stalled");
        tab.fed?.status(message.status);
        tab.fed?.heard(message.status.phase === "stalled");
        return;
      case "holder-yielded":
        return this.#yielded(tab, message.generation);
      case "scopes":
        tab.held = message.held;
        tab.fed?.heard(true);
        for (const watch of tab.watches) watch.heard(true);
        return;
      case "answer":
        tab.answers.get(message.id)?.(message);
        return void tab.answers.delete(message.id);
      case "settled": {
        const write = this.writes.get(message.id);
        if (!write) return void this.problems.push(["told", `${message.id} settled, which no one made`]);
        if (write.heard) this.problems.push(["told", `${write.method} ${message.id} settled twice: ${JSON.stringify([write.heard, message])}`]);
        // The build before says only whether it was saved.
        write.heard = { ...message, outcome: message.outcome ?? (message.ok ? "confirmed" : "refused") };
        // The build before may tell of a refusal that no replica has recorded.
        write.unrecorded = this.build === "before";
        if (write.heard.outcome === "unknown") this.counts.unknown++;
        if (write.heard.outcome === "kept") this.counts.kept++;
        return;
      }
      case "checked":
        this.counts.checksums++;
        if (message.mismatches.length) this.problems.push(["replica", `${this.name} differs at ${message.version}: ${JSON.stringify(message.mismatches)}`]);
        return;
      case "late":
        for (const outcome of message.outcomes) {
          const write = this.writes.get(outcome.id);
          if (!write || write.late) continue;
          write.late = outcome;
          this.counts.late++;
          if (outcome.outcome === "unknown") this.counts.unknown++;
          if (outcome.error?.code === "too_old_schema") this.counts.unfit++;
        }
        return;
    }
  }

  #token() {
    return fakeToken({ sub: this.person, exp: Math.floor((this.world.now + TOKEN_MS) / 1000) });
  }

  /** An instant write in a tab, as `ReplicaHandle.write` sends it. */
  write(at, method, planned, id, object = 0) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab) return;
    // Another it has open, when it hasn't that one.
    const place = this.places[tab.opens.has(object) ? object : [...tab.opens][0]];
    const args = argsIn(place.object.releases[tab.release].form, method, planned);
    const call = ++this.#calls;
    const write = { id, method, args, object: place.object, at: place.at, accepted: false, heard: null, late: null, tab, ready: (tab.statuses.get(place.key)?.version ?? null) !== null };
    this.writes.set(id, write);
    tab.asked.set(call, write);
    tab.answers.set(call, ({ value }) => {
      if (value?.local && "value" in value) {
        write.accepted = true;
        write.life = value.life;
        write.now = value.now;
        this.counts.accepted++;
      } else write.refused = true;
    });
    tab.port.postMessage({ t: "call", id: call, op: "write", object: place.at, write: { id, method, args } });
  }

  /** `ReplicaHandle.cancelWrite` for one of the writes no one was told of; false when there is none. */
  cancel(at) {
    const open = [...this.writes.values()].filter((write) => write.accepted && !write.heard && !write.late);
    const write = open[Math.floor(at * open.length)];
    const [tab] = this.tabs;
    if (!write || !tab || this.build === "before") return false;
    const call = ++this.#calls;
    // Until it hears, it may be gone already: a browser that closes meanwhile has no one to tell.
    write.cancelling = (write.cancelling ?? 0) + 1;
    tab.answers.set(call, ({ value }) => {
      write.cancelling--;
      if (value !== true) return;
      write.cancelled = true;
      this.counts.cancelled++;
    });
    tab.port.postMessage({ t: "call", id: call, op: "cancel", object: write.at, write: write.id });
    return true;
  }

  /** The hub answered a tab, which may have closed and never read it. */
  #answered(tab, { id, value }) {
    const write = tab.asked.get(id);
    if (!write) return;
    tab.asked.delete(id);
    if (value?.local && "value" in value) write.saved = ++this.#seen;
    // Told to send it another way, just before it closed: nobody did (docs/limitations.md).
    if (!value?.local) write.left = false;
    else if ("value" in value && write.left) write.accepted = true;
  }

  wake() {
    this.tabs[0]?.port.postMessage({ t: "wake" });
  }

  // ---- The network ------------------------------------------------------------------

  #openSocket(hub, { object, key }, protocols, handlers) {
    const { world } = this;
    return new Promise((resolve, reject) => {
      if (this.hub !== hub || !this.online) return reject(new Error("offline"));
      const up = world.lane(`${this.name} up`, this);
      const down = world.lane(`${this.name} down`, this);
      let ws = null;
      let open = true;
      let opened = false;
      const connection = {
        /** The schema version its link asked in. */
        schema: null,
        key,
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
            if (/^{"t":"error","id"/.test(data)) this.refusalsSent++;
            world.send(down, () => {
              this.log?.(`${this.name}    reads ${data.slice(0, 80)}`);
              if (!open) return;
              const { t, id } = data.startsWith("{") ? JSON.parse(data) : {};
              if (t === "error" && id) {
                this.refusalsRead++;
                this.#refusals.add(id);
              }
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
              if (t === "sync") connection.schema = JSON.parse(data).schema.split(":")[0];
              const { release } = object;
              if (t === "mut" && this.build === "now" && connection.schema !== object.releases[release].schemaVersion && object.sockets.has(ws))
                this.problems.push(["schema", `${id} goes to an object of release ${release} as one of ${connection.schema} wrote it`]);
              // One that ran goes out again for its receipt, and may be refused when the object started over since.
              const { heard, unrecorded } = (t === "mut" && this.writes.get(id)) || {};
              if (heard?.outcome === "refused" && !unrecorded) this.problems.push(["told", `${id} is sent again after its person heard that it was refused`]);
              if (t === "mut" && this.build === "now" && this.#refusals.has(id) && !object.everRan.has(id)) this.problems.push(["told", `${id} is sent again after its refusal`]);
              if (t === "mut" && this.build === "now") {
                const place = this.places.find((each) => each.object === object);
                const write = this.writes.get(id);
                if (write) {
                  write.alone ||= !place.replica || place.replica.closed;
                  write.unanswered ||= this.#unsaved.has(id) || world.now - (this.#unsaid.get(id) ?? world.now) >= BUILDS.now.HOLDER_STALL_MS;
                }
                const older = this.#olderThan(id);
                if (older) this.problems.push(["order", `${id} goes out ahead of ${older.id}, which the replica had before it was made`]);
              }
              if (t === "mut") this.#sent.add(id);
              world.send(up, () => object.receive(ws, data));
            },
            close: () => connection.cut(false),
          });
        });
        if (ws) object.opened(ws);
      });
    });
  }

  /**
   * The hub ends, and with it what it alone knew (docs/limitations.md): that a write went out while no tab had the
   * replica open, or the one that had didn't answer or its disk failed, or was refused while none had. A tab that
   * hasn't heard yet that another took its write back sends it again.
   */
  #hubForgets() {
    for (const write of this.writes.values()) if (write.cancelled && !write.heard && this.tabs.includes(write.tab)) write.resent = true;
    for (const { object, replica, path } of this.places) {
      if (this.disk.files.list().includes(path))
        for (const write of this.writes.values()) if (write.object === object && write.heard?.outcome === "refused" && write.alone) write.unrecorded = true;
      const recorded = replica && !replica.closed ? this.#look(() => replica.savedWrites.all()).filter(({ sent }) => sent !== false).map(({ id }) => id) : [];
      for (const write of this.writes.values()) if (write.object === object && (write.alone || write.unanswered) && !recorded.includes(write.id)) write.unmarked = true;
    }
    this.#unsaid.clear();
    this.#unsaved.clear();
  }

  /** A write that waits in the replica of the same object, that this one may build on, and that the object hasn't been sent. */
  #olderThan(id) {
    const write = this.writes.get(id);
    if (!write?.reached) return null;
    // `refused`: its tab sends it another way.
    const ended = (other) => other.refused || other.givenUp || (other.heard && other.heard.outcome !== "kept") || other.late || this.posted.has(other.id) || this.#over.has(other.id) || other.undone || other.cancelled || other.cancelling;
    return [...this.writes.values()].find((other) => other.object === write.object && other.saved < write.reached && !this.#sent.has(other.id) && !ended(other)) ?? null;
  }

  /** `from`: the tab whose worker asks, which takes the request with it when it closes. */
  #fetch(input, init, from = null) {
    const { world } = this;
    const { object } = this.#placeAt(input);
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
        const { status, body, next } = object.request(url.pathname, token, init?.body, new Headers(init?.headers).get("accept"));
        if (next) return this.#pages(lane, connection, next, resolve, reject);
        const text = JSON.stringify(body);
        world.send(lane, () => {
          this.#connections.delete(connection);
          world.close(lane);
          resolve({ ok: status < 300, status, json: async () => JSON.parse(text), text: async () => text });
        });
      });
    });
  }

  /** A body that comes a line at a time, each read by the object when its turn comes. */
  #pages(lane, connection, next, resolve, reject) {
    const { world } = this;
    let controller;
    const end = () => {
      this.#connections.delete(connection);
      world.close(lane);
    };
    const stream = new ReadableStream({ start: (given) => void (controller = given), cancel: end });
    connection.cut = () => {
      end();
      // Before the answer began, or in the middle of it.
      reject(new Error("cut"));
      controller.error(new Error("cut"));
    };
    const encoder = new TextEncoder();
    const read = () => {
      let text;
      try {
        text = next();
      } catch {
        return world.send(lane, () => connection.cut());
      }
      world.send(lane, () => {
        if (text) return controller.enqueue(encoder.encode(text));
        end();
        controller.close();
      });
      if (text) world.send(lane, read);
    };
    world.send(lane, () => {
      resolve({ ok: true, status: 200, body: stream });
    });
    world.send(lane, read);
  }

  /** `heard` false: the connection died without a close, and only a ping finds out. */
  cut(heard = true) {
    for (const connection of [...this.#connections]) connection.cut(heard);
  }

  get connected() {
    return [...this.#connections].some((connection) => connection.up);
  }

  #connectedTo({ key }) {
    return [...this.#connections].some((connection) => connection.key === key);
  }

  // ---- What it says and holds ----------------------------------------------------------

  /** The object's replica is current by its own word, with nothing on its way and no write waiting. */
  quiet(place = this.places[0]) {
    return this.#look(() => this.#quiet(place));
  }

  #look(read) {
    this.#looking = true;
    try {
      return read();
    } finally {
      this.#looking = false;
    }
  }

  #quiet(place) {
    const { replica } = place;
    const status = this.#ofReplica(place)[0]?.statuses.get(place.key);
    if (!replica || replica.closed || !this.#connectedTo(place) || status?.phase !== "current") return false;
    return !this.world.busy(this) && replica.pending === 0 && replica.undo.writes().length === 0;
  }

  /**
   * The writes that wait and that the replica's rows don't show. One the
   * object ran is left out: a later commit may have written over it. So is
   * one to a card that was gone, made again since by a write after it.
   */
  unseen({ replica, object, named } = this.places[0]) {
    // While a snapshot comes in pages nothing is read of it.
    if (!replica || replica.closed || replica.shown === null) return [];
    return this.#look(() =>
      replica.savedWrites.all().filter(({ id, method, args, caller }, at, list) => {
        if (caller) this.#called.add(id);
        if (method !== "cards.append" || object.everRan.has(id)) return false;
        // Left by a tab that never had a token: until one names the person nothing runs, and nobody can read the replica either.
        // One that a tab sent to a hub that restarted before the replica had it runs once the hub has said as whom (`remember`).
        if (caller === null && !this.#called.has(id) && (!named || replica.lastCaller?.() === null)) return false;
        // Its part went before it did, or comes again after a snapshot.
        if (this.parts && !replica.scopes.has(scopeKey({ scope: "card", args: args.card ?? args.id }))) return false;
        // Made by the next release, for an object still of this one: this code can't bring it over, and the object says what becomes of it.
        if (replica.schemaVersion === object.releases[1].schemaVersion && "card" in args) return false;
        // The build before keeps one of the release before as it was, which doesn't run any more, and calls it one of the next.
        if (this.writes.get(id)?.undone && !args[this.release === 1 ? "id" : "card"]) return false;
        const marks = replica.db.selectValue("SELECT body FROM cards WHERE id = ?", [args.card ?? args.id])?.split("+");
        if (!marks || marks.includes(args.mark)) return false;
        return !list.slice(at + 1).some((later) => later.method === "cards.create" && later.args.mark === marks[0]);
      }),
    );
  }

  /** How the replica differs from what the person may see now. */
  differences(place = this.places[0]) {
    return this.#look(() => this.#differences(place));
  }

  #differences({ replica, object }) {
    const visible = object.visible(this.caller());
    const found = [];
    for (const table of RULED) {
      const allowed = visible.get(table);
      const columns = allowed?.columns.length ? allowed.columns : ["rowid"];
      const held = replica.db.selectArrays(`SELECT ${columns.map((column) => `"${column}"`).join(", ")} FROM "${table}"`).map((row) => JSON.stringify(row));
      const want = allowed ? [...object.within(replica.scopes, table, allowed.rows).values()] : [];
      const [a, b] = [held.sort().join("\n"), want.sort().join("\n")];
      if (a !== b) found.push(`${table}: holds [${held.join(" ")}], may see [${want.join(" ")}]`);
    }
    for (const { held = [], id } of this.parts ? this.#ofReplica() : [])
      if ([...held].sort().join() !== [...replica.scopes].sort().join()) found.push(`${id} was told it holds [${held.join(" ")}], and it holds [${[...replica.scopes].join(" ")}]`);
    return found;
  }
}
