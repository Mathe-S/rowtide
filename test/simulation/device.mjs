import { feedRows } from "../../src/browser/rows-feed.ts";
import * as browser from "../../src/browser/index.ts";
import { deviceRunner } from "../../src/drizzle/index.ts";
import * as previous from "../support/previous.mjs";
import { diskFiles } from "../support/replicas.mjs";
import { createHub, fakeToken, LOCATION, TAB_LOCK_PREFIX, TRANSPORT_VERSION } from "../support/transport/app.mjs";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { scopeKey } from "../../src/core/index.ts";
import { replicaTables } from "../../src/tanstack-db/index.ts";
import { argsIn, definition, identityOf, migrateWrite, NO_PART, RELEASES, RELEASES_IN_PARTS, RULED, WATCHED, watchedRunner } from "./definition.mjs";

/**
 * A browser of a simulated run: one person, a disk that outlives it, the
 * package's hub, and tabs, one of which holds the replicas in the package's
 * holder over SQLite WebAssembly. Its sockets, requests and ports are lanes
 * of the world; `cut`, `kill` and the rest are what a run does to it.
 */

const ORIGIN = "https://app.example";
const TOKEN_MS = 10 * 60_000;
const UNUSED_MS = 30 * 24 * 60 * 60_000;
const OBJECT = { kind: definition.kind, name: "home" };
/** What each release of the application gives a page: its spec and its device code. */
const codeOf = (releases) => Object.fromEntries(
  Object.entries(releases).map(([release, { definition: its, schemaVersion }]) => [
    release,
    { spec: { ...OBJECT, schemaVersion, migrations: its.migrations }, runner: { ...deviceRunner(its), ...watchedRunner(its), ...(release === "2" ? { migrateWrite } : {}) } },
  ]),
);
const CODE = codeOf(RELEASES);
const CODE_IN_PARTS = codeOf(RELEASES_IN_PARTS);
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

  /** `parts`: those its first tab uses, when the object sends its cards in parts, and how long one is kept after. */
  constructor(world, sqlite3, object, index, person, counts, build = "now", parts = null) {
    this.code = object.parts ? CODE_IN_PARTS : CODE;
    this.parts = parts;
    this.build = build;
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
    // A replica not opened for that long is deleted, with what waits in it (docs/limitations.md).
    if (this.#started !== null && this.world.now - this.#started > UNUSED_MS) this.#undo();
    this.#started = this.world.now;
    if (this.release !== this.site) {
      this.counts.releases++;
      this.release = this.site;
      // The build before drops what waited when the schema changes.
      if (this.build === "before") this.#undo();
    }
    this.wasBefore ||= this.build === "before";
    const hub = createHub({
      Hub: BUILDS[this.build].SyncHub,
      app: { callerOf: (_token, person) => asCaller(person), reachable: async () => this.online, ...(this.parts ? { scopeMs: this.parts.keepMs } : {}) },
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
      online: () => this.online || this.serverDown,
    });
    this.hub = hub;
    for (let at = 0; at < tabs; at++) this.newTab();
    this.hold();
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

  /** The page does what it was asked: it loads the site again. False when it wasn't asked. */
  reload() {
    if (!this.hub) return false;
    const at = this.tabs.findIndex((tab) => tab.status?.phase === "reload");
    if (at < 0) return false;
    if (this.oneWorker) {
      const { asked } = this.tabs[at];
      const held = this.closeTab(at, true);
      // It closed before it could send these another way (docs/limitations.md).
      for (const write of asked.values()) write.left = false;
      this.newTab();
      if (held) this.hold();
      return true;
    }
    this.stop();
    this.start();
    return true;
  }

  #releaseDisk() {
    this.replica = null;
    this.query = null;
    this.rows = null;
    this.failAfter = null;
    this.disk.files.release();
  }

  // ---- Tabs ------------------------------------------------------------------------

  newTab() {
    const { world } = this;
    const release = this.oneWorker ? this.site : this.release;
    if (this.tabs.some((other) => other.release !== release)) this.counts.beside++;
    const id = `${this.name}-tab-${++this.#tabs}`;
    const channel = world.channel(`${id} port`, this);
    const post = channel.one.postMessage;
    channel.one.postMessage = (message, transfer) => {
      if (message.t === "settled" && message.outcome !== "kept") this.posted.add(message.id);
      if (message.t === "answer") this.#answered(tab, message);
      post(message, transfer);
    };
    const tab = { id, release, turn: ++this.#turns, port: channel.other, holder: null, status: null, answers: new Map(), asked: new Map(), attached: false, end: null, watches: [] };
    tab.end = () => {
      this.#unwatch(tab);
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
    if (this.oneWorker) channel.other.postMessage({ t: "holder-wait", waits: true });
    channel.other.postMessage({ t: "open", object: this.code[release].spec });
    this.tabs.push(tab);
    if (this.parts && this.tabs.length === 1) this.use(0, this.parts.used);
    return tab;
  }

  /** The parts a tab uses from now on; its first tab does after a restart too. */
  use(at, used) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab) return false;
    if (tab === this.tabs[0]) this.parts.used = used;
    tab.used = used;
    tab.port.postMessage({ t: "scopes", object: OBJECT, used });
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

  /** The tabs with the release of the replica that is open: the others ask the server. */
  #ofReplica() {
    return this.tabs.filter((tab) => this.code[tab.release].spec.schemaVersion === this.replica?.schemaVersion);
  }

  /** The replica, if the tab's link reads it: not once that stopped for its schema version, though the replica may be open yet. */
  #readBy(tab) {
    const { replica } = this;
    return replica && !replica.closed && this.#ofReplica().includes(tab) && !["schema-mismatch", "reload"].includes(tab.status?.phase) ? replica : null;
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
    const holder = new ReplicaHolder({
      openStore: async (mode) => {
        store = await ReplicaStore.open({ mode, sqlite3, files: this.disk.files }, config);
        const openReplica = store[open].bind(store);
        store[open] = async (options) => {
          const replica = await openReplica(options);
          if (tab.holder) this.replica = replica;
          return replica;
        };
        return store;
      },
      fetch: (input, init) => this.#fetch(input, init, tab),
      loadRunner: async () => this.code[tab.release].runner,
    });
    const opens = holder.open.bind(holder);
    holder.open = async (args) => {
      const opened = await opens(args);
      if (tab.holder) {
        this.query = (method) => holder.query({ id: opened.id, method, args: null, caller: this.caller() });
        this.rows = (tables) => holder.rows({ id: opened.id, tables });
      }
      return opened;
    };
    const channel = world.channel(`${tab.id} holder`, this);
    serveRpc(channel.other, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
    tab.attached = false;
    tab.generation = `${tab.id}-holder-${++this.#holds}`;
    tab.port.postMessage({ t: "holder", generation: tab.generation }, [channel.one]);
    tab.holder = { close: () => channel.close() };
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
        tab.status = message.status;
        if (message.status.phase === "reload" && this.oneWorker && tab.release === 2) this.problems.push(["told", `${tab.id} has the newest release and is told to reload`]);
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
  write(at, method, planned, id) {
    const tab = this.tabs[at % this.tabs.length];
    if (!tab) return;
    const args = argsIn(tab.release, method, planned);
    const call = ++this.#calls;
    const write = { id, method, args, accepted: false, heard: null, late: null, tab, ready: (tab.status?.version ?? null) !== null };
    this.writes.set(id, write);
    tab.asked.set(call, write);
    tab.answers.set(call, ({ value }) => {
      if (value?.local && "value" in value) {
        write.accepted = true;
        write.life = value.life;
        this.counts.accepted++;
      } else write.refused = true;
    });
    tab.port.postMessage({ t: "call", id: call, op: "write", object: OBJECT, write: { id, method, args } });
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
    tab.port.postMessage({ t: "call", id: call, op: "cancel", object: OBJECT, write: write.id });
    return true;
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
        /** The schema version its link asked in. */
        schema: null,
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
              if (t === "mut" && this.build === "now" && connection.schema !== this.code[release].spec.schemaVersion && object.sockets.has(ws))
                this.problems.push(["schema", `${id} goes to an object of release ${release} as one of ${connection.schema} wrote it`]);
              // One that ran goes out again for its receipt, and may be refused when the object started over since.
              const { heard, unrecorded } = (t === "mut" && this.writes.get(id)) || {};
              if (heard?.outcome === "refused" && !unrecorded) this.problems.push(["told", `${id} is sent again after its person heard that it was refused`]);
              if (t === "mut" && this.build === "now" && this.#refusals.has(id) && !object.everRan.has(id)) this.problems.push(["told", `${id} is sent again after its refusal`]);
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
    const status = this.#ofReplica()[0]?.status;
    if (!this.replica || this.replica.closed || !this.connected || status?.phase !== "current") return false;
    return !this.world.busy(this) && this.replica.pending === 0 && this.replica.undo.writes().length === 0;
  }

  /**
   * The writes that wait and that the replica's rows don't show. One the
   * object ran is left out: a later commit may have written over it. So is
   * one to a card that was gone, made again since by a write after it.
   */
  unseen() {
    // While a snapshot comes in pages nothing is read of it.
    if (!this.replica || this.replica.closed || this.replica.shown === null) return [];
    return this.#look(() =>
      this.replica.savedWrites.all().filter(({ id, method, args }, at, list) => {
        if (method !== "cards.append" || this.object.everRan.has(id)) return false;
        // Its part went before it did, or comes again after a snapshot.
        if (this.parts && !this.replica.scopes.has(scopeKey({ scope: "card", args: args.card ?? args.id }))) return false;
        // Made by the next release, for an object still of this one: this code can't bring it over, and the object says what becomes of it.
        if (this.replica.schemaVersion === this.code[1].spec.schemaVersion && "card" in args) return false;
        // The build before keeps one of the release before as it was, which doesn't run any more, and calls it one of the next.
        if (this.writes.get(id)?.undone && !args[this.release === 1 ? "id" : "card"]) return false;
        const marks = this.replica.db.selectValue("SELECT body FROM cards WHERE id = ?", [args.card ?? args.id])?.split("+");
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
    const { replica, object } = this;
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
