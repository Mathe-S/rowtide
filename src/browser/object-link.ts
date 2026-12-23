import { CATCH_UP_WINDOW_MS, migrationsIn, type CopyWriteResult, type Json } from "../core/index.js";
import { Backoff } from "./backoff.js";
import { objectKeyOf } from "./endpoints.js";
import { labelSchemaVersion, type CheckResult, type SyncMessage } from "./device-copy.js";
import type { CopyState, DrainArgs, ForgetArgs, OpenArgs, OpenedCopy, SnapshotOutcome, WriteArgs } from "./holder.js";
import type { CopyInboxItem, DrainResult, WriteSettled } from "./instant-writes.js";
import { DEFAULT_MAX_WRITE_BYTES, DEFAULT_SAVED_WAITING_WRITES, LinkWrites, MAX_WAITING_MS, MAX_WAITING_WRITES } from "./link-writes.js";
import type { LinkClientMessage, LinkKeepalive, LinkServerMessage, LinkSocket, LinkWire, OpenSocket, SocketChannels } from "./link-wire.js";
import type {
  CopyAnswer,
  CopyInspection,
  CopyMode,
  CopyPhase,
  CopyQueryArgs,
  CopyStep,
  CopyStatus,
  DeviceObjectSpec,
  HubMessage,
  LinkCounters,
  TabWrite,
  WriteAnswer,
} from "./messages.js";
import { copyWrite, type PendingWrite, type PendingWrites } from "./pending-writes.js";
import { HOLDER_GONE } from "./rpc.js";
import { sizeOfWrite, type LateOutcome } from "./saved-writes.js";
import { TokenRefresh } from "./session-tokens.js";

/**
 * One object's socket and copy in the hub:
 * the message flow of `copy-store.ts`'s header, driven over one socket per
 * object for every tab, with the copy in the holder.
 *
 * ```text
 * holder opens the copy ┐
 *                       ├─ sync ─┬─ snapshot → holder fetches and applies → sync
 *          socket opens ┘        ├─ delta / visible → holder applies → rows, or sync when out of step
 *                                ├─ reload → every copy stops; the app asks to reload
 *                                ├─ checks → check, once the copy is whole → compared; fetched again when it differs
 *                                └─ error without ID: forbidden → copy deleted · too_large → stopped · other → sync later
 * ```
 *
 * - **Start.** The copy opens and the socket connects side by side (a
 *   returning visit's catch-up waits for the slower of the two, not both);
 *   `sync` goes once, when both are there.
 *
 * - **Order.** Socket messages wait in an inbox, and holder calls run one at
 *   a time in a queue, so the copy sees messages in socket order (the
 *   object's order guarantee). Each turn takes everything waiting into one
 *   holder call (`drain`, one transaction with the instant writes' rebase,
 *   the instant writes' rebase), up to a snapshot, which goes on its own. A delta that
 *   arrives with no holder is dropped: the next holder's copy resumes from
 *   its saved version with a new `sync`. The object's answers to writes are
 *   never dropped.
 * - **Asked again.** Sending `sync` takes the copy back to its saved version,
 *   as opening it in another tab does, so rows sent before the object read
 *   that `sync` no longer fit it: taken
 *   as they come, a `visible` list among them would carry the version past
 *   changes the copy never got. Each `sync` has a number, the object puts it
 *   on what it sends, and what carries an older one is dropped here, all but
 *   its notice. An object of an older build numbers nothing: a second
 *   `sync` goes to it on a new socket, unless the first ended in a
 *   `snapshot`, after which it sends nothing more.
 * - **Socket**: the
 *   token in the subprotocol list only, a keepalive every 30 s and as a tab
 *   wakes, a fresh
 *   token sent a minute before expiry, a new token after the wire's expired-token close code
 *   or a socket that failed to open, another person after the wire's own close code for that, backoff
 *   after any other drop, and closed
 *   10 s after the last tab lets go, or, with instant writes still waiting,
 *   once they settle, pass the drop limits, or two minutes more have passed
 *   : the writes outlive the tab that made them.
 * - **Hand-over.** A new holder reopens the copy from its file, runs the
 *   pending writes again there, and the link sends `sync` on the socket it
 *   already has. The pending writes live in the link (`link-writes.ts`), not
 *   in the holder, so they survive it.
 * - **Instant writes**. A tab's write runs in the copy (the
 *   holder's `write`) and then waits in `link-writes.ts`, which sends it as
 *   `mut` (again on each new socket, before newer ones), tells its tab once
 *   the object settled it (the answers go through `drain`), and keeps the
 *   drop limits. While the socket is down, writes run in the copy and wait.
 */

export const IDLE_CLOSE_MS = 10_000;
/** A socket open this long worked: the next drop starts the reconnect delays over. After a shorter one they go on growing, or an object that accepts and closes would be dialled twice a second. */
export const STEADY_SOCKET_MS = 5_000;
/** An expired token reconnects the socket at once at most this often; sooner, a `token_expired` answer is passed on and a close waits its turn. */
const RENEW_AGAIN_AFTER_MS = 10_000;
/** A copy whose schema the object doesn't share, or that a message can't reach, tries again this much later (a deploy may have caught up, a row may have shrunk). */
export const SCHEMA_RETRY_MS = 10 * 60_000;
/** Failed applies in a row after which the copy is emptied for a snapshot. */
const FAILURES_BEFORE_RESET = 3;

/**
 * A turn of the link's queue unanswered this long marks the copy stalled: a
 * holder tab the browser froze in the background answers nothing, so the
 * copy stops moving while it still reads as current. Reads then go to the
 * object until the holder answers again.
 */
export const HOLDER_STALL_MS = 5_000;

/**
 * A copy whose socket is down or whose catch-up was refused this long, while
 * the device is online, reads as `stalled` too: it can't hear the object's
 * commits, and a socket that keeps failing to open (or hangs while opening)
 * would otherwise leave every screen on the copy's old rows until a reload.
 * Offline, the copy keeps answering: that is what it is for.
 */
export const BEHIND_READS_MS = 5_000;

/** The phases in which the copy hears nothing from the object. */
const BEHIND_PHASES: ReadonlySet<CopyPhase> = new Set(["connecting", "retrying"]);

/** How long a returning copy's catch-up over HTTP may take before the socket's is waited for alone. */
export const CATCH_UP_WAIT_MS = 3_000;

export type StopReason = Extract<CopyPhase, "forbidden" | "schema-mismatch" | "too-large" | "reload" | "signed-out">;

/** A holder as a link calls it. */
export type HolderHandle = {
  generation: number;
  /** Whether its copies are saved to the device; false for a holder that fell back to memory. */
  saved?: boolean;
  call<T>(op: string, args: unknown): Promise<T>;
};

/** What the hub gives each link. */
export type LinkHost = {
  /** The application's socket protocol. */
  wire: LinkWire;
  /** The application's own channels on this link's socket; `noChannels` for none. */
  channels(): SocketChannels;
  /** The session's person and copy mode, or null when no session runs. */
  session(): { person: string; mode: CopyMode } | null;
  holder(): HolderHandle | null;
  token(options: { force?: boolean; newerThan?: string }): Promise<string | null>;
  socketUrl(spec: DeviceObjectSpec): string;
  /** The absolute snapshot URL for a path the object named, or null when it isn't a same-origin `/live/` path. */
  snapshotUrl(path: string): string | null;
  /** The absolute URL of the object's catch-up over HTTP, or null for none; without it, only the socket catches up. */
  catchUpUrl?(spec: DeviceObjectSpec): string | null;
  openSocket?: OpenSocket;
  /** For a returning copy's catch-up over HTTP before its socket opens; without it, only the socket catches up. */
  fetch?: typeof fetch;
  /** Sends to every tab that has this object open. */
  notify(message: HubMessage): void;
  /** Deletes the person's copy of this object, now or when a holder attaches. */
  wipeCopy(spec: DeviceObjectSpec): Promise<void>;
  signedOut(): void;
  otherPerson(): void;
  reload(): void;
  /** The object's copies are of another schema; `objectSchema` is the one it sent. */
  schemaMismatch(objectSchema: string, deviceSchema: string): void;
  /** Sends to one tab (a write's `settled`); false when it is no longer there. */
  tell(tab: string, message: HubMessage): boolean;
  /** Whether a tab is still there. */
  hasTab(tab: string): boolean;
  /** The caller the session's token names: writes a copy saved run as it. */
  caller?(): Promise<unknown>;
  /** The host's limits for a copy that saves its writes: how old one may be and still be sent (`CATCH_UP_WINDOW_MS`), and how many may wait (`DEFAULT_SAVED_WAITING_WRITES`). */
  savedWrites?: { maxAgeMs?: number; maxWaiting?: number };
  maxWriteBytes?: number;
  /** Tests: the drop limits instead of 200 writes and two minutes. */
  writeLimits?: { writes: number; ms: number };
  /** Tests: `HOLDER_STALL_MS` instead. */
  stallMs?: number;
  /** Tests: `BEHIND_READS_MS` instead. */
  behindMs?: number;
  /** `busy` may have ended for a reason other than a write settling. */
  quiet?(): void;
  /** Whether the device is online; `navigator.onLine` when left out. */
  online?: () => boolean;
  random?: () => number;
};

