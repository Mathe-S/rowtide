import type { CopyObject, Json, WireError } from "../core/index.js";
import { watchCopy } from "./copy-watch.js";
import { objectKeyOf } from "./endpoints.js";
import type { CheckResult } from "./device-copy.js";
import { HandOver, handOverChannel } from "./hand-over.js";
import { afterFirstPaint, holdCopies, type Hold } from "./holder-tab.js";
import type { LinkSocket, SocketHandlers } from "./link-wire.js";
import type { CopyAnswer, CopyInspection, CopyPhase, CopyStatus, DeviceObjectSpec, HubMessage, HubState, TabMessage, TabWrite, WriteAnswer, WriteNotLocalReason } from "./messages.js";
import type { LateOutcome } from "./saved-writes.js";
import { askHubToSignOut, type SignOuts } from "./sign-out.js";
import { tell } from "./tell.js";

/** The in-page hub a tab runs where there is no `SharedWorker`. */
export type TabHub = { connect(port: MessagePort): void; close(): void };

/** What the application supplies to a tab: its names, its worker files and its hub. */
export type TabApp = {
  transportVersion: number;
  tabLockPrefix: string;
  /** The Web Lock the holding tab keeps; the same in every build, which also hand the copies to each other over a channel named after it. */
  holderLock: string;
  /** Where the holding tab's in-page hub listens when there is no `SharedWorker`. */
  fallbackChannel: string;
  /**
   * The application's worker entry files, so its bundler emits them. Put the
   * device code's schema versions in the shared worker's `name`: its hub follows
   * one version of an object, and a deploy that only adds a migration may leave
   * the file's URL as it was.
   */
  createSharedWorker: () => SharedWorker;
  createSqliteWorker: () => Worker;
  /** The hub for a tab that runs it itself: the application's `SyncHub` with `locks: null`. */
  createHub: () => TabHub;
  /** Calls `listener` when the tab is looked at again or the network is back; returns how to stop. */
  onWake: (listener: () => void) => () => void;
  signOuts: SignOuts;
};

/**
 * Device sync in a tab: the main-thread API the React hooks read through.
 * Start it for a signed-in person with a dynamic import, so nothing of it
 * reaches a page bundle.
 *
 * ```ts
 * const sync = startDeviceSync({ person, viewAs, getToken: sessionToken, onReload });
 * const copy = sync.open(spec);             // { kind, name, schemaVersion, migrations } from the device entry
 * copy.subscribe((status) => …);            // waiting · connecting · catching-up · current · retrying · stopped reasons
 * copy.onChange(({ tables, version, notice }) => …); // rerun queries that read these tables; ask the object again for what `notice` names
 * await copy.query("notes.list", args);          // { local: true, value, tables, version } or { local: false, reason }
 * const stop = copy.watch(method, args, (answer) => …); // the same, again after each change to a table it read
 * const write = await copy.write("notes.add", args);      // InstantWrite: run in the copy, refused there, or not run
 * if (write.local && "value" in write) await write.settled; // { ok: true } once a delta confirmed it, or the refusal
 * copy.close();
 * await sync.signOut();                     // deletes the person's copies, then stops
 * ```
 *
 * - With a `SharedWorker` the hub runs there and this tab talks to it over
 *   its port; the tab also waits on the holder lock and, once it holds,
 *   starts the SQLite worker after first paint (`holder-tab.ts`).
 * - After a deploy, the build whose page was opened last gets the copies
 *   (`hand-over.ts`): tabs of the other build let go once no write waits,
 *   then read `waiting`, and ask the server meanwhile.
 * - Without one, the tab that takes the holder lock runs the hub itself and
 *   owns the sockets; the other tabs read `elsewhere` (and ask the server
 *   meanwhile) until they take the lock.
 * - Without Web Locks or workers: `unsupported`.
 * - Tokens: the hub asks this tab (`getToken`, the live client's), never
 *   reading cookies; "view as" (`viewAs`, and the token's own claims) keeps
 *   every copy in memory. `onReload` runs when an object refuses this
 *   code; the app's reload prompt is its caller's.
 * - **Reads**: `query` runs a client query in the holder over
 *   the copy, as the person the hub's token names, and answers local with
 *   the copy's version, or not local with why (`CopyAnswer`); the hooks then
 *   ask the object. Nothing is local until this tab's state is `ready` and
 *   the copy has its first snapshot. `watch` keeps one current
 *  . A tab whose transport version isn't the hub's reads
 *   `other-build` and keeps live queries.
 * - **Instant writes**: `write` runs one of the copy's
 *   `instant` methods in the copy and hands it to the hub, which sends it to
 *   the object; see `InstantWrite` for what the caller does with each
 *   answer. The tab keeps each write it made until it settles, and sends it
 *   again to a hub that restarted (WebKit). `pendingWrites` counts the
 *   writes waiting for the object on this tab's copies (the leave warning,
 *   shown only while `lastTab`: other tabs keep the hub and its writes),
 *   and `lost` says one is past the drop limits (the lost-connection state).
 */

