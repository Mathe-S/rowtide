import type { ReplicaObject } from "../core/index.js";
import type { LinkWire, OpenSocket, SocketChannels } from "./link-wire.js";
import type { ReplicaMode, ReplicaStatus, DeviceObjectSpec, HubMessage, HubState, MadeWrite, TabMessage, TabWrite } from "./messages.js";
import { objectKeyOf, objectPath } from "./endpoints.js";
import { betterHolders } from "./holder-rank.js";
import { isNewer, ObjectLink, type HolderHandle, type LinkHost } from "./object-link.js";
import { HOLDER_GONE, RpcClient, RpcError } from "./rpc.js";
import { TokenSource, type TokenClock } from "./session-tokens.js";

/**
 * The hub of replicas:
 * it runs in the shared worker, one per origin and worker file, or, where
 * there is no `SharedWorker`, in the holding tab itself.
 *
 * ```text
 * tab ──┐ port                              ┌─ socket per object (ObjectLink)
 * tab ──┼──────── hub: sessions, tokens, ───┤
 * tab ──┘         pending writes, routing   └─ snapshot URLs on the page's origin
 *   │                    │ MessagePort
 *   └─ holder tab ─ dedicated worker: ReplicaHolder → ReplicaStore → SQLite replicas
 * ```
 *
 * - **Tabs** connect with `hello` (person, "view as", the sign-out record),
 *   open and close objects, answer `token?` asks, and receive state,
 *   statuses and change notices for the objects they opened. Each tab holds
 *   a lock named for it, which the hub waits on to learn it closed.
 * - **Session.** One person and replica mode at a time: `memory` when any tab
 *   or token says "view as", else `saved`. A hello for another person
 *   ends the session (the earlier person's replicas are deleted) and the newer
 *   tab's starts; so do sign-out and a token that is gone.
 * - **Holder.** The tab with the holder lock hands over a port to its SQLite
 *   worker. A new holder gets a new generation; each link reopens its replica
 *   under it and sends `sync` on the socket it kept. Owed wipes run first.
 * - **Wipes**: `forbidden` deletes one replica; sign-out, a token
 *   that is gone and another person delete the person's replicas, and tabs
 *   send the sign-out record they keep so a sign-out with
 *   no holder alive is finished by the next. A schema mismatch empties the
 *   replica; replicas unused for 30 days go when the saved
 *   store opens.
 * - **Restarts.** WebKit restarts a shared worker whose hosting page closed
 *   and reconnects the other pages' ports to the new one. Every new port is
 *   asked `hello?`, and tabs that already said hello say it again, with
 *   their opens and the holder's port; the new hub then works as after a
 *   hand-over, but with new sockets. The pending writes the old hub kept are
 *   gone with it, so each tab keeps the writes it made until they settle and
 *   sends them again (`resend`) under their first IDs and `now`.
 *   A worker that crashed reconnects no one: the hub holds a lock the tabs
 *   wait on (`hub`), and a tab granted it starts the worker again.
 * - **Builds.** A shared worker is known by its script URL and name. After a
 *   deploy that changed them, tabs of the old build keep the old hub; the holder lock is one
 *   for all builds, so only the hub whose tab holds it has replicas, and tabs
 *   of the other build see `holder: false`: their queries answer not ready
 *   and the hooks read live. The build whose page was opened last asks for
 *   the replicas (`hand-over.ts`), and the holding tab then asks its hub to
 *   let go (`holder-yield`): the hub does once no write waits or runs, and
 *   tells every tab, so those waiting for the lock step behind the asking one. A tab whose transport version isn't this
 *   hub's is told `ended: "other-build"` and keeps live queries.
 * - **Schema versions.** A deploy that changed only the migrations or rules
 *   leaves the worker's file as it was, and tabs of both builds are on this
 *   hub, each with the spec of its own code. An object has one replica file,
 *   so one link, of one version (`#versionFor`): the one the object last named.
 *   A deploy drops the link's socket, and the next one hears the new version:
 *   until then the tabs of the build before keep their replica. When the
 *   version changes, a new link takes the place of the old one, whose waiting
 *   writes stay in the file for the other build's code to bring over. The tabs
 *   of another version read `waiting` and use the server; those with fewer
 *   migrations than the object are told to reload, and no others. The holder's
 *   code must be of the link's version too, and a deploy reaches one object
 *   after the other: the replicas belong with the tab whose code does the most
 *   for those in use (`holder-rank.ts`), and the hub lets go of a holder only for
 *   one that does more (`#passHolder`). A write that reaches the hub when no
 *   link of its tab's version runs is handed to the one that does (`#handOver`).
 * - **Instant writes** run in the holder's replica as the
 *   session's person and wait in the object's link,
 *   which tells the tab that made each one when it settles and every tab of
 *   the object how many wait (`writes`, for the leave warning and the
 *   lost-connection state).
 * - **Queries** run in the holder over the replica, as the person
 *   the session's token names (`#caller`), and answer with the replica's
 *   version; the link notifies `changed` only after a message's
 *   transaction committed, so a rerun never sees one half applied.
 */

/** A tab that doesn't answer a token ask in this time is passed over. */
const TOKEN_ASK_MS = 15_000;
/** A tab that hasn't answered by now may be frozen: the next one is asked too, and the first answer is taken. */
const TOKEN_HEDGE_MS = 1_500;

/** How long a tab's ask to let go holds without being repeated: longer than an asking tab's longest wait between asks. */
const YIELD_ASK_MS = 2 * 60_000;

/** How long a returning person's replicas wait for a token before they go on as the caller the last one named. */
const CALLER_WAIT_MS = 1_000;

/** How long a session goes on without a token, unless the host says otherwise. */
export const DEFAULT_OFFLINE_MS = 7 * 24 * 60 * 60_000;