type CopyRef = { id: number; generation: number };
type SnapshotMessage = Extract<LinkServerMessage, { t: "snapshot" }>;
/** `asked`: the number of the `sync` a sync message answers; absent on the object's answers to writes. */
type InboxEntry = { item: CopyInboxItem | SnapshotMessage; asked?: number };
type Holder = HolderHandle;

/** One try to run a tab's write in the copy: `stamped` once it has its time, `taken` once the link sends it for a tab that closed. */
type WriteAttempt<Caller> = { stamped?: PendingWrite<Caller>; taken: boolean };

export class ObjectLink<Caller> {
  readonly key: string;
  readonly spec: DeviceObjectSpec;
  readonly #host: LinkHost;
  /** Instant writes waiting for the object (`link-writes.ts`). */
  readonly #writes: LinkWrites<Caller>;
  readonly #counters: LinkCounters = { syncs: 0, outOfStep: 0, snapshots: 0, resets: 0, failures: 0, checks: 0, mismatches: 0 };
  /** The number of the `sync` after which the object offered to compare the copy, or null. */
  #checkOffered: number | null = null;
  /** Every row the copy asked for had come after the last messages. */
  #whole = false;
  /** The copy differed from the object's rows, was fetched again and hasn't been found the same since. */
  #refetched = false;
  readonly #backoff: Backoff;
  /** Starts the reconnect delays over once a socket has stayed open. */
  #steadyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delays between `sync`s the object answered with trouble, or that failed to apply. */
  readonly #syncBackoff: Backoff;
  /** Starts them over once the copy has stayed whole. */
  #wholeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tabs that have the object open, by ID. */
  readonly #wanted = new Set<string>();
  #status: CopyStatus = { phase: "waiting", version: null };
  #stopped: StopReason | null = null;
  #closed = false;
  #copy: CopyRef | null = null;
  #opening = false;
  /** A new socket's first `sync` waits in the queue behind the copy's opening: the opening leaves it to that. */
  #syncQueued = false;
  #socket: LinkSocket | null = null;
  #sockets = 0;
  #connecting = false;
  #forceToken = false;
  /** When a `token_expired` answer last made the socket reconnect. */
  #renewedAt = 0;
  #failures = 0;
  #queue: Promise<void> = Promise.resolve();
  /** The steps told since the last socket opened. */
  readonly #stepped = new Set<CopyStep>();
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #resyncTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #refresh: TokenRefresh;
  #keepalive: LinkKeepalive | null = null;
  /** A queued holder call has gone unanswered past `HOLDER_STALL_MS` (`status` then reads `stalled`). */
  #stalled = false;
  /** The holder calls unanswered that long now: the copy reads as stalled until the last of them ends. */
  #overdue = 0;
  /** The copy has heard nothing from the object for `BEHIND_READS_MS` while online (`status` then reads `stalled`). */
  #behind = false;
  #behindTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last message failed to apply (a full disk, a broken file) and none has applied since: the copy is missing rows (`status` then reads `stalled`). */
  #broken = false;
  /** Instant writes the holder is running, let go as `unavailable` when it stalls. */
  readonly #stallWaiters = new Set<() => void>();
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Socket messages and write answers waiting for the holder, in order. */
  #inbox: InboxEntry[] = [];
  #pumpQueued = false;
  /** A snapshot is downloading: writes wait for it rather than behind it. */
  #downloading = false;
  /** The current socket has sent `sync`, so the object answers `rows` on it. */
  #socketSynced = false;
  /** Rises each time the copy goes back to its saved version, and is the number of the `sync` sent for that: rows sent for an earlier one no longer fit it. */
  #asked = 0;
  /** The number of the last `sync` sent on the current socket. */
  #socketAsked = 0;
  /** The object puts the `sync`'s number on what it sends. Per socket: its build may change between two. */
  #numbered = false;
  /** The object answered `sync` on the current socket, and isn't of an older release: writes go out. */
  #admitted = false;
  /** The object sends no rows until the next `sync`: the socket has sent none, or its last one ended in a `snapshot`. An error doesn't say so: it may answer something else. */
  #quiet = true;
  /**
   * A socket dropped, and the next one's `sync` isn't answered yet: commits
   * meanwhile sent their notices to no one. One that wrote only tables
   * without a visibility rule left the version as it
   * was, so the catch-up's delta shows nothing of it.
   */
  #missedNotices = false;
  /**
   * The last tab let go and `IDLE_CLOSE_MS` passed with instant writes still
   * waiting: the link stays, sending them, until they settle. In a copy that
   * doesn't save them, only until they pass the drop limits, or
   * `MAX_WAITING_MS` more pass.
   */
  #idleWithWrites = false;
  /** The last copy opened saves its writes. */
  #saves = false;
  /** A copy has opened under this link, so its list has every write the copy saved before: a hub that restarted lacks the older ones until then. */
  #opened = false;
  /** Writes that ended without being applied and that no tab heard of (`late`). */
  #late: LateOutcome[] = [];
  /** Refusals of writes no tab waits for, received with no copy open: recorded once one opens. */
  #heldRefusals: CopyInboxItem[] = [];
  /**
   * Writes that ended here, or that a tab sends another way, while no copy
   * was open to forget them: every opening takes up what the copy saved
   * (another hub may have used it meanwhile), but for these. A copy opened
   * in memory because the files were busy can't forget them either: they
   * stay here for the next saved one.
   */
  #leaveOut = new Set<string>();
  /** Late outcomes no copy holds. */
  #unsaved: LateOutcome[] = [];
  /** The session's caller, as of the last copy opened: a link serves one person. */
  #caller: Caller | null = null;
  /** Writes let go when the holder stalled, that it may still run and that are then undone. */
  #undoing = 0;
  /** Ended writes to clear from the copy once one is open. */
  #clearLater = new Set<string>();
  /** After a read that failed over rows that stand (the disk): the pages ask again then, as nothing else may tell them to. */
  #readTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #readBackoff: Backoff;
  /** Called once the link closes itself for being idle. */
  onIdle: (() => void) | null = null;
  /** The application's channels on this socket (`SocketChannels`). */
  readonly #live: SocketChannels;
  readonly #wire: LinkWire;