export type DeviceSyncOptions = {
  /** The signed-in person's ID in the host application, from the session. */
  person: string;
  /** A read-only view of another person's data: copies are never saved. */
  viewAs: boolean;
  /** The live client's token source; null when signed out. */
  getToken(options: { forceRefresh: boolean }): Promise<string | null>;
  /** An object refused this code (`reload`): ask the person to reload. */
  onReload?: () => void;
  /** Something failed that may be worth reporting; the message names no rows or people. */
  onProblem?: (object: string, message: string) => void;
  /** A copy reached a step on its way to current, at `at` ms since the epoch (`step` messages). */
  onStep?: (object: string, step: string, at: number) => void;
  /**
   * A copy was compared with the object's rows at the same version, where the
   * object's host turned that on (`checks`). A mismatch names the table and
   * how many rows each side holds; the copy is fetched again.
   */
  onChecked?: (object: string, check: CheckResult) => void;
  /** Tests and the harness: the workers to start; `sharedWorker: null` takes the path for browsers without one. */
  workers?: { sharedWorker?: (() => SharedWorker) | null; sqliteWorker?: () => Worker };
  locks?: LockManager;
  afterFirstPaint?: () => Promise<void>;
  /** Tests: when the page was opened, in ms since the epoch, instead of `performance.timeOrigin`. */
  openedAt?: number;
};

export type DeviceSyncStatus =
  /** Connecting to the hub. */
  | "starting"
  /** A holder is attached: copies open and sync. */
  | "ready"
  /** No tab of this build holds the copies: one is starting its SQLite worker, or a tab of another build holds them. Ask the server meanwhile. */
  | "waiting"
  /** No `SharedWorker`, and another tab holds the copies: read as today. */
  | "elsewhere"
  | "unsupported"
  /** The session ended (`ended` says why); start again for the person signed in now. */
  | "ended"
  /** The shared worker is of another build (transport version): read live until this tab reloads. */
  | "other-build"
  | "stopped";

export type DeviceSyncState = {
  status: DeviceSyncStatus;
  /** This tab holds the copies. */
  holding: boolean;
  saved: boolean;
  fallback: string | null;
  ended: HubState["ended"];
  /** This person's instant writes waiting for the object, on the copies this tab has open (the leave warning). */
  pendingWrites: number;
  /** A copy this tab has open is past the drop limits (the lost-connection state). */
  lost: boolean;
  /**
   * No other tab of this person talks to the hub: closing this one would
   * end the hub and its waiting writes, so only this one warns. True when
   * the hub doesn't say (an older shared worker).
   */
  lastTab: boolean;
};

/** An instant write's outcome in this tab. */
export type InstantWrite =
  /** Ran in the copy and was sent (or waits for the socket). `settled` resolves once a delta's `applied` confirmed it, or the object refused it (the copy has then undone it). */
  | { local: true; value: Json; settled: Promise<{ ok: true } | { ok: false; error: WireError }> }
  /** Refused in the copy: nothing was written or sent. */
  | { local: true; error: WireError }
  /** Not run here: the tab sends it as a confirmed write instead. `lost`: past the drop limits (`WriteNotLocalReason`), the screen says the connection is lost. */
  | { local: false; reason: WriteNotLocalReason };

/**
 * A commit the copy applied: its tables whose rows changed, and what the
 * object's commits wrote (`notice`, the deltas' `changed`; undefined when
 * anything may have changed), for reads that went to the object.
 */
export type CopyChange = { tables: string[]; version: number | null; notice?: string[] };

export type DeviceCopyHandle = {
  readonly key: string;
  readonly status: CopyStatus;
  subscribe(listener: (status: CopyStatus) => void): () => void;
  onChange(listener: (change: CopyChange) => void): () => void;
  /** Rows per table and the hub's state for the object (diagnostics and tests). */
  inspect(): Promise<CopyInspection>;
  /** Runs a client query over the copy; never rejects: trouble answers not local. */
  query(method: string, args: Json): Promise<CopyAnswer>;
  /** Runs the query, then again when a table it read changes; stops when the returned function is called. */
  watch(method: string, args: Json, listener: (answer: CopyAnswer) => void): () => void;
  /** Runs an instant write in the copy and sends it to the object; never rejects. */
  write(method: string, args: Json): Promise<InstantWrite>;
  /** The copy's instant methods (the device code's `CopyRunner.instant`). */
  readonly instant: readonly string[];
  /**
   * Writes that ended without being applied while no tab waited for them: a
   * browser closed with them waiting, and on a later visit the object
   * refused them or they were too old to send. The same array until it
   * changes. Show them, then clear them.
   */
  readonly lateOutcomes: readonly LateOutcome[];
  onLateOutcomes(listener: (outcomes: readonly LateOutcome[]) => void): () => void;
  /** The person has seen them: the copy forgets these, or all when `ids` is left out. */
  clearLateOutcomes(ids?: readonly string[]): void;
  close(): void;
};