/** What the application supplies: its names, socket protocol, addresses and what its tokens say. */
export type HubApp<Caller> = {
  /** Bumped when the tab and hub messages change shape; a tab and a hub of different builds don't talk. */
  transportVersion: number;
  /** A shared worker's hub holds this prefix and a random ID as a Web Lock while it lives. */
  hubLockPrefix: string;
  /** Each tab holds this prefix and its ID as a Web Lock while it lives. */
  tabLockPrefix: string;
  wire: LinkWire;
  /** The application's own channels on a link's socket; `tell` posts to one tab. */
  channels(tell: (tab: string, message: HubMessage) => void): SocketChannels;
  /** An object's socket address for a page at `origin`. */
  socketUrl(object: ReplicaObject, origin: string): string;
  /** The absolute URL of a path the object named, or null when a token must not go to it. */
  snapshotUrl(path: string, origin: string): string | null;
  /**
   * Where a returning replica asks for its catch-up while its socket opens: an
   * absolute URL, sent the session's token, or null for the socket alone.
   * When left out, `snapshotUrl` of `/live/<kind>/<name>/catch-up`.
   */
  catchUpUrl?(object: ReplicaObject, origin: string): string | null;
  /**
   * Whether the server answers at all, asked when an object's socket has been
   * down for five seconds though the device says it is online. When it does,
   * reads and new writes go to the server (`stalled`). When it doesn't, the
   * replica goes on as if offline: it answers, and writes wait in it. Left
   * out, a device that says it is online is believed.
   */
  reachable?(object: ReplicaObject, origin: string, fetcher: typeof fetch | undefined): Promise<boolean>;
  tokenClock: TokenClock;
  /** The person a token names and whether it is a read-only view, read without verifying: they choose local state only. */
  tokenFacts(token: string): { person: string | null; viewAs: boolean };
  /** The caller a replica's queries run as when the token names `person`, else null. The server checks every write again. */
  callerOf(token: string, person: string): Caller | null;
  /**
   * Limits for replicas that save their waiting writes. `maxAgeMs`: a saved
   * write older than this when the replica next opens is not sent (7 days when
   * left out; the server must keep its mutation receipts at least as long,
   * and refuse older writes itself: a tab left open still sends its own).
   * `maxWaiting`: how many may wait while the socket is down (1,000 when
   * left out).
   */
  savedWrites?: { maxAgeMs?: number; maxWaiting?: number };
  /**
   * How long after the last token a saved replica still answers and takes
   * writes when no new one can be had: the device is offline past the token's
   * end, or was started so (7 days when left out; 0 to stop with the
   * token). It is for the same person only, over what the device already
   * holds; the server checks a fresh token before it takes any of the writes.
   */
  offlineMs?: number;
  /**
   * How large an instant write's message may be (512 KB when left out). A
   * larger one isn't run in the replica (`too-large`), since a socket might
   * never take it, and one saved before ends as a late outcome.
   */
  maxWriteBytes?: number;
  /**
   * How long a replica keeps a part of an object's rows (a scope) after the
   * last tab stopped using it, so that coming back shows it at once and
   * offline (7 days when left out). Then it goes, with its rows. Not
   * sooner, unless the device holds as many parts as it may (`MAX_SCOPES`).
   */
  scopeMs?: number;
};

export type HubDeps<Caller> = {
  app: HubApp<Caller>;
  /** The page's origin: sockets and snapshots go to it, unless the application names another host. */
  origin: string;
  openSocket?: OpenSocket;
  /** For returning replicas' catch-up over HTTP while their sockets open; without it, sockets alone catch up. */
  fetch?: typeof fetch;
  /** Web Locks in this scope, to learn when a tab closes; without them, tabs say `bye` on `pagehide`. */
  locks?: Pick<LockManager, "request"> | null;
  random?: () => number;
  /** Harness only: `test:pending` adds a pending write, to check it survives a hand-over. */
  testHooks?: boolean;
  /** Tests: the drop limits for instant writes instead of 200 writes and two minutes. */
  writeLimits?: { writes: number; ms: number };
  /** Tests: how long a holder call may go unanswered before the replica reads as stalled, instead of `HOLDER_STALL_MS`. */
  stallMs?: number;
  /** Tests: how long a replica may hear nothing from its object while online before its reads go there, instead of `BEHIND_READS_MS`. */
  behindMs?: number;
  /** Tests: whether the device is online, instead of `navigator.onLine`. */
  online?: () => boolean;
};

type Port = { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((event: MessageEvent) => void) | null };

type Tab = {
  port: Port;
  id: string | null;
  person: string | null;
  viewAs: boolean;
  /** The objects this tab opened, by key. */
  objects: Map<string, DeviceObjectSpec>;
  /** Each object it ever opened: what it posted last may be read after the hub hears that it went. */
  readonly opened: Map<string, DeviceObjectSpec>;
  /** The parts it uses of each, by the object's key. */
  scopes: Map<string, readonly string[]>;
  ended: HubState["ended"];
  alive: boolean;
  hello: number;
  /** The tab's live channels: channel → object key. */
  live: Map<number, string>;
  /** It waits for the holder lock, or has it (`holder-wait`). */
  waits: boolean;
  /**
   * The schema version of its device code for each kind, as far as it is known:
   * of the kinds it opened, until its worker says otherwise as it holds the replicas
   * (one of 0.3.0-beta.1 doesn't). Kept after it let them go, so that it isn't given them again for code it lacks.
   */
  code: Map<string, string>;
};

/** What an object last said of its schema: the version it is `at`, and those it `refused` while it was. */
type ObjectSchema = { at: string; refused: Set<string> };

/** `saved`: whether it ever kept saved replicas, which a later "view as" (`mode` then `memory`) leaves on the disk. */
type Session = { person: string; mode: ReplicaMode; saved: boolean; last?: { caller: unknown; at: number } };
type Holder = HolderHandle & { client: RpcClient; tab: Tab; label: string; saved: boolean; fallback: string | null };
/** A holder asked to let go at the hub's next idle moment: for a tab of another hub, or `within` this one, for its better holders. */
type Yield = { label: string; until: number; trying: boolean; within: boolean };
type TokenAnswer = { resolve(token: string | null): void; reject(error: Error): void; tab: Tab };

export class SyncHub<Caller> {
  readonly #deps: HubDeps<Caller>;
  readonly #app: HubApp<Caller>;
  readonly #tabs = new Set<Tab>();
  readonly #links = new Map<string, ObjectLink<Caller>>();
  /** Links that closed with something the replica must still hear (`ObjectLink.owes`): the object's next one takes it on. */
  readonly #owing = new Map<string, ObjectLink<Caller>>();
  /** What each object with a link has said of its schema. */
  readonly #schemas = new Map<string, ObjectSchema>();
  readonly #tokens: TokenSource;
  readonly #asks = new Map<number, TokenAnswer>();
  readonly #wipes = new Set<string>();
  #session: Session | null = null;
  #holder: Holder | null = null;
  /** A holder that attached and is still preparing; links don't see it yet. */
  #candidate: Holder | null = null;
  #generation = 0;
  #nextAsk = 1;
  #hellos = 0;
  #reloading = false;
  #holderWork: Promise<void> = Promise.resolve();
  #yield: Yield | null = null;
  /** Writes tabs asked for that a replica or a link hasn't taken yet. */
  #writesRunning = 0;
  /** The lock that says this hub lives, once held, and what lets it go. */
  #lock: string | null = null;
  #letGo: (() => void) | null = null;
  #closed = false;

  constructor(deps: HubDeps<Caller>) {
    this.#deps = deps;
    this.#app = deps.app;
    this.#tokens = new TokenSource((force) => this.#askToken(force), deps.app.tokenClock);
    this.#holdLock();
  }