  constructor(spec: DeviceObjectSpec, host: LinkHost) {
    this.spec = spec;
    this.key = objectKeyOf(spec);
    this.#host = host;
    this.#wire = host.wire;
    this.#live = host.channels();
    this.#writes = new LinkWrites<Caller>(
      this.key,
      {
        send: (message) => this.#send(message),
        socketOpen: () => this.#socket !== null,
        notify: (message) => {
          host.notify(message);
          // The waiting writes moved: an idle link they kept open may close now.
          if (message.t === "writes" && this.#idleWithWrites && !this.#writesWaiting) this.#closeIdle();
        },
        tell: (tab, message) => host.tell(tab, message),
      },
      // A copy that saves its writes keeps them however long the socket is down.
      () =>
        host.writeLimits ??
        (this.#savesWrites
          ? { writes: host.savedWrites?.maxWaiting ?? DEFAULT_SAVED_WAITING_WRITES, ms: Number.POSITIVE_INFINITY }
          : { writes: MAX_WAITING_WRITES, ms: MAX_WAITING_MS }),
    );
    this.#backoff = new Backoff({ random: host.random });
    // A fresh token a minute before the socket's runs out. While no tab answers, the object closes the socket for an expired one (4001) and the link reconnects.
    this.#refresh = new TokenRefresh({
      expiryOf: host.wire.expiryOf,
      newer: (token) => this.#host.token({ newerThan: token }),
      open: () => !this.#closed && this.#socket !== null,
      send: (token) => void this.#send({ t: "auth", token }),
      signedOut: () => this.#host.signedOut(),
      beforeExpiryMs: host.wire.refreshBeforeExpiryMs,
      atLeastAfterMs: host.wire.refreshAtLeastAfterMs,
    });
    this.#syncBackoff = new Backoff({ random: host.random });
    this.#readBackoff = new Backoff({ random: host.random });
  }

  get status(): CopyStatus {
    return this.#handedOff ? { ...this.#status, phase: "stalled" } : this.#status;
  }

  /** Reads and writes go to the object: the holder is frozen, or the copy hears nothing from the object or can't apply it. */
  get #handedOff(): boolean {
    return this.#stalled || this.#behind || this.#broken;
  }

  /** How many tabs have the object open. */
  get wanted(): number {
    return this.#wanted.size;
  }

  get stopped(): StopReason | null {
    return this.#stopped;
  }

  /** The instant writes waiting for the object, in the order they were made. */
  get pending(): PendingWrites<Caller> {
    return this.#writes.pending;
  }

  /** Past the drop limits: new writes aren't run here. */
  get lost(): boolean {
    return this.#writes.lost;
  }

  /** Writes that ended without being applied and that no tab heard of. */
  get late(): readonly LateOutcome[] {
    return this.#late;
  }

  /**
   * The person has seen these ended writes: the copy forgets them, now or
   * when it next opens. An open copy forgets them first and the tabs hear
   * after, so a notice that has gone stays gone though the browser closes.
   */
  async clearLate(ids: readonly string[]) {
    const gone = new Set(ids);
    if (!this.#late.some((outcome) => gone.has(outcome.id))) return;
    this.#unsaved = this.#unsaved.filter((outcome) => !gone.has(outcome.id));
    // A frozen holder doesn't keep the notice up: it, or the next one, forgets them later.
    await this.#unlessStalled(this.#clearEnded([...gone]));
    if (!this.#closed) this.#setLate(this.#late.filter((outcome) => !gone.has(outcome.id)));
  }

  /** A tab got no answer to these writes and sends them another way: a copy that saved one must not send it too. */
  forgetUnanswered(ids: readonly string[]) {
    for (const id of ids) if (!this.pending.has(id)) this.#leaveOut.add(id);
  }

  /** The copy keeps its writes on the device, however long the socket is down. With no holder, as the last copy opened did. */
  get #savesWrites(): boolean {
    if (this.#host.writeLimits) return false;
    const holder = this.#host.holder();
    return holder ? holder.saved === true : this.#saves;
  }

  /** A tab opened the object. A link stopped for `forbidden` tries again when a tab opens it anew, and one for `reload` when a page loaded since then does. */
  want(tab: string) {
    this.#wanted.add(tab);
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    this.#idleWithWrites = false;
    if (this.#stopped === "forbidden" && this.#wanted.size === 1) this.#stopped = null;
    if (this.#stopped === "reload") {
      this.#stopped = null;
      // Opened again: it lists the writes the stop let go of here.
      this.#copy = null;
    }
    this.#drive();
  }

  /**
   * A tab closed the object or went away. The socket closes 10 s after the
   * last, or later while instant writes still wait (`#idleWithWrites`). A tab
   * whose session ended may still have the object open, and never wanted this
   * link: its going changes nothing here.
   */
  unwant(tab: string) {
    if (!this.#wanted.delete(tab)) return;
    if (this.#wanted.size > 0 || this.#idleTimer || this.#idleWithWrites) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#wanted.size > 0) return;
      if (!this.#writesWaiting) return this.#closeIdle();
      // Writes the closed tab made still wait: they go before the link does.
      this.#idleWithWrites = true;
      this.#waitForWrites();
    }, IDLE_CLOSE_MS);
  }

  /** Closes an idle link after the drop limits' two minutes, unless its copy saves its writes: closing would drop them there too. */
  #waitForWrites() {
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#savesWrites && this.#writesWaiting) this.#waitForWrites();
      else this.#closeIdle();
    }, this.#host.writeLimits?.ms ?? MAX_WAITING_MS);
  }

  /** Instant writes wait for the object, and aren't past the drop limits unless the copy saves them. */
  get #writesWaiting(): boolean {
    return this.pending.size > 0 && (this.#savesWrites || !this.#writes.lost);
  }

  /** Writes waiting keep the link working while no tab has the object open. */
  get #needed(): boolean {
    return this.#wanted.size > 0 || this.pending.size > 0;
  }

  /** No tab wants the object, and no write keeps it: it closes (waiting writes end `unavailable`) and the hub forgets it. */
  #closeIdle() {
    if (this.#closed || this.#wanted.size > 0) return;
    this.#idleWithWrites = false;
    this.close();
    this.onIdle?.();
  }

  /**
   * A tab was looked at again, or the network is back: a retry that waits
   * goes now, and an open socket is asked whether it still answers.
   */
  wake() {
    if (this.#closed || this.#stopped) return;
    this.#keepalive?.probe();
    if (!this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#backoff.reset();
    this.#drive();
  }

  /**
   * Another build's hub mustn't get the copy yet: a write waits for the
   * object or may still run in the copy, or the copy may hold one that only
   * this link knows to leave out.
   */
  get busy(): boolean {
    if (this.pending.size > 0 || this.#undoing > 0) return true;
    return this.#leaveOut.size > 0 && !this.#copy && this.#needed && !this.#stopped && !this.#closed;
  }

  /** A holder attached or went away: the copy opens again from its file under the new one. */
  holderChanged() {
    this.#copy = null;
    this.#opening = false;
    this.#broken = false;
    if (this.#stopped || this.#closed) return;
    this.#writes.limitsChanged();
    if (!this.#host.holder()) {
      this.#setPhase("waiting");
      this.#settleAnswered();
    }
    this.#drive();
  }

  /**
   * With no holder, reads go to the object, which has the writes it
   * answered: their tabs hear now, since another build may have the copies
   * for long. The copy still lists them; whoever opens it next sends them
   * again and gets the object's record of the first run.
   */
  #settleAnswered() {
    if (this.#host.holder()) return;
    this.#writes.settle(this.pending.all().flatMap((write) => (write.answeredAt === undefined ? [] : [{ id: write.id, ok: true as const }])));
  }

  /** Stops for good (until a tab opens it anew after `forbidden`, or the schema retry). `keepWrites`: the copy goes on saving those a tab hears of here. */
  stop(reason: StopReason, keepWrites = false) {
    this.#stopped = reason;
    this.#stalled = this.#behind = this.#broken = false;
    const heard = this.#writes.drop({ code: reason === "forbidden" ? "forbidden" : "unavailable" });
    if (!keepWrites) this.#forget(heard);
    this.#closeSocket(1000, reason);
    this.#clearTimers();
    this.#setPhase(reason);
    // Their live clients reconnect on their own sockets: the hub refuses a stopped link's channels.
    this.#live.closeAll(1000, reason);
    if (reason === "schema-mismatch" || reason === "too-large") {
      this.#restartTimer = setTimeout(() => {
        this.#restartTimer = null;
        if (this.#stopped !== reason) return;
        this.#stopped = null;
        // Opened again: it lists the writes the stop let go of here, which no tab heard the end of.
        this.#copy = null;
        this.#drive();
      }, SCHEMA_RETRY_MS);
    }
  }

  /** Closes the socket and forgets everything (idle, or the session ended). */
  close() {
    this.#closed = true;
    this.#idleWithWrites = false;
    this.#stalled = this.#behind = this.#broken = false;
    this.#forget(this.#writes.drop({ code: "unavailable" }));
    this.#closeSocket(1000, "closed");
    this.#live.closeAll(1000, "closed");
    this.#clearTimers();
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  // ---- Application channels -----------------------------------------------------

  /** A tab's live client asks for a channel on this socket; refused (`live-closed` before `live-opened`) once the link stopped or closed. */
  liveOpen(tab: string, channel: number) {
    if (this.#stopped || this.#closed) return this.#host.tell(tab, { t: "live-closed", channel, code: 1000, reason: this.#stopped ?? "closed" });
    this.#live.add(tab, channel, this.#socket !== null);
  }

  liveSend(tab: string, channel: number, data: string) {
    const message = this.#live.outgoing(tab, channel, data);
    if (message) this.#sendData(message);
  }

  liveClose(tab: string, channel: number) {
    for (const unsub of this.#live.remove(tab, channel)) this.#sendData(unsub);
  }

  /** The tab went away or closed the object: its channels close. */
  liveCloseTab(tab: string) {
    for (const unsub of this.#live.removeTab(tab, 1000, "closed")) this.#sendData(unsub);
  }

  #sendData(data: string) {
    try {
      this.#socket?.send(data);
    } catch {
      // The close handler reconnects.
    }
  }

  /** The copy's rows per table and the link's own state. */
  async inspect(): Promise<CopyInspection> {
    const link = {
      sockets: this.#sockets,
      socketOpen: this.#socket !== null,
      holderGeneration: this.#copy?.generation ?? null,
      pending: this.pending.ids(),
      lost: this.#writes.lost,
      counters: { ...this.#counters },
    };
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (!holder || !copy || copy.generation !== holder.generation) return { label: null, version: null, savedVersion: null, tables: {}, writes: [], link };
    const state = await holder.call<CopyState & { tables: Record<string, number>; writes: string[] }>("inspect", { id: copy.id });
    return { ...state, link };
  }

  /**
   * Runs a client query over the copy as `caller`. Not ready
   * without a holder, an open copy or a caller, or once the link stopped
   * (the copy was deleted, emptied, or this code is too old). It doesn't
   * wait in the link's queue: the holder runs it at once, over the rows as
   * they are, and says which version they show.
   */
  async query(method: string, args: Json, caller: Caller | null): Promise<CopyAnswer> {
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (!caller || !holder || !copy || copy.generation !== holder.generation || this.#stopped || this.#closed) return { local: false, reason: "not-ready" };
    // The holder isn't answering: the object answers rather than a read that may never come back.
    if (this.#handedOff) return { local: false, reason: "unavailable" };
    try {
      // Watched as the queue's turns are: an idle copy's holder may have frozen with no turn to tell.
      const answer = await this.#watched(() => holder.call<CopyAnswer>("query", { id: copy.id, method, args, caller } satisfies CopyQueryArgs<Caller>));
      this.#readBackoff.reset();
      return answer;
    } catch (error) {
      if (this.#host.holder() !== holder || isHolderGone(error) || (error instanceof Error && error.name === "CopyGoneError"))
        return { local: false, reason: "not-ready" };
      this.#problem(error);
      this.#readAgainLater();
      return { local: false, reason: "unavailable" };
    }
  }

  #readAgainLater() {
    if (this.#readTimer || this.#stopped || this.#closed) return;
    this.#readTimer = setTimeout(() => {
      this.#readTimer = null;
      // Names no table: only what isn't answered, or is behind, is read again.
      this.#host.notify({ t: "changed", object: this.key, tables: [], version: null });
    }, this.#readBackoff.next());
  }

  /**
   * An instant write from tab `tab`: run in the copy as
   * `caller`, then kept and sent to the object, or not run (the tab sends it
   * as a confirmed write). Not ready without a copy with rows, or while a
   * snapshot downloads; `lost` past the drop limits. A holder that doesn't
   * answer in time leaves the write to the object too, and undoes it if it
   * runs it after all. A tab that closed meanwhile can't send it: the link does.
   */
  async write(write: TabWrite, caller: Caller | null, tab: string | null): Promise<WriteAnswer> {
    const attempt: WriteAttempt<Caller> = { taken: false };
    const answer = await this.#runInCopy(write, caller, tab, attempt);
    if (answer.local || tab === null || this.#host.hasTab(tab)) return answer;
    if (answer.reason === "lost" || answer.reason === "too-large" || this.pending.has(write.id) || this.#stopped || this.#closed) return answer;
    attempt.taken = true;
    this.#leaveOut.delete(write.id);
    const as = caller ?? this.#caller;
    await this.resend(attempt.stamped ?? this.#writes.stamp(write, as, null), as, null);
    return answer;
  }

  /** Runs a tab's write in the copy and keeps it, or says why not: then someone else sends it. */
  async #runInCopy(write: TabWrite, caller: Caller | null, tab: string | null, attempt: WriteAttempt<Caller>): Promise<WriteAnswer> {
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (
      !caller ||
      !holder ||
      !copy ||
      copy.generation !== holder.generation ||
      this.#stopped ||
      this.#closed ||
      this.#downloading ||
      this.#handedOff ||
      this.#status.version === null
    ) {
      return { local: false, reason: "not-ready" };
    }
    const refusal = this.#writes.refusal(write.id);
    if (refusal) return { local: false, reason: refusal };
    const pending = this.#writes.stamp(write, caller, tab);
    attempt.stamped = pending;
    if (sizeOfWrite(pending) > this.#maxWriteBytes) return { local: false, reason: "too-large" };
    let result: CopyWriteResult | "stalled";
    try {
      const run = this.#watched(() => holder.call<CopyWriteResult>("write", { id: copy.id, write: copyWrite(pending) } satisfies WriteArgs<Caller>));
      result = await this.#unlessStalled(run);
      if (result === "stalled") {
        this.#undoing++;
        void run
          .then(
            (late) => {
              if (!late.local) return;
              if (!attempt.taken) return this.#undoLate(holder, copy.id, write.id);
              // Its tab closed and the link sends it, so it stays.
              if ("value" in late && late.tables.length && !this.#closed && !this.#stopped)
                this.#host.notify({ t: "changed", object: this.key, tables: late.tables, version: this.#status.version, notice: [] });
            },
            () => void (attempt.taken || this.#leaveOut.add(write.id)),
          )
          .finally(() => {
            this.#undoing--;
            this.#host.quiet?.();
          });
        return { local: false, reason: "unavailable" };
      }
    } catch (error) {
      const gone = this.#host.holder() !== holder || isHolderGone(error);
      // It may have run and been saved before the holder went: the tab sends it another way.
      if (gone) this.#leaveOut.add(write.id);
      if (gone || (error instanceof Error && error.name === "CopyGoneError")) return { local: false, reason: "not-ready" };
      this.#problem(error);
      return { local: false, reason: "unavailable" };
    }
    if (!result.local) return { local: false, reason: result.reason };
    if ("error" in result) return { local: true, error: result.error };
    // The link closed or the holder changed while it ran: the copy's next opening undoes it.
    if (this.#closed || this.#stopped || this.#host.holder() !== holder) {
      this.#leaveOut.add(write.id);
      return { local: false, reason: "unavailable" };
    }
    if (result.tables.length) this.#host.notify({ t: "changed", object: this.key, tables: result.tables, version: this.#status.version, notice: [] });
    this.#writes.keep(pending);
    return { local: true, value: result.value, now: pending.now };
  }

  /**
   * A write a tab made through a hub that restarted (WebKit, `hub.ts`), or
   * that its tab closed on before it was answered (no `tab` hears of it):
   * kept under its first ID and `now`, run in the copy if one is open (and
   * kept even if it doesn't run there), and sent.
   */
  async resend(write: TabWrite & { now: number }, caller: Caller | null, tab: string | null) {
    // One the copy saved and this link took up: the tab that made it hears how it ends.
    if (this.pending.has(write.id)) return this.pending.claim(write.id, tab);
    if (this.#stopped || this.#closed) return;
    const pending: PendingWrite<Caller> = { ...write, caller, tab };
    this.#writes.keep(pending);
    await this.#listInCopy(pending);
  }

  /** Has the open copy list a write this link already sends, and run it if it can. One without rows yet runs it over the snapshot. */
  async #listInCopy(write: PendingWrite<Caller>) {
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (!holder || !copy || copy.generation !== holder.generation) return;
    try {
      const result = await holder.call<CopyWriteResult>("write", { id: copy.id, write: copyWrite(write), keep: true } satisfies WriteArgs<Caller>);
      if (result.local && "value" in result && result.tables.length)
        this.#host.notify({ t: "changed", object: this.key, tables: result.tables, version: this.#status.version, notice: [] });
    } catch {
      // The next holder runs it when it opens the copy.
    }
  }

  get #maxWriteBytes(): number {
    return this.#host.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;
  }

  // ---- Driving ----------------------------------------------------------------

  #drive() {
    if (this.#closed || this.#stopped || !this.#needed || !this.#host.session()) return;
    const holder = this.#host.holder();
    if (!holder) {
      this.#setPhase("waiting");
      // Writes this link keeps go out all the same, since another build may have the copies for long; but never ahead of older ones it doesn't know of.
      if (this.#opened && this.pending.size && !this.#socket && !this.#connecting && !this.#retryTimer) void this.#connect();
      return;
    }
    // The copy opens and the socket connects side by side; `sync` goes once both are there.
    if ((!this.#copy || this.#copy.generation !== holder.generation) && !this.#opening) {
      this.#opening = true;
      this.#enqueue(() => this.#openCopy());
    }
    if (!this.#socket && !this.#connecting && !this.#retryTimer) void this.#connect();
  }

  async #openCopy() {
    // The token's claims come first (cached after the first ask): a "view as" token moves the session to memory copies before any file opens.
    const token = await this.#host.token({}).catch(() => undefined);
    // The writes the copy saved are taken up as the session's caller.
    const caller = token ? ((await this.#host.caller?.().catch(() => null)) ?? null) : null;
    this.#opening = false;
    if (this.#closed || this.#stopped) return;
    if (token === null) return this.#host.signedOut();
    if (caller) this.pending.madeBy((this.#caller = caller as Caller));
    const session = this.#host.session();
    const holder = this.#host.holder();
    if (!session || !holder || this.#closed || this.#stopped) return;
    if (this.#copy?.generation === holder.generation) return;
    this.#setPhase("connecting");
    try {
      // The holder undoes what the copy's undo log holds and runs the pending writes again before answering, so nothing reads the copy in between.
      const opened = await holder.call<OpenedCopy<Caller>>("open", {
        person: session.person,
        object: this.spec,
        mode: session.mode,
        writes: this.pending.forCopy(),
        adopt: true,
        maxBytes: this.#maxWriteBytes,
        oldest: Date.now() - (this.#host.savedWrites?.maxAgeMs ?? CATCH_UP_WINDOW_MS),
        caller: caller as Caller | null,
      } satisfies OpenArgs<Caller>);
      if (this.#host.holder() !== holder) return;
      this.#copy = { id: opened.id, generation: holder.generation };
      // It opens at its saved version: what waits here for the copy before it no longer fits.
      this.#asked++;
      this.#saves = opened.saved !== false;
      this.#opened = true;
      this.#writes.limitsChanged();
      this.#takeUp(opened);
      this.#step("copy-opened");
      // A tab reads a copy only once it knows the copy has rows, and while the socket can't open the phase doesn't
      // change again. So say the version here, once: after the catch-up request has left, since the tabs' first
      // reads would otherwise run in the holder ahead of it (about 20 ms on a returning visit).
      let said = opened.version === this.#status.version;
      this.#status = { ...this.#status, version: opened.version };
      const sayVersion = () => {
        if (said || this.#handedOff || this.#copy?.id !== opened.id) return;
        said = true;
        this.#host.notify({ t: "status", object: this.key, status: this.#status });
      };
      if (this.#socket && !this.#syncQueued) await this.#withCopy((now, id) => this.#sendSync(now, id));
      else {
        // The socket isn't there yet: catch up over the page's connection meanwhile. Its `sync` waits in the queue behind this.
        // A copy without a version has nothing to catch up from: its snapshot comes with the socket.
        if (!this.#socket && opened.version !== null) await this.#catchUpByRequest(holder, opened.id, sayVersion);
        this.#drive();
      }
      sayVersion();
    } catch (error) {
      if (this.#host.holder() !== holder || isHolderGone(error)) return;
      this.#problem(error);
      this.#retryLater();
    }
  }

  async #connect() {
    this.#connecting = true;
    try {
      const token = await this.#host.token({ force: this.#forceToken });
      this.#forceToken = false;
      if (this.#closed || this.#stopped) return;
      if (!token) return this.#host.signedOut();
      this.#stepped.clear();
      this.#step("token");
      if (this.#host.holder()) this.#setPhase("connecting");
      const socket = await (this.#host.openSocket ?? this.#wire.openSocket)(this.#host.socketUrl(this.spec), this.#wire.protocols(token), {
        message: (data) => this.#receive(socket, data),
        close: (code) => this.#lost(socket, code),
      });
      if (this.#closed || this.#stopped) {
        socket.close(1000, "closed");
        return;
      }
      this.#socket = socket;
      this.#socketSynced = false;
      this.#numbered = this.#admitted = false;
      this.#quiet = true;
      this.#sockets++;
      this.#step("socket-open");
      this.#steadyTimer = setTimeout(() => this.#backoff.reset(), STEADY_SOCKET_MS);
      this.#keepalive = this.#wire.keepalive(
        () => socket.send(this.#wire.ping),
        () => {
          // Died without closing: reads would trust a copy that no longer hears anything.
          this.#lost(socket, this.#wire.close.noKeepalive);
          try {
            socket.close(1000, "no answer");
          } catch {
            // Already closed.
          }
        },
      );
      this.#refresh.schedule(token);
      // `authOk` carries the object's clock, from which writes take their `now`.
      this.#send({ t: "auth", token });
      this.#live.socketOpened();
      this.#syncQueued = true;
      this.#enqueue(async () => {
        // One that waited past its socket's end leaves the next socket to its own turn: a write sent twice on one
        // could be refused, and run the second time.
        if (this.#socket !== socket) return;
        this.#syncQueued = false;
        await this.#withCopy((holder, id) => this.#sendSync(holder, id));
        // They wait for the answer, which says what the object is. With no copy to ask with, they go now.
        if (this.#socket === socket && !this.#socketSynced) this.#writes.flush();
      });
    } catch {
      // A refused upgrade looks like a network failure here: the next try
      // asks for a fresh token, since the kept one would be refused again.
      this.#forceToken = true;
      this.#retryLater();
    } finally {
      this.#connecting = false;
    }
  }

  #lost(socket: LinkSocket, code: number) {
    if (this.#socket !== socket) return;
    this.#socket = null;
    this.#socketSynced = false;
    this.#missedNotices = true;
    // Writes sent on it and not confirmed go again on the next; the drop limit's clock starts now.
    this.#writes.socketLost();
    this.#clearSocketTimers();
    // Their live clients reconnect as after their own socket dropped, and come back here.
    this.#live.closeAll(code, "lost");
    if (this.#closed || this.#stopped) return;
    if (!this.#needed) return;
    if (code === this.#wire.close.otherPerson) return this.#host.otherPerson();
    this.#setPhase("retrying");
    if (code === this.#wire.close.tokenExpired) {
      this.#forceToken = true;
      const again = Date.now() - this.#renewedAt <= RENEW_AGAIN_AFTER_MS;
      this.#renewedAt = Date.now();
      if (!again) return this.#drive();
    }
    this.#retryLater();
  }

  #retryLater() {
    if (this.#closed || this.#stopped || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#drive();
    }, this.#backoff.next());
  }

  // ---- Messages ---------------------------------------------------------------

  #receive(socket: LinkSocket, data: string) {
    if (this.#socket !== socket) return;
    this.#keepalive?.heard();
    if (data === this.#wire.pong) return;
    let message: LinkServerMessage;
    try {
      message = JSON.parse(data) as LinkServerMessage;
    } catch {
      return;
    }
    // Not a message of any kind. One that is, and is wrong inside, fails in the copy, which asks again.
    if (typeof message !== "object" || message === null) return;
    if (message.t === "error" && typeof message.error?.code !== "string") message = { ...message, error: { code: "internal" } };
    // The socket's token ran out before its refresh: no call or write is
    // refused, the socket is. As after the object's 4001 close: every channel
    // closes with it, the link reconnects with a fresh token, and pending
    // writes and the live clients' calls go again. A second expiry right
    // after a fresh token is passed on, so nothing can loop.
    if (message.t === "error" && message.error.code === "token_expired" && Date.now() - this.#renewedAt > RENEW_AGAIN_AFTER_MS) {
      this.#lost(socket, this.#wire.close.tokenExpired);
      socket.close(1000, "token expired");
      return;
    }
    if (this.#live.incoming(message)) return;
    switch (message.t) {
      case "snapshot":
      case "delta":
      case "visible":
        this.#step("answer");
        this.#live.fromSync(message);
        if (this.#handedOff && message.t === "delta") this.#noticeAlone(message);
        if (typeof message.n === "number") this.#numbered = true;
        if (message.t !== "snapshot" || !this.#isOlder(message.schema)) this.#admitWrites();
        if (message.t === "snapshot") this.#quiet = true;
        return this.#take(message, message.n ?? this.#socketAsked);
      case "checks":
        // After what is waiting for the copy: it is asked for once that leaves the copy whole.
        this.#checkOffered = message.n ?? this.#socketAsked;
        return this.#enqueue(async () => this.#askCheck());
      case "check":
        return this.#take(message, message.n ?? this.#socketAsked);
      case "reload":
        return this.#host.reload();
      case "error":
        // With an ID it refuses a write (or answers a subscription this link never makes); without, the sync itself.
        if (message.id) {
          if (!this.pending.has(message.id)) return;
          this.pending.refused(message.id);
          this.#take({ t: "refused", id: message.id, error: message.error });
          return;
        }
        // An object that fails at `sync` may still run writes. These say it hasn't looked: it is of an older release, or wants a token first.
        if (this.#socketSynced && !["unavailable", "unauthenticated", "token_expired"].includes(message.error.code)) this.#admitWrites();
        return this.#enqueue(() => this.#syncError(message.error.code));
      case "mutResult":
        // Settles once the copy reaches its version: a delta carries the write's rows.
        if (!this.pending.has(message.id)) return;
        this.pending.answered(message.id, message.version ?? null);
        return this.#take({ t: "answered", id: message.id, version: message.version ?? null });
      case "authOk":
        if (typeof message.now === "number") this.#writes.learnClock(message.now);
        return;
      default:
        return;
    }
  }

  /** Pending writes again under their first IDs, in order (the object runs a repeat once), before any newer one. */
  #admitWrites() {
    if (this.#admitted || !this.#socket) return;
    this.#admitted = true;
    this.#writes.flush();
  }

  /**
   * Whether the object, which sent `schema`, has fewer migrations than this
   * code: a deploy hasn't reached it. Its methods know nothing of this
   * page's writes, while a newer object's still take an older page's.
   */
  #isOlder(schema: string): boolean {
    const theirs = migrationsIn(labelSchemaVersion(schema));
    const ours = migrationsIn(this.spec.schemaVersion);
    return theirs !== null && ours !== null && theirs < ours;
  }

  /** Puts a message in the inbox; one queued turn takes everything there. */
  #take(item: InboxEntry["item"], asked?: number) {
    this.#inbox.push(asked === undefined ? { item } : { item, asked });
    this.#queuePump();
  }

  #queuePump() {
    if (this.#pumpQueued) return;
    this.#pumpQueued = true;
    this.#enqueue(() => this.#pump());
  }

  async #pump() {
    this.#pumpQueued = false;
    while (this.#inbox.length) {
      const first = this.#inbox[0]!;
      if (first.item.t === "snapshot") {
        const { path, schema } = first.item;
        this.#inbox.shift();
        if (this.#fits(first)) await this.#withCopy((holder, id) => this.#snapshot(holder, id, path, schema));
        continue;
      }
      const at = this.#inbox.findIndex((entry) => entry.item.t === "snapshot");
      const batch = this.#inbox.splice(0, at < 0 ? this.#inbox.length : at);
      const failed = await this.#drain(batch.filter((entry) => this.#fits(entry)).map((entry) => entry.item as CopyInboxItem));
      // What it gave back waits for the `sync` later: a copy that goes on failing isn't tried without a pause. With the copy or its holder gone, no `sync` waits and the answers settle without it.
      if (failed && this.#resyncTimer) return;
    }
  }

  /** Whether the copy can take an entry: rows sent before its last `sync` no longer fit it (**Asked again** above). Their notice still counts. */
  #fits({ item, asked }: InboxEntry): boolean {
    if (asked === undefined || asked === this.#asked) return true;
    if (item.t === "delta" && item.changed && !this.#handedOff) this.#noticeAlone(item);
    return false;
  }

  /** One batch of messages in one holder call: the rebase. True when the copy failed at it. */
  async #drain(batch: CopyInboxItem[]): Promise<boolean> {
    // Answers to writes no longer waiting change nothing.
    const items = batch.filter((item) => (item.t === "refused" || item.t === "answered" ? this.pending.has(item.id) : true));
    const answers = items.filter((item) => item.t === "refused" || item.t === "answered");
    if (items.length === 0) return false;
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (!holder || !copy || copy.generation !== holder.generation || this.#stopped || this.#closed) {
      // No copy: deltas are dropped (the next holder syncs again), and the tabs, which read from the object, hear of them.
      if (!this.#handedOff && !this.#stopped && !this.#closed) for (const item of items) if (item.t === "delta") this.#noticeAlone(item);
      // A refusal still settles, and the next opening leaves the write out.
      // An answer settles too when there is no holder; one that is opening the copy confirms it there.
      // One no tab waits for, or whose tab has closed, is held until a copy can record it.
      const refused = answers.filter((item) => item.t === "refused");
      const waited = (id: string) => this.pending.all().some((write) => write.id === id && write.tab !== null && this.#host.hasTab(write.tab));
      this.#heldRefusals.push(...refused.filter((item) => !waited(item.id)));
      const heard = refused.filter((item) => waited(item.id));
      for (const item of heard) this.#leaveOut.add(item.id);
      this.#writes.settle(heard.map((item) => ({ id: item.id, ok: false as const, error: item.error })));
      if (!holder) {
        this.#writes.settle(answers.flatMap((item) => (item.t === "answered" ? [{ id: item.id, ok: true as const }] : [])));
        this.#settleAnswered();
      }
      return false;
    }
    let result: DrainResult & { whole?: boolean };
    try {
      result = await holder.call<DrainResult & { whole?: boolean }>("drain", { id: copy.id, items } satisfies DrainArgs);
    } catch (error) {
      // The copy rolled back: deltas come again after `sync`, the object's answers don't, so they wait for the next turn.
      this.#inbox.unshift(...answers.map((item) => ({ item })));
      await this.#failed(holder, copy.id, error);
      return true;
    }
    if (result.status !== "reset") this.#failures = 0;
    else this.#counters.resets++;
    if (result.status === "out-of-step") this.#counters.outOfStep++;
    // The first deltas on a socket after a drop: anything may have changed, at this version too (`#missedNotices`).
    const reconnected = this.#missedNotices && this.#socketSynced && items.some((item) => item.t === "delta");
    if (reconnected) this.#missedNotices = false;
    this.#changed(
      result.tables,
      result.version,
      result.status === "reset" ? "catching-up" : result.deltas ? "current" : this.#status.phase,
      reconnected ? undefined : noticeOf(items),
      !reconnected && noticeHeldAtVersion(items),
    );
    if (result.status === "applied" && result.deltas) this.#mend();
    // The object answers `rows` only on a socket that has sent `sync`. Asked after a catch-up over HTTP, they
    // go with that `sync`: it names the saved version, which stays before the `visible` lists (device-copy.ts).
    if (this.#socketSynced) for (const rows of result.rows) this.#send(rows);
    // What the object said settles writes the holder's list lacked too (one that ran as the link reopened).
    const settled = new Map<string, WriteSettled>(result.settled.map((entry) => [entry.id, entry]));
    for (const item of items) {
      if (item.t === "refused" && !settled.has(item.id)) settled.set(item.id, { id: item.id, ok: false, error: item.error });
      if (item.t === "delta") for (const id of item.applied) if (!settled.has(id)) settled.set(id, { id, ok: true });
    }
    const waited = new Map(this.pending.all().map((write) => [write.id, write]));
    const heard = this.#writes.settle([...settled.values()]);
    if (!this.#saves) for (const id of heard) if (settled.get(id)?.ok === false) this.#leaveOut.add(id);
    this.#ended(result.ended, heard);
    this.#unrecorded(
      [...settled.values()].flatMap((outcome) => {
        const write = waited.get(outcome.id);
        if (outcome.ok || !write || heard.has(outcome.id) || result.ended?.some(({ id }) => id === outcome.id)) return [];
        return [{ id: write.id, method: write.method, madeAt: write.now, endedAt: Date.now(), outcome: "refused" as const, error: outcome.error }];
      }),
    );
    this.#whole = result.status === "applied" && result.whole === true;
    if (!this.#whole) this.#clearWholeTimer();
    // Not at the first message that applies: an object that lists a row and then refuses to send it would be asked twice a second.
    else this.#wholeTimer ??= setTimeout(() => this.#syncBackoff.reset(), STEADY_SOCKET_MS);
    if (result.checked && this.#checked(result.checked)) return false;
    this.#askCheck();
    if (result.status !== "applied" && this.#host.holder() === holder) await this.#withCopy((now, id) => this.#sendSync(now, id));
    return false;
  }

  /** Takes the object's offer to compare the copy, once per offer, when no row is on its way. */
  #askCheck() {
    if (this.#checkOffered === null || !this.#whole) return;
    // Offered before the last `sync`: the copy went back since.
    const fresh = this.#checkOffered === this.#asked;
    this.#checkOffered = null;
    if (fresh) this.#send({ t: "check" });
  }

  /** Tells the tabs how the copy compared. One that differs is fetched whole: its version can't be trusted for the other tables either. True then. */
  #checked({ version, mismatches }: CheckResult): boolean {
    this.#counters.checks++;
    this.#counters.mismatches += mismatches.length;
    this.#host.notify({ t: "checked", object: this.key, version, mismatches });
    if (mismatches.length === 0) this.#refetched = false;
    // Once in a row: a table that differs right after a snapshot differs by how it is read.
    if (mismatches.length === 0 || this.#refetched) return false;
    this.#refetched = true;
    this.#counters.resets++;
    this.#whole = false;
    this.#enqueue(() =>
      this.#withCopy(async (holder, id) => {
        await holder.call<CopyState>("reset", { id });
        this.#changed([], null, "catching-up", undefined);
        await this.#sendSync(holder, id);
      }),
    );
    return true;
  }

  async #snapshot(holder: Holder, id: number, path: string, schema: string) {
    if (labelSchemaVersion(schema) !== this.spec.schemaVersion) {
      // The object's copies are built by other code: empty this one rather than download what it can't hold.
      await holder.call<CopyState>("reset", { id });
      return this.#otherSchema(schema);
    }
    const url = this.#host.snapshotUrl(path);
    if (!url) throw new Error("The object named a snapshot outside this origin");
    const token = await this.#host.token({});
    if (this.#closed || this.#stopped) return;
    if (!token) return this.#host.signedOut();
    let outcome: SnapshotOutcome;
    this.#downloading = true;
    this.#step("snapshot");
    try {
      outcome = await holder.call<SnapshotOutcome>("snapshot", { id, url, token });
    } finally {
      this.#downloading = false;
    }
    // Another person may have signed in while it downloaded, and their tabs would be told of it.
    if (this.#closed || this.#stopped) return;
    switch (outcome.status) {
      case "applied":
        this.#counters.snapshots++;
        // A whole snapshot names nothing: anything may have changed.
        this.#changed(outcome.tables, outcome.version, "catching-up", undefined);
        return this.#sendSync(holder, id);
      case "schema-mismatch":
        return this.#otherSchema(outcome.schema);
      case "refused":
        if (outcome.code === "forbidden") return this.#forbidden();
        if (outcome.code === "token_expired" || outcome.code === "unauthenticated") {
          await this.#host.token({ force: true });
        }
        return this.#resyncLater();
    }
  }

  #otherSchema(schema: string) {
    this.#status = { ...this.#status, version: null };
    // An older object was sent none of the writes: a saved copy keeps them for when the deploy has reached it.
    this.stop("schema-mismatch", this.#saves && this.#isOlder(schema));
    this.#host.schemaMismatch(labelSchemaVersion(schema), this.spec.schemaVersion);
  }

  async #syncError(code: string) {
    if (this.#stopped || this.#closed) return;
    if (code === "forbidden") return this.#forbidden();
    if (code === "too_large") return this.stop("too-large");
    // `unavailable`: a device newer than the object, during a deploy; anything else: send `sync` again.
    this.#setPhase("retrying");
    this.#resyncLater();
  }

  async #forbidden() {
    this.#copy = null;
    this.#status = { ...this.#status, version: null };
    this.stop("forbidden");
    await this.#host.wipeCopy(this.spec);
  }

  async #sendSync(holder: Holder, id: number) {
    const socket = this.#socket;
    if (!socket) return;
    // From here on, what the object sent before no longer fits the copy.
    const n = ++this.#asked;
    this.#whole = false;
    // An object that numbers nothing may still have rows on their way: ask it on a new socket, where they can't come.
    if (!this.#quiet && !this.#numbered) {
      this.#lost(socket, 1000);
      return socket.close(1000, "sync again");
    }
    this.#step("sync-asked");
    const message = await holder.call<SyncMessage>("syncMessage", { id });
    if (this.#host.holder() !== holder) return;
    if (this.#socket !== socket || !this.#send({ ...message, n })) return;
    this.#socketAsked = n;
    this.#quiet = false;
    this.#socketSynced = true;
    this.#counters.syncs++;
    this.#step("sync-sent");
    // A copy the request caught up stays current: the socket brings what came after.
    if (this.#status.phase !== "current") this.#setPhase("catching-up");
  }

  /**
   * A returning copy's catch-up over HTTP while its socket opens
   * (a POST to the host's `catchUpUrl`, for the messages the socket's `sync`
   * would get): Cloudflare takes 0.55–1.2 s for a WebSocket upgrade about
   * half the time, and the browser opens one per IP at a time, while this
   * rides the page's connection. Only deltas
   * and `visible` lists are taken; anything else (a snapshot, an error, no
   * answer in `CATCH_UP_WAIT_MS`) leaves the catch-up to the socket. The
   * socket's `sync` then goes from the copy's saved version, which stays
   * before any `visible` list this brought, so the socket's catch-up asks
   * for those rows again (device-copy.ts).
   */
  async #catchUpByRequest(holder: Holder, id: number, asked?: () => void) {
    const fetcher = this.#host.fetch;
    const url = this.#host.catchUpUrl?.(this.spec) ?? null;
    if (!fetcher || !url) return;
    const token = await this.#host.token({}).catch(() => null);
    if (!token || this.#closed || this.#stopped) return;
    let answer: unknown;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CATCH_UP_WAIT_MS);
    try {
      this.#asked++;
      const message = await holder.call<SyncMessage>("syncMessage", { id });
      this.#step("catch-up-asked");
      asked?.();
      const response = await fetcher(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(message),
        signal: controller.signal,
      });
      if (!response.ok) return;
      answer = await response.json();
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
    if (this.#closed || this.#stopped || this.#host.holder() !== holder || this.#copy?.id !== id) return;
    if (!Array.isArray(answer) || answer.length === 0 || !answer.every((item: { t?: unknown } | null) => item?.t === "delta" || item?.t === "visible")) return;
    this.#step("catch-up-answer");
    await this.#drain(answer as CopyInboxItem[]);
  }

  /** Sends `sync` again after a delay, on the socket open then. */
  #resyncLater() {
    this.#clearWholeTimer();
    if (this.#resyncTimer || this.#stopped || this.#closed) return;
    this.#resyncTimer = setTimeout(() => {
      this.#resyncTimer = null;
      this.#enqueue(() => this.#withCopy((holder, id) => this.#sendSync(holder, id)));
      // The object's answers a failed copy gave back.
      if (this.#inbox.length) this.#queuePump();
    }, this.#syncBackoff.next());
  }

  /**
   * After an apply: tabs holding the object hear which tables changed and
   * what the object's commits wrote (`notice`, undefined for anything), then
   * the new status if it moved. A commit to tables the copy doesn't hold is
   * still heard, for reads that went to the object. The notice
   * carries the copy's version only when `heldAtVersion`: a read answered at
   * that version or later then holds what it names (`askOnNotices`).
   */
  #changed(tables: string[], version: number | null, phase: CopyPhase, notice: string[] | undefined, heldAtVersion = true) {
    const before = this.#status;
    const wasHandedOff = this.#handedOff;
    this.#status = { phase, version };
    this.#watchBehind();
    if (tables.length || notice === undefined || notice.length) {
      this.#host.notify({ t: "changed", object: this.key, tables, version: heldAtVersion ? version : null, ...(notice ? { notice } : {}) });
    }
    if (!this.#handedOff && (wasHandedOff || before.phase !== phase || before.version !== version))
      this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  /**
   * Tells the tabs of a commit the copy doesn't show yet, without a version,
   * so reads that went to the object ask again. While stalled, as they come:
   * the copy applies them once the holder answers. And for one the copy
   * can't take, or that came while no tab here holds it, whose rows the next
   * catch-up brings.
   */
  #noticeAlone(delta: Extract<LinkServerMessage, { t: "delta" }>) {
    if (Array.isArray(delta.changed)) {
      if (delta.changed.length) this.#host.notify({ t: "changed", object: this.key, tables: [], version: null, notice: delta.changed });
    } else if (delta.to !== delta.from) {
      this.#host.notify({ t: "changed", object: this.key, tables: [], version: null });
    }
  }

  #stall() {
    if (this.#stalled || this.#closed || this.#stopped) return;
    const wasHandedOff = this.#handedOff;
    this.#stalled = true;
    for (const stalled of [...this.#stallWaiters]) stalled();
    if (!wasHandedOff) this.#handOff();
  }

  #unstall() {
    if (!this.#stalled) return;
    this.#stalled = false;
    if (!this.#handedOff) this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  /** Runs a write on a holder that may be frozen: `stalled` once the copy is marked so, while the call goes on. */
  async #unlessStalled<T>(run: Promise<T>): Promise<T | "stalled"> {
    let stalled = () => {};
    const whenStalled = new Promise<"stalled">((resolve) => {
      stalled = () => resolve("stalled");
      this.#stallWaiters.add(stalled);
    });
    try {
      return await Promise.race([run, whenStalled]);
    } finally {
      this.#stallWaiters.delete(stalled);
    }
  }

  /** What a copy listed when it opened: saved writes to take up, and the ended ones no tab heard of. */
  #takeUp(opened: OpenedCopy<Caller>) {
    // Older holders answer without the lists.
    const writes = opened.writes ?? [];
    // Ended here with no copy open, or sent another way by the tab that got no answer.
    const over = writes.filter((write) => this.#leaveOut.has(write.id) && !this.pending.has(write.id)).map((write) => write.id);
    if (this.#saves) this.#leaveOut.clear();
    if (!this.#admitted) this.#writes.hold();
    this.#writes.adopt(over.length ? writes.filter((write) => !over.includes(write.id)) : writes);
    this.#forget(over);
    // Taken while the copy was opening, after it was given the list: it has to know them to record a refusal.
    const listed = new Set(writes.map((write) => write.id));
    if (opened.writes) for (const write of this.pending.all()) if (!listed.has(write.id)) void this.#listInCopy(write);
    // Seen by the person, or heard by a tab, while no copy was open.
    const cleared = [...this.#clearLater];
    void this.#clearEnded(cleared);
    this.#setLate([...(opened.ended ?? []).filter((outcome) => !cleared.includes(outcome.id)), ...this.#unsaved]);
    for (const item of this.#heldRefusals.splice(0)) this.#take(item);
    this.#host.quiet?.();
  }

  #setLate(late: readonly LateOutcome[]) {
    if (late.length === 0 && this.#late.length === 0) return;
    this.#late = [...late];
    this.#host.notify({ t: "late", object: this.key, outcomes: this.#late });
  }

  /**
   * Takes writes off the copy's list, if one is open: their tabs heard they
   * ended. Without one, the next opening leaves them out. One the copy fails
   * at is tried again: nothing else would take its rows out.
   */
  #forget(ids: readonly string[], backoff = new Backoff({ random: this.#host.random })) {
    const holder = this.#host.holder();
    const copy = this.#copy;
    const later = () => {
      for (const id of ids) this.#leaveOut.add(id);
    };
    if (ids.length === 0) return;
    if (!this.#saves) later();
    if (!holder || !copy || copy.generation !== holder.generation) return later();
    void holder.call<string[]>("forget", { id: copy.id, ids: [...ids] } satisfies ForgetArgs).then(
      (tables) => {
        if (this.#saves) for (const id of ids) this.#leaveOut.delete(id);
        if (tables.length && !this.#closed && !this.#stopped) this.#host.notify({ t: "changed", object: this.key, tables, version: this.#status.version, notice: [] });
      },
      (error: unknown) => {
        later();
        if (isHolderGone(error)) return;
        setTimeout(() => {
          if (this.#copy === copy && !this.#closed && !this.#stopped) this.#forget(ids, backoff);
        }, backoff.next());
      },
    );
  }

  /** The copy forgets ended writes a tab has heard of, now or once it is open. */
  async #clearEnded(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const holder = this.#host.holder();
    const copy = this.#copy;
    const saves = this.#saves;
    // Listed until the saved copy has forgotten them: another may open meanwhile.
    for (const id of ids) this.#clearLater.add(id);
    if (!holder || !copy || copy.generation !== holder.generation) return;
    try {
      await holder.call("clearEnded", { id: copy.id, ids: [...ids] } satisfies ForgetArgs);
    } catch {
      return;
    }
    if (saves) for (const id of ids) this.#clearLater.delete(id);
  }

  /** After a drain: tabs that made refused writes have heard; what no tab heard is shown later. */
  #ended(ended: readonly LateOutcome[] | undefined, heard: ReadonlySet<string>) {
    if (!ended?.length) return;
    void this.#clearEnded(ended.filter((outcome) => heard.has(outcome.id)).map((outcome) => outcome.id));
    const unheard = ended.filter((outcome) => !heard.has(outcome.id));
    if (unheard.length) this.#setLate([...this.#late, ...unheard]);
  }

  /** Refusals no tab heard, of writes the copy couldn't list (its disk failed): told for as long as this hub lives. */
  #unrecorded(refused: readonly LateOutcome[]) {
    if (!refused.length) return;
    this.#unsaved = [...this.#unsaved, ...refused];
    this.#setLate([...this.#late, ...refused]);
  }

  /** A write its tab sent to the object instead ran in the copy after all: it is undone there. */
  async #undoLate(holder: Holder, id: number, write: string) {
    // Until it is undone, and for good if the copy closes first.
    this.#leaveOut.add(write);
    const backoff = new Backoff({ random: this.#host.random });
    for (let failed = true; failed; ) {
      failed = false;
      await this.#enqueue(() =>
        this.#withCopy(async (now, copy) => {
          if (now !== holder || copy !== id) return;
          const items: CopyInboxItem[] = [{ t: "refused", id: write, error: { code: "unavailable" } }];
          failed = true;
          const result = await holder.call<DrainResult>("drain", { id, items } satisfies DrainArgs);
          failed = false;
          this.#leaveOut.delete(write);
          // Its tab was told to send it another way.
          this.#clearEnded((result.ended ?? []).map((outcome) => outcome.id));
          this.#changed(result.tables, result.version, result.status === "reset" ? "catching-up" : this.#status.phase, [], false);
          if (result.status === "reset") await this.#sendSync(holder, id);
        }),
      );
      // The object never hears of it, so nothing else would take its rows out of the copy.
      if (failed) await new Promise((resolve) => setTimeout(resolve, backoff.next()));
    }
  }

  /** A message failed to apply: the copy is missing what it carried until one applies again. */
  #break() {
    const wasHandedOff = this.#handedOff;
    this.#broken = true;
    if (!wasHandedOff) this.#handOff();
  }

  #mend() {
    if (!this.#broken) return;
    this.#broken = false;
    if (!this.#handedOff) this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  /** Tabs hear the copy is `stalled`, and that anything may have changed: what waits for the holder, or what the object wrote unheard. */
  #handOff() {
    this.#host.notify({ t: "status", object: this.key, status: this.status });
    this.#host.notify({ t: "changed", object: this.key, tables: [], version: null });
  }

  /**
   * After the phase moved: in a phase that hears nothing from the object
   * (`BEHIND_PHASES`), the copy hands its reads to the object once
   * `BEHIND_READS_MS` pass online; any other phase takes them back. The
   * caller tells the tabs the new status.
   */
  #watchBehind() {
    if (!BEHIND_PHASES.has(this.#status.phase)) {
      if (this.#behindTimer) clearTimeout(this.#behindTimer);
      this.#behindTimer = null;
      this.#behind = false;
      return;
    }
    if (this.#behind || this.#behindTimer || this.#closed || this.#stopped) return;
    this.#behindTimer = setTimeout(() => {
      this.#behindTimer = null;
      if (this.#behind || this.#closed || this.#stopped || !BEHIND_PHASES.has(this.#status.phase)) return;
      // Offline the copy is all there is: look again later.
      if (!(this.#host.online ?? deviceOnline)()) return this.#watchBehind();
      const wasHandedOff = this.#handedOff;
      this.#behind = true;
      if (!wasHandedOff) this.#handOff();
    }, this.#host.behindMs ?? BEHIND_READS_MS);
  }

  // ---- Plumbing ---------------------------------------------------------------

  /** Runs `run` with the current holder and copy, or drops the work when there is none (the next holder syncs again). */
  async #withCopy(run: (holder: Holder, id: number) => Promise<void>) {
    const holder = this.#host.holder();
    const copy = this.#copy;
    if (!holder || !copy || copy.generation !== holder.generation || this.#stopped || this.#closed) return;
    try {
      await run(holder, copy.id);
    } catch (error) {
      await this.#failed(holder, copy.id, error);
    }
  }

  /** A holder call failed: open the copy again if it closed, else count it, empty the copy after three, and sync again later. */
  async #failed(holder: Holder, id: number, error: unknown) {
    if (this.#closed || this.#host.holder() !== holder || isHolderGone(error)) return;
    if (error instanceof Error && error.name === "CopyGoneError") {
      // Closed under the link (a wipe elsewhere): open it again.
      this.#copy = null;
      return this.#drive();
    }
    this.#problem(error);
    this.#counters.failures++;
    // What the failed messages carried is gone, so what comes after them doesn't fit until the `sync` below.
    this.#asked++;
    if (!this.#stopped && !this.#closed) this.#break();
    if (++this.#failures >= FAILURES_BEFORE_RESET) {
      this.#failures = 0;
      this.#counters.resets++;
      await holder.call("reset", { id }).catch(() => undefined);
    }
    this.#resyncLater();
  }

  /** Tells the tabs each step once per socket, for traces (`step` messages). */
  #step(step: CopyStep) {
    if (this.#stepped.has(step)) return;
    this.#stepped.add(step);
    this.#host.notify({ t: "step", object: this.key, step, at: performance.timeOrigin + performance.now() });
  }

  #enqueue(run: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(() => this.#watched(run)).catch((error: unknown) => this.#problem(error));
    return this.#queue;
  }

  /** Runs a holder call or a turn of the queue, marking the copy stalled while it takes longer than `HOLDER_STALL_MS`. */
  async #watched<T>(run: () => Promise<T>): Promise<T> {
    let overdue = false;
    const timer = setTimeout(() => {
      overdue = true;
      this.#overdue++;
      this.#stall();
    }, this.#host.stallMs ?? HOLDER_STALL_MS);
    try {
      return await run();
    } finally {
      clearTimeout(timer);
      if (overdue && --this.#overdue === 0) this.#unstall();
    }
  }

  #send(message: LinkClientMessage): boolean {
    if (!this.#socket) return false;
    try {
      this.#socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  #problem(error: unknown) {
    // Error names and messages from the engine name tables and columns, never rows or people.
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    this.#host.notify({ t: "problem", object: this.key, message });
  }

  #setPhase(phase: CopyPhase) {
    if (this.#status.phase === phase) return;
    this.#status = { ...this.#status, phase };
    this.#watchBehind();
    if (!this.#handedOff) this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  #closeSocket(code: number, reason: string) {
    const socket = this.#socket;
    this.#socket = null;
    this.#clearSocketTimers();
    try {
      socket?.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  #clearSocketTimers() {
    if (this.#steadyTimer) clearTimeout(this.#steadyTimer);
    this.#steadyTimer = null;
    this.#keepalive?.stop();
    this.#keepalive = null;
    this.#refresh.clear();
  }

  #clearWholeTimer() {
    if (this.#wholeTimer) clearTimeout(this.#wholeTimer);
    this.#wholeTimer = null;
  }

  #clearTimers() {
    this.#clearSocketTimers();
    this.#clearWholeTimer();
    for (const timer of [this.#retryTimer, this.#resyncTimer, this.#idleTimer, this.#behindTimer, this.#readTimer]) if (timer) clearTimeout(timer);
    this.#retryTimer = this.#resyncTimer = this.#idleTimer = this.#behindTimer = this.#readTimer = null;
  }
}

/** `navigator.onLine` in the shared worker or tab running the hub; online where there is none. */
function deviceOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function isHolderGone(error: unknown): boolean {
  return error instanceof Error && error.name === HOLDER_GONE;
}

/**
 * Whether a read answered at the copy's version holds everything a batch's
 * notice names. Not when a delta names a change without moving the version
 * (`from` = `to`): a commit that wrote only tables without a visibility rule
 * (a background job's progress, say) leaves the object's
 * version as it was, as presence and relay notices do, so an answer read
 * before it carries the same version.
 */
function noticeHeldAtVersion(items: readonly CopyInboxItem[]): boolean {
  return !items.some((item) => item.t === "delta" && Array.isArray(item.changed) && item.changed.length > 0 && item.to === item.from);
}

/**
 * What the object's commits in a batch wrote, from its deltas' `changed`
 *. A commit's pass names it on its last delta, and a change
 * outside a commit (who is present, a relay source) comes as an empty delta
 * at the copy's version naming it alone. A delta that moves the version
 * without `changed` is a catch-up (after `sync`, a `rows` answer, the HTTP
 * catch-up) or an object of an older build: undefined, for anything. Further
 * rows of a version and a `visible` list add nothing.
 */
function noticeOf(items: readonly CopyInboxItem[]): string[] | undefined {
  const names = new Set<string>();
  for (const item of items) {
    if (item.t !== "delta") continue;
    if (Array.isArray(item.changed)) {
      for (const name of item.changed) names.add(name);
    } else if (item.to !== item.from) {
      return undefined;
    }
  }
  return [...names];
}