export type DeviceSync = {
  readonly state: DeviceSyncState;
  subscribe(listener: (state: DeviceSyncState) => void): () => void;
  open(object: DeviceObjectSpec): DeviceCopyHandle;
  /** Deletes the person's copies on this device, then stops: also when the host's `beforeWipe` failed, whose error it then rejects with. */
  signOut(): Promise<"holder" | "folder" | "later">;
  stop(): Promise<void>;
  /**
   * A socket for the page's live client to an object this tab has open,
   * carried on the hub's socket to it (the application's `SocketChannels`); it opens once
   * that socket is open. Null when the hub can't carry it (no hub reachable
   * from this tab, the object isn't open or its link stopped): the client
   * opens its own socket then.
   */
  liveSocket(object: CopyObject, handlers: SocketHandlers): Promise<LinkSocket | null>;
};

export function startDeviceSync(options: DeviceSyncOptions, app: TabApp): DeviceSync {
  return new TabSync(options, app);
}

const NO_LATE: readonly LateOutcome[] = Object.freeze([]);
/** How many unanswered writes a tab remembers for the next hub. */
const MAX_UNANSWERED = 50;

type Entry = {
  spec: DeviceObjectSpec;
  refs: number;
  status: CopyStatus;
  statusListeners: Set<(status: CopyStatus) => void>;
  changeListeners: Set<(change: CopyChange) => void>;
  /** Queries waiting on the hub, ended as `unavailable` once the copy is marked stalled. */
  stallWaiters: Set<() => void>;
  /** The hub's count of writes waiting for this object, and whether they are past the drop limits. */
  writes: { pending: number; lost: boolean };
  late: readonly LateOutcome[];
  lateListeners: Set<(outcomes: readonly LateOutcome[]) => void>;
};

type Settled = { ok: true } | { ok: false; error: WireError };
/** A live client's channel on the hub (`liveSocket`): `resolve` until it opens or is refused. */
type LiveChannel = { handlers: SocketHandlers; open: boolean; resolve: ((socket: LinkSocket | null) => void) | null };
/** A write this tab made, kept until it settles so a restarted hub gets it again. */
type MadeWrite = { key: string; write: TabWrite & { now: number }; resolve(outcome: Settled): void };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const WAITING: CopyStatus = { phase: "waiting", version: null };
/** What a read of a stalled copy answers: the object's turn. */
const STALLED: CopyAnswer = { local: false, reason: "unavailable" };
const NO_INSTANT: readonly string[] = [];
const RELEASE_ANSWER_MS = 2_000;
/** Without a shared worker, how long a live socket waits to see whether this tab becomes the one running the hub. */
const ELSEWHERE_WAIT_MS = 1_500;

/** The phases of a copy that stopped: it answers no query until it is opened anew. */
const STOPPED: ReadonlySet<CopyPhase> = new Set<CopyPhase>(["forbidden", "schema-mismatch", "too-large", "reload", "signed-out"]);
/** Another tab may hold the copies in a moment. */
const BETWEEN_HOLDERS: ReadonlySet<DeviceSyncStatus> = new Set<DeviceSyncStatus>(["starting", "waiting", "elsewhere"]);
/** A watched query's answer stands this long while the copies change hands, so that a page doesn't turn to the server for a moment. */
const HAND_OVER_MS = 1_000;

/** How long a tab whose hub died waits for the browser to start it again itself. */
const HUB_RESTART_WAIT_MS = 1_000;

/** The tab's person has no session any more: it doesn't introduce itself to a new hub. */
const endedForGood = (state: HubState | null) => state?.ended === "signed-out" || state?.ended === "replaced";

class TabSync implements DeviceSync {
  readonly #options: DeviceSyncOptions;
  readonly #app: TabApp;
  readonly #tab = crypto.randomUUID();
  readonly #entries = new Map<string, Entry>();
  readonly #stateListeners = new Set<(state: DeviceSyncState) => void>();
  readonly #calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  /** Writes asked of a hub that went before answering, by ID, with their object's key. */
  readonly #unanswered = new Map<string, string>();
  readonly #released = new Map<string, () => void>();
  readonly #made = new Map<string, MadeWrite>();
  readonly #channels = new Map<number, LiveChannel>();
  #nextChannel = 1;
  readonly #started = Date.now();
  #port: MessagePort | null = null;
  #hubState: HubState | null = null;
  /** Rises each time the copies this tab reads close: what answers next has opened them anew (`CopyAnswer.opening`). */
  #opening = 0;
  #shared = true;
  #holding = false;
  /** Starts or joins the shared worker, again when it died. */
  #sharedWorker: (() => SharedWorker) | null = null;
  #locks: LockManager | null = null;
  /** The lock the current hub holds for its life, and how often a hub asked `hello?`. */
  #hubLock: string | null = null;
  #hellos = 0;
  /** The hub's first `hello?` on this port was answered by the hello `#connect` sent. */
  #introduced = false;
  #unsupported = false;
  #stopped = false;
  /** `signOut` was called. */
  #signedOut = false;
  #nextCall = 1;
  #hold: Hold | null = null;
  /** The last hold letting go after a hand-over, for `stop` to wait on. */
  #lettingGo: Promise<unknown> = Promise.resolve();
  #handOver: HandOver | null = null;
  /** This tab's SQLite worker didn't start: it neither waits for the holder lock nor asks for the copies. */
  #cantHold = false;
  #hub: TabHub | null = null;
  #fallbackChannel: BroadcastChannel | null = null;
  #releaseTab: (() => void) | null = null;
  readonly #stopWaking: () => void;
  #state: DeviceSyncState = { status: "starting", holding: false, saved: false, fallback: null, ended: null, pendingWrites: 0, lost: false, lastTab: true };