  /** Held while this hub's worker lives: tabs wait on it, since a worker that crashed says nothing to its ports. */
  #holdLock() {
    const name = `${this.#app.hubLockPrefix}${crypto.randomUUID()}`;
    const held = () =>
      new Promise<void>((release) => {
        if (this.#closed) return release();
        this.#lock = name;
        this.#letGo = release;
        for (const tab of this.#tabs) if (tab.id !== null) this.#post(tab, { t: "hub", lock: name });
      });
    void this.#deps.locks?.request(name, held).catch(() => undefined);
  }

  /** A tab's port (a shared worker's `connect`, or the holding tab's own channel). */
  connect(port: Port) {
    const tab: Tab = { port, id: null, person: null, viewAs: false, objects: new Map(), opened: new Map(), scopes: new Map(), ended: null, alive: true, hello: 0, live: new Map(), waits: false, code: new Map() };
    this.#tabs.add(tab);
    port.onmessage = (event) => {
      const message = event.data as TabMessage;
      // A closing tab's lock may be granted before the last it posted is here: only its writes still matter, and which version they were made for.
      if (!tab.alive && message.t === "open") return void this.#noteOpened(tab, message.object);
      if (!tab.alive && !(message.t === "resend" || (message.t === "call" && message.op === "write"))) return;
      this.#onTab(tab, message, event);
    };
    this.#post(tab, { t: "hello?" });
  }

  /** Closes every socket and lets the holder go (the holding tab's own hub, when that tab stops). */
  close() {
    for (const link of this.#links.values()) link.close();
    this.#dropLinks();
    this.#holderLost();
    for (const tab of this.#tabs) tab.alive = false;
    this.#tabs.clear();
    this.#session = null;
    this.#closed = true;
    this.#letGo?.();
  }

  // ---- Tabs -------------------------------------------------------------------

  /**
   * Whether the tab belongs to the session: it speaks this build's messages, its
   * page isn't over, and its person is the session's. No other tab is told what
   * an object holds, or can read, write or clear there.
   */
  #ofSession(tab: Tab): boolean {
    return tab.id !== null && !tab.ended && this.#session !== null && tab.person === this.#session.person;
  }

  /** The object's link, if it runs for this tab: of the session, and of the schema version of the tab's code. */
  #linkOf(tab: Tab, key: string): ObjectLink<Caller> | undefined {
    const link = this.#links.get(key);
    if (!link || !this.#ofSession(tab)) return undefined;
    const spec = tab.opened.get(key);
    return !spec || spec.schemaVersion === link.spec.schemaVersion ? link : undefined;
  }

  /**
   * A write that no link of its tab's version can take: that of another
   * version's runs, or none since the tab closed. The link that runs has it, or
   * one made for it, until a replica does, and tells the tab. Not one of another session.
   */
  #handOver(tab: Tab, key: string, write: MadeWrite | TabWrite, caller: Caller | null) {
    const spec = tab.opened.get(key);
    if (!spec || !this.#session || tab.person !== this.#session.person) return;
    this.#linkFor(spec).handOver(write, caller, spec.schemaVersion, tab.id);
  }

  #onTab(tab: Tab, message: TabMessage, event: MessageEvent) {
    switch (message.t) {
      case "hello":
        return this.#hello(tab, message);
      case "open":
        return this.#open(tab, message.object);
      case "close":
        return this.#close(tab, message.object);
      case "scopes": {
        const key = objectKeyOf(message.object);
        if (!tab.id || !tab.objects.has(key)) return;
        tab.scopes.set(key, message.used);
        this.#linkOf(tab, key)?.useScopes(tab.id, message.used);
        return;
      }
      case "token": {
        const ask = this.#asks.get(message.id);
        if (!ask || ask.tab !== tab) return;
        this.#asks.delete(message.id);
        if (message.error) ask.reject(new Error(message.error));
        else ask.resolve(message.token);
        return;
      }
      case "holder": {
        const port = event.ports[0];
        // A holder must have said hello first: the hub watches its tab to learn when it goes.
        if (port && tab.id !== null) this.#attachHolder(tab, port, message.generation);
        return;
      }
      case "holder-release":
        if (this.#holder?.tab === tab && this.#holder.label === message.generation) this.#holderLost();
        return this.#post(tab, { t: "holder-released", generation: message.generation });
      case "holder-yield":
        return this.#askedToYield(tab, message.generation);
      case "holder-wait":
        tab.waits = message.waits;
        return this.#passHolder();
      case "call": {
        const key = objectKeyOf(message.object);
        const link = this.#linkOf(tab, key);
        // A call posted before the session became another person's would run as them, and one posted before another version's link took over over other tables.
        if (!link) {
          const { write } = message.op === "write" ? message : {};
          if (write && !tab.alive) void this.#runWrite(() => this.#caller().then((caller) => this.#handOver(tab, key, write, caller)));
          return this.#post(tab, { t: "answer", id: message.id, error: "The object isn't open" });
        }
        const work =
          message.op === "query"
            ? this.#caller().then((caller) => link.query(message.method, message.args, caller))
            : message.op === "rows"
              ? this.#caller().then((caller) => link.rows(message.tables, caller))
              : message.op === "write"
                ? this.#runWrite(() => this.#caller().then((caller) => link.write(message.write, caller, tab.id)))
                : message.op === "waiting"
                  ? Promise.resolve(link.waiting())
                  : message.op === "cancel"
                    ? link.cancel(message.write)
                    : message.op === "outcome"
                      ? link.outcome(message.write)
                      : link.inspect();
        return void work.then(
          (value) => this.#post(tab, { t: "answer", id: message.id, value }),
          (error: unknown) => this.#post(tab, { t: "answer", id: message.id, error: error instanceof Error ? error.message : String(error) }),
        );
      }
      case "resend": {
        const key = objectKeyOf(message.object);
        // The tab closed it before this hub came, which made no link for it: the write says what code it is for.
        if ("schemaVersion" in message.object) {
          this.#noteOpened(tab, message.object);
          if (!tab.code.has(message.object.kind)) this.#learnCode(tab, message.object.kind, message.object.schemaVersion);
        }
        const send = (caller: Caller | null) => {
          const link = this.#linkOf(tab, key);
          if (link) return link.resend(message.write, caller, tab.id);
          this.#handOver(tab, key, message.write, caller);
        };
        return void this.#runWrite(() => this.#caller().then(send));
      }
      case "forget":
        if (this.#ofSession(tab)) this.#links.get(objectKeyOf(message.object))?.forgetUnanswered(message.ids);
        return;
      case "late-clear":
        if (this.#ofSession(tab)) this.#links.get(objectKeyOf(message.object))?.clearLate(message.ids);
        return;
      case "sign-out":
        return void this.#signOut(message.person).then((wiped) => this.#post(tab, { t: "signed-out", id: message.id, wiped }));
      case "live-open":
        return this.#liveOpen(tab, message.channel, objectKeyOf(message.object));
      case "live-send": {
        const key = tab.live.get(message.channel);
        if (key && tab.id) this.#links.get(key)?.liveSend(tab.id, message.channel, message.data);
        return;
      }
      case "live-close": {
        const key = tab.live.get(message.channel);
        tab.live.delete(message.channel);
        if (key && tab.id) this.#links.get(key)?.liveClose(tab.id, message.channel);
        return;
      }
      case "test:pending":
        if (this.#deps.testHooks)
          this.#links.get(objectKeyOf(message.object))?.pending.add({ id: message.id, method: "test", args: null, now: Date.now(), caller: null, tab: null });
        return;
      case "test:dump":
        if (!this.#deps.testHooks) return;
        return this.#post(tab, {
          t: "answer",
          id: message.id,
          value: {
            tabs: [...this.#tabs].map((each) => ({ id: each.id, objects: [...each.objects.keys()], ended: each.ended })),
            links: [...this.#links].map(([key, link]) => ({ key, wanted: link.wanted, status: link.status, stopped: link.stopped })),
            session: this.#session,
            holder: this.#holder?.generation ?? null,
          },
        });
      case "wake":
        if (this.#ofSession(tab)) for (const key of tab.objects.keys()) this.#links.get(key)?.wake();
        return;
      case "bye":
        return this.#tabGone(tab);
    }
  }

  #hello(tab: Tab, message: Extract<TabMessage, { t: "hello" }>) {
    // A tab of another build: it keeps live queries until it reloads (`other-build`).
    if (message.v !== this.#app.transportVersion) return this.#post(tab, { t: "state", state: { ...this.#state(), ended: "other-build" } });
    const first = tab.id === null;
    tab.id = message.tab;
    tab.person = message.person;
    tab.viewAs = message.viewAs;
    tab.ended = null;
    tab.hello = ++this.#hellos;
    if (first) this.#watchTab(tab);
    for (const person of message.wipes) this.#wipes.add(person);
    const mode: ReplicaMode = message.viewAs ? "memory" : "saved";
    const session = this.#session;
    // A page loaded since: the objects say again whether its code will do.
    this.#reloading = false;
    if (!session) this.#startSession(message.person, mode);
    else if (session.person !== message.person) {
      // The newest tab speaks for the browser's cookie: the earlier person signed out or switched.
      this.#endSession("replaced", true);
      this.#startSession(message.person, mode);
    } else if (mode === "memory" && session.mode === "saved") this.#switchMode("memory");
    void this.#runWipes();
    // Every tab hears the new count (the leave warning shows only in a person's last tab).
    this.#post(tab, { t: "state", state: this.#state(tab) });
    if (this.#lock) this.#post(tab, { t: "hub", lock: this.#lock });
    this.#broadcastState(tab);
  }

  #open(tab: Tab, spec: DeviceObjectSpec) {
    const key = objectKeyOf(spec);
    if (!tab.objects.has(key)) {
      tab.objects.set(key, spec);
      this.#noteOpened(tab, spec);
      if (!tab.code.has(spec.kind)) this.#learnCode(tab, spec.kind, spec.schemaVersion);
      const running = this.#links.get(key);
      // The object is there to say so: after a rollback nothing is known until it has been asked again.
      if (running?.agreed && this.#ofSession(tab) && isNewer(running.spec.schemaVersion, spec.schemaVersion)) this.#askToReload([tab]);
      // A link made now has the tab already. One left from tabs that closed makes way first.
      else if (this.#ofSession(tab) && !this.#makeWay(key) && !this.#chooseVersion(key)) this.#linkOf(tab, key)?.want(tab.id!);
    }
    const link = this.#linkOf(tab, key);
    this.#post(tab, { t: "status", object: key, status: link?.status ?? this.#statusWithout(tab) });
    if (link && (link.pending.size || link.lost)) this.#post(tab, { t: "writes", object: key, pending: link.pending.size, lost: link.lost });
    if (link?.scopes) this.#post(tab, link.scopes);
    if (link?.late.length) this.#post(tab, { t: "late", object: key, outcomes: [...link.late] });
  }

  #noteOpened(tab: Tab, spec: DeviceObjectSpec) {
    // One copy of a kind's migrations: a tab may open many of its objects.
    const { migrations } = [...tab.opened.values()].find((other) => other.kind === spec.kind && other.schemaVersion === spec.schemaVersion) ?? spec;
    tab.opened.set(objectKeyOf(spec), { ...spec, migrations });
  }

  #close(tab: Tab, object: ReplicaObject) {
    const key = objectKeyOf(object);
    if (!tab.objects.delete(key)) return;
    this.#closeLive(tab, key);
    tab.scopes.delete(key);
    if (!tab.id) return;
    this.#links.get(key)?.useScopes(tab.id, []);
    this.#links.get(key)?.unwant(tab.id);
    this.#makeWay(key);
    this.#passHolder();
  }

  /** What a tab hears of an object that no link runs for it. */
  #statusWithout(tab: Tab): ReplicaStatus {
    const phase = tab.id === null || this.#ofSession(tab) ? "waiting" : tab.ended === "reload" ? "reload" : "signed-out";
    return { phase, version: null };
  }

  /**
   * A tab's live client wants its socket to an object carried on the
   * object's link: only for a tab of the session that
   * has the object open, on a link still running. Otherwise `live-closed`,
   * and the tab opens its own socket.
   */
  #liveOpen(tab: Tab, channel: number, key: string) {
    const link = this.#linkOf(tab, key);
    if (!tab.id || !tab.objects.has(key) || !link || link.stopped) {
      return this.#post(tab, { t: "live-closed", channel, code: 1000, reason: "not carried" });
    }
    tab.live.set(channel, key);
    link.liveOpen(tab.id, channel);
  }

  /** Closes the tab's live channels on the object's link, or on every link. */
  #closeLive(tab: Tab, key?: string) {
    if (!tab.id) return;
    for (const [channel, on] of [...tab.live]) {
      if (key !== undefined && on !== key) continue;
      tab.live.delete(channel);
    }
    if (key !== undefined) this.#links.get(key)?.liveCloseTab(tab.id);
    else for (const link of this.#links.values()) link.liveCloseTab(tab.id);
  }

  #watchTab(tab: Tab) {
    const locks = this.#deps.locks;
    if (!locks || !tab.id) return;
    // Granted once the tab's own hold on it ends: the tab closed.
    void locks.request(`${this.#app.tabLockPrefix}${tab.id}`, async () => this.#tabGone(tab)).catch(() => undefined);
  }

  #tabGone(tab: Tab) {
    if (!tab.alive) return;
    tab.alive = false;
    this.#tabs.delete(tab);
    this.#closeLive(tab);
    const keys = tab.id ? [...tab.objects.keys()] : [];
    for (const key of keys) {
      this.#links.get(key)?.useScopes(tab.id!, []);
      this.#links.get(key)?.unwant(tab.id!);
    }
    tab.objects.clear();
    tab.scopes.clear();
    for (const key of keys) this.#makeWay(key);
    for (const [id, ask] of this.#asks) {
      if (ask.tab !== tab) continue;
      this.#asks.delete(id);
      ask.reject(new Error("The tab closed"));
    }
    if (this.#holder?.tab === tab || this.#candidate?.tab === tab) this.#holderLost();
    else this.#passHolder();
    // The others hear the new count: one of them may now be the person's last tab.
    this.#broadcastState();
  }

  // ---- Session ----------------------------------------------------------------

  #startSession(person: string, mode: ReplicaMode) {
    this.#session = { person, mode, saved: mode === "saved" };
    this.#tokens.forget();
    this.#relink();
    void this.#queueHolderWork(() => (this.#holder ? this.#prepare(this.#holder) : Promise.resolve()));
  }

  /** Ends the session: every link stops and, with `wipe`, the person's replicas are deleted. */
  #endSession(reason: "signed-out" | "replaced", wipe: boolean) {
    const session = this.#session;
    if (!session) return;
    this.#session = null;
    this.#tokens.forget();
    for (const link of [...this.#links.values(), ...this.#owing.values()]) link.close("unauthenticated");
    this.#dropLinks();
    for (const tab of this.#tabs) {
      if (tab.person !== session.person) continue;
      tab.ended = reason;
      this.#post(tab, { t: "state", state: this.#state(tab) });
      for (const key of tab.objects.keys()) this.#post(tab, { t: "status", object: key, status: { phase: "signed-out", version: null } });
    }
    if (!wipe) return;
    if (session.saved) {
      this.#wipes.add(session.person);
      void this.#runWipes();
    } else {
      // A view from the start saved nothing. Its memory replicas go with their holder if none is attached, and a
      // wipe the person is owed stays owed.
      void this.#queueHolderWork(async () => {
        if (this.#session?.person === session.person) return;
        await this.#holder?.call("wipePerson", { person: session.person, modes: ["memory"] satisfies ReplicaMode[] });
      }).catch(() => undefined);
    }
  }

  /** "View as" turned up mid-session: every replica opens again in memory, and nothing more is saved. What was saved goes when the session ends. */
  #switchMode(mode: ReplicaMode) {
    const session = this.#session;
    if (!session || session.mode === mode) return;
    for (const link of [...this.#links.values(), ...this.#owing.values()]) link.close("unavailable");
    this.#dropLinks();
    this.#session = { ...session, mode };
    // What was asked before the switch is refused (`#askToken`): the new links ask for themselves.
    this.#tokens.forget();
    this.#relink();
    void this.#queueHolderWork(() => (this.#holder ? this.#prepare(this.#holder) : Promise.resolve()));
  }

  /** A link for every object the session's tabs have open. */
  #relink() {
    const keys = new Set([...this.#tabs].filter((tab) => this.#ofSession(tab)).flatMap((tab) => [...tab.objects.keys()]));
    for (const key of keys) this.#chooseVersion(key);
  }

  async #signOut(person: string): Promise<boolean> {
    this.#wipes.add(person);
    if (this.#session?.person === person) this.#endSession("signed-out", false);
    return this.#runWipes();
  }

  /**
   * Deletes the replicas of every person in the wipe list, now if a holder is
   * attached. Resolves whether the list was emptied; tabs then forget it.
   */
  #runWipes(): Promise<boolean> {
    return this.#queueHolderWork(async () => {
      if (this.#holder) await this.#wipeWith(this.#holder);
      return this.#wipes.size === 0;
    }).catch(() => false);
  }

  /**
   * Runs the wipe list on a holder. The current session's person is left
   * out: a record from before they signed in again, whose replicas are theirs.
   * A view of them is no sign-in: their saved replicas go, and its own stay.
   * A wipe that fails (the files are busy) stays owed, and doesn't hold up the others.
   */
  async #wipeWith(holder: Holder) {
    const persons: string[] = [];
    for (const person of [...this.#wipes]) {
      const session = this.#session?.person === person ? this.#session : null;
      const modes: ReplicaMode[] = session ? ["saved"] : ["saved", "memory"];
      try {
        if (!session?.saved) await holder.call("wipePerson", { person, modes });
      } catch {
        continue;
      }
      this.#wipes.delete(person);
      persons.push(person);
    }
    if (persons.length) for (const tab of this.#tabs) this.#post(tab, { t: "wiped", persons });
  }

  /** Holder work (preparing, wipes) runs one at a time, before links reopen their replicas. */
  #queueHolderWork<T>(run: () => Promise<T>): Promise<T> {
    const work = this.#holderWork.then(run);
    this.#holderWork = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  // ---- Holder -----------------------------------------------------------------

  #attachHolder(tab: Tab, port: MessagePort, label: string) {
    // Only one tab holds the lock, so a new holder means the last one is gone.
    this.#holderLost();
    const client = new RpcClient(port);
    const generation = this.#generation;
    const holder: Holder = { client, tab, label, generation, saved: false, fallback: null, call: (op, args) => client.call(op, args) };
    this.#candidate = holder;
    // Its worker is new: what the one before said no longer counts.
    tab.code = new Map([...tab.opened.values()].map((spec) => [spec.kind, spec.schemaVersion]));
    void this.#queueHolderWork(async () => {
      if (this.#generation !== generation) return;
      await this.#prepare(holder);
      if (this.#generation !== generation) return;
      await this.#wipeWith(holder).catch(() => undefined);
      if (this.#generation !== generation) return;
      this.#candidate = null;
      this.#holder = holder;
      this.#broadcastState();
      for (const link of this.#links.values()) link.holderChanged();
      this.#passHolder();
    });
  }

  async #prepare(holder: Holder) {
    const mode = this.#session?.mode;
    if (!mode) return;
    try {
      const prepared = await holder.call<{ saved: boolean; fallback: string | null }>("prepare", { mode });
      holder.saved = prepared.saved;
      holder.fallback = prepared.fallback;
    } catch {
      holder.saved = false;
      holder.fallback = "the replicas couldn't open";
    }
    if (this.#holder === holder) this.#broadcastState();
  }

  /** The holder (or the one still preparing) is gone: calls to it fail, and links wait for the next. */
  #holderLost() {
    this.#generation++;
    this.#yield = null;
    const gone = new RpcError(HOLDER_GONE, "The holder tab went away");
    this.#candidate?.client.fail(gone);
    this.#candidate = null;
    const holder = this.#holder;
    if (!holder) return;
    this.#holder = null;
    holder.client.fail(gone);
    this.#broadcastState();
    for (const link of this.#links.values()) link.holderChanged();
  }

  /** The holding tab was asked for the replicas by a tab of another build. It asks again while it is asked. */
  #askedToYield(tab: Tab, label: string) {
    const holder = this.#holder ?? this.#candidate;
    // Nothing to let go: the tab holds the lock for no one.
    if (!holder) return this.#post(tab, { t: "holder-yielded", generation: label });
    if (holder.tab !== tab || holder.label !== label) return;
    const until = Date.now() + YIELD_ASK_MS;
    if (this.#yield) Object.assign(this.#yield, { until, within: false });
    else this.#yield = { label, until, trying: false, within: false };
    this.#yieldWhenIdle();
  }

  /** The holder's device code is of another version than the replica `spec` names. */
  #lacks(spec: DeviceObjectSpec): boolean {
    const version = this.#holder?.tab.code.get(spec.kind);
    return version !== undefined && version !== spec.schemaVersion;
  }

  /** The tabs that wait for the holder lock and whose device code does more for the replicas in use than the holder's (`holder-rank.ts`). */
  #betterHolders(): Tab[] {
    const holder = this.#holder?.tab;
    const waiting = [...this.#tabs].filter((tab) => tab !== holder && tab.waits && this.#ofSession(tab));
    if (!holder || !waiting.length) return [];
    // Of the version the object named, that is: until it has, another's code would gain nothing.
    const used = [...this.#links.values()].filter(({ key, spec, usesReplica }) => usesReplica && this.#schemas.get(key)?.at === spec.schemaVersion).map(({ spec }) => spec);
    // A kind the holder hasn't been asked for yet counts as one it has.
    return betterHolders(new Map([...used.map((spec) => [spec.kind, spec.schemaVersion] as const), ...holder.code]), waiting, used);
  }

  /**
   * Has the holder let go once nothing waits, if the replicas should be with
   * another tab of this hub. Called again as tabs and objects come to need or
   * offer it.
   */
  #passHolder() {
    const holder = this.#holder;
    // Asked for by another hub, they go there.
    if (!holder || (this.#yield && !this.#yield.within)) return;
    if (!this.#betterHolders().length) this.#yield = null;
    else this.#yield ??= { label: holder.label, until: Number.POSITIVE_INFINITY, trying: false, within: true };
    this.#yieldWhenIdle();
  }

  /** The tab's code is of the schema version `spec` names. */
  #hasCode(tab: Tab, spec: DeviceObjectSpec): boolean {
    return this.#ofSession(tab) && tab.objects.get(objectKeyOf(spec))?.schemaVersion === spec.schemaVersion;
  }

  /**
   * No write waits for an object or runs in a replica, and no replica holds one
   * its tab sends another way: another build's hub would take it up. Those of a link
   * that waits for other code than this holder's are no reason to keep it.
   */
  get #idle(): boolean {
    return this.#writesRunning === 0 && [...this.#links.values()].every((link) => !link.busy || (this.#yield?.within && this.#lacks(link.spec)));
  }

  async #runWrite<T>(run: () => Promise<T>): Promise<T> {
    this.#writesRunning++;
    try {
      return await run();
    } finally {
      this.#writesRunning--;
      this.#yieldWhenIdle();
    }
  }

  /** Lets the holder go if it was asked to and nothing waits; called again as each write ends. */
  #yieldWhenIdle() {
    const asked = this.#yield;
    if (!asked || asked.trying || !this.#idle) return;
    if (Date.now() > asked.until) {
      this.#yield = null;
      return this.#passHolder();
    }
    asked.trying = true;
    void this.#queueHolderWork(async () => {
      const holder = this.#holder;
      if (!holder || this.#yield !== asked) return;
      // What the holder was sent and hasn't done (writes to forget, a delta) goes first, however long it is busy.
      await holder.call("settle", null).catch(() => undefined);
      if (this.#yield !== asked || !this.#idle) return;
      const next = asked.within ? this.#betterHolders() : [];
      this.#holderLost();
      // Every tab: those that wait for the lock are ahead of the asking tab in its queue, and step behind. Not those the replicas go to.
      for (const tab of this.#tabs) if (tab.id !== null && !next.includes(tab)) this.#post(tab, { t: "holder-yielded", generation: holder.label });
    }).finally(() => {
      asked.trying = false;
      // A write came and went meanwhile.
      this.#yieldWhenIdle();
    });
  }

  // ---- Links ------------------------------------------------------------------

  #dropLinks() {
    this.#links.clear();
    this.#owing.clear();
    this.#schemas.clear();
  }

  /**
   * The schema version an object's link should be of, among those of the tabs
   * that have it open, or null to leave it as it is. The one the object last
   * named; else the one that runs, since a tab of another gains nothing before
   * the object has its version; else the one with the most migrations (of two
   * with as many, the one of the page opened last) that the object didn't refuse.
   */
  #versionFor(key: string): DeviceObjectSpec | null {
    const schema = this.#schemas.get(key);
    const tabs = [...this.#tabs].filter((tab) => this.#ofSession(tab) && tab.objects.has(key)).sort((a, b) => b.hello - a.hello);
    const specs = tabs.map((tab) => tab.objects.get(key)!);
    const usable = specs.filter((spec) => !schema?.refused.has(spec.schemaVersion));
    const of = (version?: string) => usable.find((spec) => spec.schemaVersion === version);
    return of(schema?.at) ?? of(this.#links.get(key)?.spec.schemaVersion) ?? usable.reduce<DeviceObjectSpec | null>((best, spec) => (best && !isNewer(spec.schemaVersion, best.schemaVersion) ? best : spec), null);
  }

  /** Has the object's link be of the version it should. True when that took a new one, which then has every tab of that version. */
  #chooseVersion(key: string): boolean {
    const spec = this.#versionFor(key);
    const before = this.#links.get(key);
    if (!spec || before?.spec.schemaVersion === spec.schemaVersion) return false;
    // Its writes go to the object first, which hasn't said that it left that version: other code would bring them over for nothing, and once more on the way back.
    if (before?.unsettled && (this.#schemas.get(key)?.at ?? before.spec.schemaVersion) === before.spec.schemaVersion) return false;
    this.#start(spec, before);
    return true;
  }

  /** The object's link, or a new one of the version `spec` names. */
  #linkFor(spec: DeviceObjectSpec): ObjectLink<Caller> {
    return this.#links.get(objectKeyOf(spec)) ?? this.#start(spec);
  }

  /** `before`: the link it takes the place of. */
  #start(spec: DeviceObjectSpec, before?: ObjectLink<Caller>): ObjectLink<Caller> {
    const key = objectKeyOf(spec);
    // Its waiting writes stay in the replica, and their tabs hear so.
    before?.close();
    const link = new ObjectLink<Caller>(spec, this.#linkHost(spec), before ?? this.#owing.get(key));
    this.#owing.delete(key);
    link.onIdle = () => {
      if (this.#links.get(key) !== link) return;
      this.#schemas.delete(key);
      if (!this.#chooseVersion(key)) {
        this.#links.delete(key);
        if (link.owes) this.#owing.set(key, link);
      }
      this.#passHolder();
    };
    this.#links.set(key, link);
    for (const tab of this.#tabs) {
      if (!this.#ofSession(tab) || !tab.objects.has(key)) continue;
      if (this.#hasCode(tab, spec)) {
        link.want(tab.id!);
        link.useScopes(tab.id!, tab.scopes.get(key) ?? []);
      } else if (before) this.#post(tab, { t: "status", object: key, status: this.#statusWithout(tab) });
    }
    return link;
  }

  /**
   * A link that no tab uses any more makes way for the tabs of another version,
   * once no write waits in it. They weren't told to reload, so what the object
   * said last may no longer be so: theirs asks it again. True when it did.
   */
  #makeWay(key: string): boolean {
    const link = this.#links.get(key);
    if (!link || link.wanted || link.unsettled) return false;
    const schema = this.#schemas.get(key);
    this.#schemas.delete(key);
    if (this.#chooseVersion(key)) return true;
    if (schema) this.#schemas.set(key, schema);
    return false;
  }

  /** The object named its schema version, in answer to this link's. */
  #schemaNamed(link: ObjectLink<Caller>, version: string) {
    const { key, spec } = link;
    if (this.#links.get(key) !== link) return;
    let schema = this.#schemas.get(key);
    if (schema?.at !== version) this.#schemas.set(key, (schema = { at: version, refused: new Set() }));
    if (version !== spec.schemaVersion) schema.refused.add(spec.schemaVersion);
    // An object with more migrations than a tab's code knows: that code is older, so its app asks to reload.
    const older = [...this.#tabs].filter((tab) => this.#ofSession(tab) && tab.objects.has(key) && isNewer(version, tab.objects.get(key)!.schemaVersion));
    if (older.length) this.#askToReload(older);
    this.#chooseVersion(key);
    this.#passHolder();
  }

  /** A tab's code for a kind is of this version. If it is the holder, no link of another can use it. */
  #learnCode(tab: Tab, kind: string, version: string) {
    if (tab.code.get(kind) === version) return;
    tab.code.set(kind, version);
    if (this.#holder?.tab === tab) for (const link of this.#links.values()) if (link.spec.kind === kind && this.#lacks(link.spec)) link.holderChanged();
    this.#passHolder();
  }

  #linkHost(spec: DeviceObjectSpec): LinkHost {
    const key = objectKeyOf(spec);
    const made = this.#session;
    const holder = () => (this.#lacks(spec) ? null : this.#holder);
    /** The link this is the host of, while it is the object's. */
    const own = (run: (link: ObjectLink<Caller>) => void) => {
      const link = this.#links.get(key);
      if (link?.spec === spec) run(link);
    };
    const tell = (id: string, message: HubMessage) => {
      let told = false;
      for (const tab of this.#tabs) {
        if (tab.id !== id) continue;
        this.#post(tab, message);
        told = true;
      }
      return told;
    };
    return {
      session: () => this.#session,
      holder,
      lacksCode: () => this.#lacks(spec),
      writesSaved: async () => {
        const session = this.#session;
        if (!session || session !== made || !this.#holder) throw new Error("No holder reads the file");
        return this.#holder.call<string[]>("writesSaved", { person: session.person, object: { kind: spec.kind, name: spec.name }, mode: session.mode });
      },
      token: (options) => this.#tokens.get(options),
      wire: this.#app.wire,
      channels: () => this.#app.channels(tell),
      socketUrl: (spec) => this.#app.socketUrl(spec, this.#deps.origin),
      snapshotUrl: (path) => this.#app.snapshotUrl(path, this.#deps.origin),
      catchUpUrl: (spec) => {
        const { origin } = this.#deps;
        return this.#app.catchUpUrl ? this.#app.catchUpUrl({ kind: spec.kind, name: spec.name }, origin) : this.#app.snapshotUrl(`${objectPath(spec)}/catch-up`, origin);
      },
      openSocket: this.#deps.openSocket,
      fetch: this.#deps.fetch,
      random: this.#deps.random,
      writeLimits: this.#deps.writeLimits,
      savedWrites: this.#app.savedWrites,
      maxWriteBytes: this.#app.maxWriteBytes,
      scopeMs: this.#app.scopeMs,
      caller: () => this.#caller(),
      lastCaller: () => this.#session?.last ?? null,
      remembered: (last) => {
        const session = this.#session;
        if (session && last.at > (session.last?.at ?? 0)) session.last = last;
      },
      quiet: () => {
        this.#yieldWhenIdle();
        // Not while the link is still at what it calls this from.
        queueMicrotask(() =>
          own(() => {
            this.#makeWay(key);
            this.#passHolder();
          }),
        );
      },
      stallMs: this.#deps.stallMs,
      behindMs: this.#deps.behindMs,
      online: this.#deps.online,
      reachable: this.#app.reachable && ((spec) => this.#app.reachable!({ kind: spec.kind, name: spec.name }, this.#deps.origin, this.#deps.fetch)),
      tell,
      hasTab: (id) => [...this.#tabs].some((tab) => tab.alive && tab.id === id),
      notify: (message) => {
        for (const tab of this.#tabs) if (this.#hasCode(tab, spec)) this.#post(tab, message);
        if (message.t === "writes") this.#yieldWhenIdle();
      },
      wipeReplica: async () => {
        const session = this.#session;
        if (!session || session !== made) return;
        // With no holder now, the replica stays until the object refuses again; it is unreachable meanwhile, since the link stopped.
        return this.#queueHolderWork(async () => {
          if (!this.#holder) return false;
          await this.#holder.call("wipeReplica", { person: session.person, object: { kind: spec.kind, name: spec.name }, modes: [session.mode] });
          return true;
        }).catch(() => false);
      },
      // A link outlives its session while something it awaits is still out, and says nothing of the next one.
      signedOut: () => this.#session === made && this.#endSession("signed-out", true),
      otherPerson: () => this.#session === made && this.#endSession("replaced", true),
      reload: () => this.#reload(),
      schemaMismatch: (objectSchema) => own((link) => this.#schemaNamed(link, objectSchema)),
      schemaMatch: () => own((link) => this.#schemaNamed(link, spec.schemaVersion)),
      holderCode: (version) => own(() => this.#holder && this.#learnCode(this.#holder.tab, spec.kind, version)),
      handOver: (write, caller, version, tab, again) => {
        if (this.#session === made) this.#linkFor(spec).handOver(write, caller as Caller | null, version, tab, again);
      },
    };
  }

  /**
   * These tabs' code is older than an object: they are told to reload, and take
   * no more part. What only they had open stops, their waiting writes kept; a
   * link that other tabs use goes on without them.
   */
  #askToReload(tabs: readonly Tab[]) {
    const stays = (link: ObjectLink<Caller>) => [...this.#tabs].some((tab) => !tabs.includes(tab) && this.#hasCode(tab, link.spec));
    for (const [key, link] of this.#links) {
      const theirs = tabs.filter((tab) => this.#hasCode(tab, link.spec));
      if (!theirs.length) continue;
      if (!stays(link)) {
        link.stop("reload");
        // The object named their version, and no tab is left to hear when it leaves that: the others' asks it again, though it was refused.
        if (this.#schemas.get(key)?.at === link.spec.schemaVersion) this.#schemas.delete(key);
      } else
        for (const tab of theirs) {
          this.#closeLive(tab, key);
          link.useScopes(tab.id!, []);
          link.unwant(tab.id!);
        }
    }
    for (const tab of tabs) {
      tab.ended = "reload";
      for (const key of tab.objects.keys()) this.#post(tab, { t: "status", object: key, status: this.#statusWithout(tab) });
      this.#post(tab, { t: "reload" });
      this.#post(tab, { t: "state", state: this.#state(tab) });
    }
    // The others hear the new count, and one with other code may have waited for what stopped.
    this.#broadcastState();
    for (const key of new Set(tabs.flatMap((tab) => [...tab.objects.keys()]))) this.#chooseVersion(key);
  }

  /** An object refused the protocol of this hub's own code (`reload`): every replica stops, and every tab is told. */
  #reload() {
    if (this.#reloading) return;
    this.#reloading = true;
    for (const link of this.#links.values()) link.stop("reload");
    for (const tab of this.#tabs) {
      tab.ended = "reload";
      this.#post(tab, { t: "reload" });
      this.#post(tab, { t: "state", state: this.#state(tab) });
    }
  }

  // ---- Tokens -----------------------------------------------------------------

  /**
   * Asks the session's tabs for a token, newest first: the next one too when
   * a tab fails or is slow (frozen in the background), so a few frozen tabs
   * don't hold up every read and write. The first answer is taken. Null means
   * signed out and nothing else: once the session is another, the ask rejects.
   */
  async #askToken(forceRefresh: boolean): Promise<string | null> {
    const session = this.#session;
    if (!session) return null;
    const tabs = [...this.#tabs].filter((tab) => tab.person === session.person && !tab.ended).sort((a, b) => b.hello - a.hello);
    if (tabs.length === 0) throw new Error("No tab can give a token");
    const token = await new Promise<string | null>((resolve, reject) => {
      let asked = 0;
      let failed = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const askNext = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        const tab = tabs[asked];
        if (!tab) return;
        asked++;
        if (asked < tabs.length) timer = setTimeout(askNext, TOKEN_HEDGE_MS);
        this.#askTab(tab, forceRefresh).then(
          (answer) => {
            // Nothing more is asked.
            asked = tabs.length;
            if (timer) clearTimeout(timer);
            resolve(answer);
          },
          (error: unknown) => {
            if (++failed === tabs.length) return reject(error instanceof Error ? error : new Error(String(error)));
            askNext();
          },
        );
      };
      askNext();
    });
    if (this.#session !== session) throw new Error("The session changed");
    return this.#checkToken(session, token);
  }

  #askTab(tab: Tab, forceRefresh: boolean): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const id = this.#nextAsk++;
      const timer = setTimeout(() => {
        if (!this.#asks.delete(id)) return;
        reject(new Error("The tab didn't answer"));
      }, TOKEN_ASK_MS);
      const done =
        <T>(settle: (value: T) => void) =>
        (value: T) => {
          clearTimeout(timer);
          settle(value);
        };
      this.#asks.set(id, { tab, resolve: done(resolve), reject: done(reject) });
      this.#post(tab, { t: "token?", id, forceRefresh });
    });
  }

  /** A token for another person ends the session; a "view as" token moves it to memory replicas. */
  #checkToken(session: Session, token: string | null): string | null {
    if (!token) return null;
    const facts = this.#app.tokenFacts(token);
    if (facts.person !== null && facts.person !== session.person) {
      this.#endSession("replaced", true);
      throw new Error("The session changed");
    }
    if (facts.viewAs && session.mode === "saved") this.#switchMode("memory");
    const caller = this.#app.callerOf(token, session.person);
    if (this.#session && caller) this.#session.last = { caller, at: Date.now() };
    return token;
  }

  /**
   * The person queries over replicas run as: from the session's token, read
   * without verifying (the application's `callerOf`). While none can be had
   * (offline, no tab answers), as the caller the last one named, for
   * `offlineMs`. Null when signed out or past that, and the query is then not ready.
   */
  async #caller(): Promise<Caller | null> {
    const session = this.#session;
    if (!session) return null;
    const asked = this.#tokens.get({}).then(
      (token) => token && this.#app.callerOf(token, session.person),
      () => undefined,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), CALLER_WAIT_MS);
    });
    // Without a last caller there is only the token to wait for.
    const answer = await (this.#lastCaller(session) ? Promise.race([asked, waited]) : asked);
    clearTimeout(timer);
    if (this.#session !== session) return null;
    return answer === undefined ? this.#lastCaller(session) : answer || null;
  }

  /** The caller the session's last token named, while the device may go on without another. A view of someone else ends with its token. */
  #lastCaller({ last, mode }: Session): Caller | null {
    if (!last || mode !== "saved") return null;
    const past = Date.now() - last.at;
    // A clock set back can't make it last longer.
    return past >= 0 && past < (this.#app.offlineMs ?? DEFAULT_OFFLINE_MS) ? (last.caller as Caller) : null;
  }

  // ---- State ------------------------------------------------------------------

  #state(tab?: Tab): HubState {
    const holder = this.#holder;
    const state: HubState = { holder: holder !== null, saved: holder?.saved ?? false, fallback: holder?.fallback ?? null, ended: tab?.ended ?? null };
    if (tab && tab.id !== null && !tab.ended) state.tabs = this.#tabsOf(tab.person);
    return state;
  }

  /** The person's tabs that said hello and whose session hasn't ended: those that keep this hub, and its waiting writes, alive. */
  #tabsOf(person: string | null): number {
    let count = 0;
    for (const tab of this.#tabs) if (tab.alive && tab.id !== null && !tab.ended && tab.person === person) count++;
    return count;
  }

  /** Every tab that said hello hears the state, but `except`. */
  #broadcastState(except?: Tab) {
    for (const tab of this.#tabs) if (tab.id !== null && tab !== except) this.#post(tab, { t: "state", state: this.#state(tab) });
  }

  #post(tab: Tab, message: HubMessage) {
    if (!tab.alive) return;
    try {
      tab.port.postMessage(message);
    } catch {
      this.#tabGone(tab);
    }
  }
}