  constructor(options: DeviceSyncOptions, app: TabApp) {
    this.#app = app;
    this.#options = options;
    app.signOuts.notePerson(options.person);
    if (typeof window !== "undefined") window.addEventListener("pagehide", this.#onPageHide);
    this.#stopWaking = app.onWake(() => this.#send({ t: "wake" }));
    void this.#start();
  }

  get state(): DeviceSyncState {
    return this.#state;
  }

  subscribe(listener: (state: DeviceSyncState) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  open(spec: DeviceObjectSpec): DeviceCopyHandle {
    const key = objectKeyOf(spec);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        spec,
        refs: 0,
        status: WAITING,
        statusListeners: new Set(),
        changeListeners: new Set(),
        late: NO_LATE,
        lateListeners: new Set(),
        stallWaiters: new Set(),
        writes: { pending: 0, lost: false },
      };
      this.#entries.set(key, entry);
      this.#send({ t: "open", object: spec });
    }
    entry.refs++;
    const held = entry;
    let closed = false;
    return {
      key,
      get status() {
        return held.status;
      },
      subscribe: (listener) => {
        held.statusListeners.add(listener);
        return () => held.statusListeners.delete(listener);
      },
      onChange: (listener) => {
        held.changeListeners.add(listener);
        return () => held.changeListeners.delete(listener);
      },
      get lateOutcomes() {
        return held.late;
      },
      onLateOutcomes: (listener) => {
        held.lateListeners.add(listener);
        return () => held.lateListeners.delete(listener);
      },
      clearLateOutcomes: (ids) => {
        const gone = ids ?? held.late.map((outcome) => outcome.id);
        if (gone.length) this.#send({ t: "late-clear", object: { kind: spec.kind, name: spec.name }, ids: [...gone] });
      },
      inspect: () => this.#call<CopyInspection>({ op: "inspect", object: { kind: spec.kind, name: spec.name } }),
      query: (method, args) => this.#query(held, method, args),
      watch: (method, args, listener) =>
        watchCopy(
          {
            run: async () => {
              const answer = await this.#query(held, method, args);
              return answer.local && this.#opening ? { ...answer, opening: this.#opening } : answer;
            },
            onChange: (onTables) => {
              const changed = (change: CopyChange) => onTables(change.tables);
              held.changeListeners.add(changed);
              return () => held.changeListeners.delete(changed);
            },
            onStatus: (onStatus) => {
              const answers = () => this.#state.status === "ready" && held.status.version !== null;
              let answered = answers();
              let later: ReturnType<typeof setTimeout> | undefined;
              const heard = (outdated: boolean) => {
                const before = answered;
                answered = answers();
                if (before && !answered && !outdated) {
                  clearTimeout(later);
                  // Also when it can answer again by then: the copy may be opening still, or hold rows no one was told of,
                  // saved just before the holder or the hub went.
                  later = setTimeout(() => onStatus(true), HAND_OVER_MS);
                }
                onStatus(outdated);
              };
              const statusChanged = ({ phase }: CopyStatus) => heard(phase === "stalled" || STOPPED.has(phase));
              const stateChanged = ({ status }: DeviceSyncState) => heard(status !== "ready" && !BETWEEN_HOLDERS.has(status));
              held.statusListeners.add(statusChanged);
              this.#stateListeners.add(stateChanged);
              return () => {
                clearTimeout(later);
                held.statusListeners.delete(statusChanged);
                this.#stateListeners.delete(stateChanged);
              };
            },
          },
          listener,
        ),
      write: (method, args) => this.#write(held, method, args),
      instant: spec.instant ?? NO_INSTANT,
      close: () => {
        if (closed) return;
        closed = true;
        if (--held.refs > 0 || this.#entries.get(key) !== held) return;
        this.#entries.delete(key);
        this.#send({ t: "close", object: { kind: spec.kind, name: spec.name } });
        if (held.writes.pending || held.writes.lost) this.#update();
      },
    };
  }

  async signOut(): Promise<"holder" | "folder" | "later"> {
    this.#signedOut = true;
    this.#handOver?.signOut(this.#options.person);
    // One that waits for the copies, or whose worker is starting, mustn't open them now. One that has them deletes them.
    if (this.#hold && this.#hold.generation === null) {
      this.#lettingGo = Promise.all([this.#lettingGo, this.#hold.stop()]);
      this.#hold = null;
      this.#watchHandOver();
    }
    try {
      return await this.#app.signOuts.signOutDeviceCopies(this.#options.person, this.#port);
    } finally {
      await this.stop();
    }
  }

  /** Nothing starts any more: a hello after `signOut` would take the person for signed in again, and the sign-out off the record. */
  get #ending(): boolean {
    return this.#stopped || this.#signedOut;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (typeof window !== "undefined") window.removeEventListener("pagehide", this.#onPageHide);
    this.#stopWaking();
    this.#handOver?.close();
    await Promise.all([this.#hold?.stop(), this.#lettingGo]);
    this.#send({ t: "bye" });
    this.#port?.close();
    this.#port = null;
    this.#hub?.close();
    this.#hub = null;
    this.#fallbackChannel?.close();
    this.#releaseTab?.();
    for (const call of this.#calls.values()) call.reject(new Error("Device sync stopped"));
    this.#calls.clear();
    for (const made of this.#made.values()) made.resolve({ ok: false, error: { code: "unavailable" } });
    this.#made.clear();
    this.#closeChannels(1000, "stopped");
    this.#update();
  }

  // ---- Live sockets ---------------------------------------------------------------

  async liveSocket(object: CopyObject, handlers: SocketHandlers): Promise<LinkSocket | null> {
    if (!(await this.#carries()) || !this.#entries.has(objectKeyOf(object))) return null;
    const channel = this.#nextChannel++;
    return new Promise((resolve) => {
      this.#channels.set(channel, { handlers, open: false, resolve });
      if (this.#send({ t: "live-open", channel, object: { kind: object.kind, name: object.name } })) return;
      this.#channels.delete(channel);
      resolve(null);
    });
  }

  /** Whether a hub can carry this tab's live sockets: once one is reachable, or never. */
  #carries(): Promise<boolean> {
    const decide = (): boolean | null => {
      const { status } = this.#state;
      if (status === "starting" || status === "ready" || status === "waiting") return this.#port ? true : null;
      // Without a shared worker the tab that holds runs the hub; this one may yet, after first paint.
      if (status === "elsewhere") return Date.now() - this.#started < ELSEWHERE_WAIT_MS ? null : false;
      return false;
    };
    const now = decide();
    if (now !== null) return Promise.resolve(now);
    return new Promise((resolve) => {
      const check = () => {
        const decided = decide();
        if (decided === null) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(decided);
      };
      const unsubscribe = this.subscribe(check);
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(decide() ?? false);
      }, ELSEWHERE_WAIT_MS);
    });
  }

  #channelSocket(channel: number): LinkSocket {
    return {
      send: (data) => {
        if (this.#channels.get(channel)?.open) this.#send({ t: "live-send", channel, data });
      },
      close: () => {
        if (this.#channels.delete(channel)) this.#send({ t: "live-close", channel });
      },
    };
  }

  /** Every channel closes (this tab stopped, or a new hub doesn't know them); their clients reconnect. */
  #closeChannels(code: number, reason: string) {
    const channels = [...this.#channels.values()];
    this.#channels.clear();
    for (const channel of channels) {
      if (channel.open) channel.handlers.close(code, reason);
      else channel.resolve?.(null);
    }
  }

  // ---- Starting ---------------------------------------------------------------

  async #start() {
    const locks = this.#options.locks ?? (typeof navigator !== "undefined" ? navigator.locks : undefined);
    if (!locks || typeof Worker === "undefined") {
      this.#unsupported = true;
      return this.#update();
    }
    const given = this.#options.workers?.sharedWorker;
    const sharedWorker = given !== undefined ? given : typeof SharedWorker === "function" ? this.#app.createSharedWorker : null;
    this.#shared = sharedWorker !== null;
    this.#sharedWorker = sharedWorker;
    this.#locks = locks;
    // Held for the tab's life, so the hub learns when the tab closes.
    await new Promise<void>((granted) => {
      locks
        .request(
          `${this.#app.tabLockPrefix}${this.#tab}`,
          () =>
            new Promise<void>((release) => {
              this.#releaseTab = release;
              granted();
            }),
        )
        .catch(() => granted());
    });
    if (this.#ending) return this.#releaseTab?.();
    if (sharedWorker) {
      try {
        this.#connect(sharedWorker().port);
      } catch {
        this.#unsupported = true;
        return this.#update();
      }
    }
    this.#update();
    await (this.#options.afterFirstPaint ?? afterFirstPaint)();
    // A tab the hub can't talk to mustn't hold the copies the hub's own tabs wait for.
    if (this.#ending || this.#state.status === "other-build") return;
    this.#hold = this.#holdCopies(locks);
    // Without a shared worker each tab has a hub of its own, whatever its build.
    if (!this.#shared) return;
    this.#handOver = new HandOver({
      channel: handOverChannel(this.#app.holderLock),
      openedAt: this.#options.openedAt ?? performance.timeOrigin,
      hub: () => this.#hubLock,
      onAsked: () => this.#letGo(),
      // The hub's answer to it goes to no one: the tab that signs out asks its own.
      onSignOut: (person) => void this.#send({ t: "sign-out", id: 0, person }),
    });
    this.#handOver.announce();
    this.#watchHandOver();
  }

  #holdCopies(locks: LockManager): Hold {
    const hold = holdCopies({
      lock: this.#app.holderLock,
      locks,
      createWorker: this.#options.workers?.sqliteWorker ?? this.#app.createSqliteWorker,
      attach: (port, generation) => this.#attach(port, generation),
      release: (generation) => this.#release(generation),
      onHolding: (holding) => {
        this.#holding = holding;
        this.#update();
      },
      onFailed: () => {
        // One replaced meanwhile (`#queueAgain`) leaves the try to the hold that took its place.
        if (this.#hold !== hold) return;
        this.#cantHold = true;
        this.#watchHandOver();
      },
    });
    return hold;
  }

  /** This tab asks other builds for the copies while its hub has no holder and it waits for the lock. */
  #watchHandOver() {
    if (this.#handOver) this.#handOver.waiting = this.#state.status === "waiting" && !this.#holding && this.#hold !== null && !this.#cantHold;
  }

  /**
   * A later page of another build is there. The holding tab lets go once its
   * hub is idle, and one whose worker is starting once it is asked again. A
   * tab that waits for the lock steps behind only when its hub has no holder
   * and none of its writes waits: until then it is next, so this build's
   * waiting writes stay with the hub that has them if the holding tab closes.
   */
  #letGo() {
    if (!this.#hold) return;
    const { generation } = this.#hold;
    if (generation) this.#send({ t: "holder-yield", generation });
    else if (!this.#hold.starting && !this.#hubState?.holder && !this.#state.pendingWrites) this.#queueAgain();
  }

  /** Lets the holder lock go, or stops waiting for it, and waits for it again behind the tabs that wait now. */
  #queueAgain() {
    if (!this.#hold || !this.#locks || this.#ending || this.#cantHold) return;
    const before = this.#hold;
    this.#hold = this.#holdCopies(this.#locks);
    this.#lettingGo = Promise.all([this.#lettingGo, before.stop()]);
  }

  /** Waits on the lock the hub's shared worker holds: granted, the worker is gone, and a crashed one tells no one. */
  #watchHub(lock: string) {
    if (this.#hubLock === lock) return;
    this.#hubLock = lock;
    this.#handOver?.hubKnown();
    const hellos = this.#hellos;
    void this.#locks
      ?.request(lock, async () => {
        // WebKit starts the worker again by itself and the new hub asks `hello?`.
        setTimeout(() => {
          if (!this.#ending && this.#hubLock === lock && this.#hellos === hellos) this.#hubDied();
        }, HUB_RESTART_WAIT_MS);
      })
      .catch(() => undefined);
  }

  /** The shared worker crashed: starts (or joins) a new one and introduces this tab. */
  #hubDied() {
    if (!this.#sharedWorker || endedForGood(this.#hubState)) return;
    this.#hubLock = null;
    this.#hubState = null;
    this.#port?.close();
    for (const entry of this.#entries.values()) {
      entry.status = { ...entry.status, phase: "waiting" };
      for (const listener of [...entry.statusListeners]) tell(listener, entry.status);
    }
    this.#update();
    this.#forgetHub("The shared worker died");
    try {
      this.#connect(this.#sharedWorker().port);
    } catch {
      this.#unsupported = true;
      return this.#update();
    }
    this.#handBack();
  }

  /** What the old hub was asked gets no answer, and it carried this tab's live channels: callers and clients go on without it. */
  #forgetHub(reason: string) {
    this.#opening++;
    const calls = [...this.#calls.values()];
    this.#calls.clear();
    for (const call of calls) call.reject(new Error(reason));
    this.#closeChannels(1006, "hub restarted");
  }

  /** Tells the hub which writes this tab got no answer to. Told again to each new hub, since the one that hears may not be the one that opens the copy. */
  #forgetUnanswered() {
    const byObject = new Map<string, string[]>();
    for (const [id, key] of this.#unanswered) byObject.set(key, [...(byObject.get(key) ?? []), id]);
    for (const [key, ids] of byObject) {
      const entry = this.#entries.get(key);
      if (entry) this.#send({ t: "forget", object: { kind: entry.spec.kind, name: entry.spec.name }, ids });
    }
    // Kept short: a hub that restarts again is told the latest ones.
    for (const id of [...this.#unanswered.keys()].slice(0, Math.max(0, this.#unanswered.size - MAX_UNANSWERED))) this.#unanswered.delete(id);
  }

  /** A new hub doesn't know this tab's waiting writes: they go again under their first IDs and `now`, and the copies if this tab holds them. */
  #handBack() {
    this.#forgetUnanswered();
    for (const made of this.#made.values()) {
      const entry = this.#entries.get(made.key);
      if (entry) this.#send({ t: "resend", object: { kind: entry.spec.kind, name: entry.spec.name }, write: made.write });
    }
    if (this.#holding) this.#hold?.reattach();
  }

  /** Talks to a hub over `port`: says hello and opens what this tab has open. */
  #connect(port: MessagePort) {
    this.#port = port;
    this.#introduced = false;
    port.onmessage = (event) => this.#onHub(event.data as HubMessage);
    this.#hello();
  }

  #hello() {
    this.#send({
      t: "hello",
      v: this.#app.transportVersion,
      tab: this.#tab,
      person: this.#options.person,
      viewAs: this.#options.viewAs,
      wipes: this.#app.signOuts.signOutRecord(),
    });
    for (const entry of this.#entries.values()) {
      this.#send({ t: "open", object: entry.spec });
      // A new hub says only what it has.
      entry.writes = { pending: 0, lost: false };
      this.#setLate(entry, NO_LATE);
    }
    this.#update();
  }

  #setLate(entry: Entry, outcomes: readonly LateOutcome[]) {
    if (entry.late === outcomes) return;
    entry.late = outcomes;
    for (const listener of [...entry.lateListeners]) tell(listener, outcomes);
  }

  #attach(port: MessagePort, generation: string) {
    if (!this.#shared) {
      // No shared worker: this tab runs the hub and owns the sockets.
      const hub = this.#app.createHub();
      this.#hub = hub;
      const channel = new MessageChannel();
      hub.connect(channel.port1);
      this.#connect(channel.port2);
      this.#listenForSignOuts(hub);
    }
    this.#port?.postMessage({ t: "holder", generation } satisfies TabMessage, [port]);
  }

  #release(generation: string): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, RELEASE_ANSWER_MS);
      this.#released.set(generation, () => {
        clearTimeout(timer);
        resolve();
      });
      if (!this.#send({ t: "holder-release", generation })) resolve();
    });
  }

  /** Other tabs ask the holding tab's hub to delete a person's copies over a broadcast channel. */
  #listenForSignOuts(hub: TabHub) {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(this.#app.fallbackChannel);
    this.#fallbackChannel = channel;
    channel.onmessage = async (event) => {
      const message = event.data as TabMessage;
      if (message?.t !== "sign-out") return;
      const asking = new MessageChannel();
      hub.connect(asking.port1);
      asking.port2.start();
      const wiped = await askHubToSignOut(asking.port2, message.person);
      asking.port2.postMessage({ t: "bye" } satisfies TabMessage);
      asking.port2.close();
      channel.postMessage({ t: "signed-out", id: message.id, wiped } satisfies HubMessage);
    };
  }

  // ---- The hub's messages -----------------------------------------------------

  #onHub(message: HubMessage) {
    switch (message.t) {
      case "hello?":
        // A new hub (a restarted shared worker) on a port that said hello before: introduce this tab again.
        if (!this.#introduced) {
          this.#introduced = true;
          return;
        }
        this.#hellos++;
        this.#forgetHub("The shared worker restarted");
        // This tab's person signed out or was replaced: its hello would end the session of the one signed in now.
        if (this.#signedOut || endedForGood(this.#hubState)) return;
        this.#hello();
        return this.#handBack();
      case "hub":
        return this.#watchHub(message.lock);
      case "token?":
        return void this.#options.getToken({ forceRefresh: message.forceRefresh }).then(
          (token) => this.#send({ t: "token", id: message.id, token }),
          (error: unknown) =>
            this.#send({ t: "token", id: message.id, token: null, error: error instanceof Error ? error.message : "The token request failed" }),
        );
      case "state":
        this.#hubState = message.state;
        return this.#update();
      case "status": {
        const entry = this.#entries.get(message.object);
        if (!entry) return;
        entry.status = message.status;
        if (message.status.phase === "stalled") for (const stalled of [...entry.stallWaiters]) stalled();
        for (const listener of [...entry.statusListeners]) tell(listener, message.status);
        return;
      }
      case "changed": {
        const entry = this.#entries.get(message.object);
        const change: CopyChange = message.notice
          ? { tables: message.tables, version: message.version, notice: message.notice }
          : { tables: message.tables, version: message.version };
        for (const listener of [...(entry?.changeListeners ?? [])]) tell(listener, change);
        return;
      }
      case "settled": {
        const made = this.#made.get(message.id);
        if (!made) return;
        this.#made.delete(message.id);
        return made.resolve(message.ok ? { ok: true } : { ok: false, error: message.error });
      }
      case "writes": {
        const entry = this.#entries.get(message.object);
        if (!entry) return;
        entry.writes = { pending: message.pending, lost: message.lost };
        return this.#update();
      }
      case "late": {
        const entry = this.#entries.get(message.object);
        if (!entry) return;
        this.#setLate(entry, message.outcomes.length ? message.outcomes : NO_LATE);
        return;
      }
      case "reload":
        return this.#options.onReload?.();
      case "wiped":
        return this.#app.signOuts.forgetSignOuts(message.persons);
      case "holder-released":
        this.#released.get(message.generation)?.();
        this.#released.delete(message.generation);
        return;
      case "holder-yielded": {
        // Another generation is a newer hold of this tab's, which the hub hasn't let go.
        const generation = this.#hold?.generation ?? null;
        if (generation === null || generation === message.generation) this.#queueAgain();
        return;
      }
      case "answer": {
        const call = this.#calls.get(message.id);
        if (!call) return;
        this.#calls.delete(message.id);
        if (message.error !== undefined) call.reject(new Error(message.error));
        else call.resolve(message.value);
        return;
      }
      case "problem":
        return this.#options.onProblem?.(message.object, message.message);
      case "checked":
        return this.#options.onChecked?.(message.object, { version: message.version, mismatches: message.mismatches });
      case "step":
        return this.#options.onStep?.(message.object, message.step, message.at);
      case "signed-out":
        // Answered to `askHubToSignOut`'s own listener.
        return;
      case "live-opened": {
        const channel = this.#channels.get(message.channel);
        if (!channel || channel.open) return;
        channel.open = true;
        channel.resolve?.(this.#channelSocket(message.channel));
        channel.resolve = null;
        return;
      }
      case "live-message": {
        const channel = this.#channels.get(message.channel);
        if (channel?.open) channel.handlers.message(message.data);
        return;
      }
      case "live-closed": {
        const channel = this.#channels.get(message.channel);
        if (!channel) return;
        this.#channels.delete(message.channel);
        if (channel.open) channel.handlers.close(message.code, message.reason);
        else channel.resolve?.(null);
        return;
      }
    }
  }

  /** A query over the entry's copy; not ready without a holder or a snapshot, unavailable when the hub fails. */
  async #query(entry: Entry, method: string, args: Json): Promise<CopyAnswer> {
    if (this.#state.status !== "ready" || entry.status.version === null || this.#entries.get(objectKeyOf(entry.spec)) !== entry)
      return { local: false, reason: "not-ready" };
    if (entry.status.phase === "stalled") return STALLED;
    // A query the frozen holder never answers ends when the copy is marked stalled, so the read can go to the object.
    let stalled = () => {};
    const whenStalled = new Promise<CopyAnswer>((resolve) => {
      stalled = () => resolve(STALLED);
      entry.stallWaiters.add(stalled);
    });
    try {
      return await Promise.race([this.#call<CopyAnswer>({ op: "query", object: { kind: entry.spec.kind, name: entry.spec.name }, method, args }), whenStalled]);
    } catch {
      return { local: false, reason: "unavailable" };
    } finally {
      entry.stallWaiters.delete(stalled);
    }
  }

  /** An instant write over the entry's copy; trouble answers not local, so the caller sends it as a confirmed write. */
  async #write(entry: Entry, method: string, args: Json): Promise<InstantWrite> {
    const key = objectKeyOf(entry.spec);
    if (!(entry.spec.instant ?? NO_INSTANT).includes(method)) return { local: false, reason: "no-method" };
    if (entry.writes.lost) return { local: false, reason: "lost" };
    if (this.#state.status !== "ready" || entry.status.version === null || this.#entries.get(key) !== entry) return { local: false, reason: "not-ready" };
    const write: TabWrite = { id: crypto.randomUUID(), method, args };
    let answer: WriteAnswer;
    try {
      answer = await this.#call<WriteAnswer>({ op: "write", object: { kind: entry.spec.kind, name: entry.spec.name }, write });
    } catch {
      // The hub went before it answered. The copy may have saved the write: the caller sends it another way, so no hub may send it too.
      this.#unanswered.set(write.id, key);
      this.#forgetUnanswered();
      return { local: false, reason: "unavailable" };
    }
    if (!answer.local || !("value" in answer)) return answer;
    // The hub answers before it can settle (the object hasn't seen the write yet), so the record is in place in time.
    const settled = new Promise<Settled>((resolve) => this.#made.set(write.id, { key, write: { ...write, now: answer.now }, resolve }));
    if (this.#stopped) this.#made.get(write.id)?.resolve({ ok: false, error: { code: "unavailable" } });
    return { local: true, value: answer.value, settled };
  }

  #call<T>(request: DistributiveOmit<Extract<TabMessage, { t: "call" }>, "t" | "id">): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.#nextCall++;
      this.#calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
      if (!this.#send({ t: "call", id, ...request })) {
        this.#calls.delete(id);
        reject(new Error("No hub: this tab doesn't sync"));
      }
    });
  }

  #send(message: TabMessage): boolean {
    if (!this.#port) return false;
    try {
      this.#port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  #onPageHide = (event: PageTransitionEvent) => {
    // A page kept in the back-forward cache may come back; the hub learns of a real close through the tab's lock too.
    if (!event.persisted) this.#send({ t: "bye" });
  };

  #update() {
    const hub = this.#hubState;
    const status: DeviceSyncStatus = this.#stopped
      ? "stopped"
      : this.#unsupported
        ? "unsupported"
        : hub?.ended === "other-build"
          ? "other-build"
          : hub?.ended
            ? "ended"
            : !this.#shared && !this.#holding
              ? "elsewhere"
              : !hub
                ? "starting"
                : hub.holder
                  ? "ready"
                  : "waiting";
    let pendingWrites = 0;
    let lost = false;
    for (const entry of this.#entries.values()) {
      pendingWrites += entry.writes.pending;
      lost ||= entry.writes.lost;
    }
    const next: DeviceSyncState = {
      status,
      holding: this.#holding,
      saved: hub?.saved ?? false,
      fallback: hub?.fallback ?? null,
      ended: hub?.ended ?? null,
      pendingWrites,
      lost,
      lastTab: typeof hub?.tabs !== "number" || hub.tabs <= 1,
    };
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return;
    if (status === "other-build" && this.#hold) {
      void this.#hold.stop();
      this.#hold = null;
    }
    if (this.#state.status === "ready" && status !== "ready") this.#opening++;
    this.#state = next;
    this.#watchHandOver();
    for (const listener of [...this.#stateListeners]) tell(listener, next);
  }
}
