import { CATCH_UP_WINDOW_MS, MAX_SCOPE_SIZE, MAX_SCOPES, migrationsIn, scopeKey, scopeOf, SYNC_PROTOCOL, type Json, type NotLocalReason, type SyncErrorCode, type WireError, type WriteOutcome } from "../core/index.js";
import { Backoff } from "./backoff.js";
import { objectKeyOf } from "./endpoints.js";
import { labelSchemaVersion, type CheckResult, type SyncMessage } from "./replica.js";
import type { ChangedRows } from "./row-changes.js";
import type { ReplicaState, DrainArgs, ForgetArgs, HolderDrainResult, HolderWriteResult, OpenArgs, OpenedReplica, OtherCode, RememberArgs, ReplicaArgs, RowsArgs, SnapshotOutcome, UseScopesArgs, WriteArgs } from "./holder.js";
import type { ReplicaInboxItem, DrainResult, ReplicaWrite, WriteSettled } from "./instant-writes.js";
import { DEFAULT_MAX_WRITE_BYTES, DEFAULT_SAVED_WAITING_WRITES, type EndedWrite, LinkWrites, MAX_WAITING_MS, MAX_WAITING_WRITES } from "./link-writes.js";
import type { LinkClientMessage, LinkKeepalive, LinkServerMessage, LinkSocket, LinkWire, OpenSocket, SocketChannels } from "./link-wire.js";
import type {
  CaughtUp,
  ReplicaAnswer,
  ReplicaInspection,
  ReplicaMode,
  ReplicaPhase,
  ReplicaQueryArgs,
  ReplicaStep,
  ReplicaStatus,
  DeviceObjectSpec,
  HubMessage,
  LinkCounters,
  MadeWrite,
  RowsAnswer,
  RowsAsked,
  TabWrite,
  WaitingWrite,
  WriteAnswer,
} from "./messages.js";
import { replicaWrite, type PendingWrite, type PendingWrites } from "./pending-writes.js";
import { HOLDER_GONE, type RpcClient } from "./rpc.js";
import { sizeOfWrite, type LateOutcome } from "./saved-writes.js";
import { TokenRefresh } from "./session-tokens.js";

/**
 * One object's socket and replica in the hub:
 * the message flow of `replica-store.ts`'s header, driven over one socket per
 * object for every tab, with the replica in the holder.
 *
 * ```text
 * holder opens the replica ┐
 *                       ├─ sync ─┬─ snapshot → holder fetches and applies → sync
 *          socket opens ┘        ├─ delta / visible → holder applies → rows, or sync when out of step
 *                                ├─ reload → every replica stops; the app asks to reload
 *                                ├─ checks → check, once the replica is whole → compared; fetched again when it differs
 *                                └─ error without ID: forbidden → replica deleted · too_large → stopped · other → sync later
 * ```
 *
 * - **Start.** The replica opens and the socket connects side by side (a
 *   returning visit's catch-up waits for the slower of the two, not both);
 *   `sync` goes once, when both are there.
 *
 * - **Order.** Socket messages wait in an inbox, and holder calls run one at
 *   a time in a queue, so the replica sees messages in socket order (the
 *   object's order guarantee). Each turn takes everything waiting into one
 *   holder call (`drain`, one transaction with the instant writes' rebase,
 *   the instant writes' rebase), up to a snapshot, which goes on its own. A delta that
 *   arrives with no holder is dropped: the next holder's replica resumes from
 *   its saved version with a new `sync`. The object's answers to writes are
 *   never dropped.
 * - **Asked again.** Sending `sync` takes the replica back to its saved version,
 *   as opening it in another tab does, so rows sent before the object read
 *   that `sync` no longer fit it: taken
 *   as they come, a `visible` list among them would carry the version past
 *   changes the replica never got. Each `sync` has a number, the object puts it
 *   on what it sends, and what carries an older one is dropped here, all but
 *   its notice. An object of an older build numbers nothing: a second
 *   `sync` goes to it on a new socket, unless the first ended in a
 *   `snapshot`, after which it sends nothing more.
 * - **An older object.** One that doesn't speak this build's protocol yet
 *   answers its first `sync` with `unavailable`: it is asked again in the
 *   protocol before, for as long as the socket is open. All it can say in
 *   that one is still understood here.
 * - **Another schema version.** A link is of one (`spec.schemaVersion`). When
 *   the hub's tabs come to need another (`hub.ts`), it closes this link and a
 *   new one takes its place over the same file: the writes this one had stay
 *   saved there, and the holder of the other build brings them over. A write no
 *   replica is known to have, and a refusal none has recorded, are handed to the
 *   next link (`#handed`, `#heldRefusals`), and its tab hears that it is `kept` once
 *   a replica has it. One made for a newer version waits
 *   there until the object has said that it is of this one.
 * - **Socket**: the
 *   token in the subprotocol list only, a keepalive every 30 s and as a tab
 *   wakes, a fresh
 *   token sent a minute before expiry, a new token after the wire's expired-token close code
 *   or a socket that failed to open, another person after the wire's own close code for that, backoff
 *   after any other drop, and closed
 *   10 s after the last tab lets go, or, with instant writes still waiting,
 *   once they settle, pass the drop limits, or two minutes more have passed
 *   : the writes outlive the tab that made them.
 * - **Hand-over.** A new holder reopens the replica from its file, runs the
 *   pending writes again there, and the link sends `sync` on the socket it
 *   already has. The pending writes live in the link (`link-writes.ts`), not
 *   in the holder, so they survive it.
 * - **Instant writes**. A tab's write runs in the replica (the
 *   holder's `write`) and then waits in `link-writes.ts`, which sends it as
 *   `mut` (again on each new socket, before newer ones), tells its tab once
 *   the object settled it (the answers go through `drain`), and keeps the
 *   drop limits. While the socket is down, writes run in the replica and wait.
 * - **Parts of the rows** (scopes): each tab says which it uses
 *   (`useScopes`). What the replica lacks of them is asked for with `follow`
 *   once the object has answered the socket's `sync`, and again after every
 *   `sync`, which names the ones held. A part no tab uses stays for the
 *   host's `scopeMs`, then `unfollow` drops it with its rows; sooner when
 *   there is no room for another.
 * - **Whether a write ran** (`outcome`) is asked on the socket: for a tab, and
 *   for a write given up here that an earlier visit may have sent, so the
 *   person hears of it only when it didn't run or no one can say.
 */

export const IDLE_CLOSE_MS = 10_000;
/** A socket open this long worked: the next drop starts the reconnect delays over. After a shorter one they go on growing, or an object that accepts and closes would be dialled twice a second. */
export const STEADY_SOCKET_MS = 5_000;
/** An expired token reconnects the socket at once at most this often; sooner, a `token_expired` answer is passed on and a close waits its turn. */
const RENEW_AGAIN_AFTER_MS = 10_000;
/** A replica whose schema the object doesn't share, or that a message can't reach, tries again this much later (a deploy may have caught up, a row may have shrunk). */
export const SCHEMA_RETRY_MS = 10 * 60_000;
/** Failed applies in a row after which the replica is emptied for a snapshot. */
const FAILURES_BEFORE_RESET = 3;

/**
 * A turn of the link's queue unanswered this long marks the replica stalled: a
 * holder tab the browser froze in the background answers nothing, so the
 * replica stops moving while it still reads as current. Reads then go to the
 * object until the holder answers again.
 */
export const HOLDER_STALL_MS = 5_000;

/**
 * A replica whose socket is down or whose catch-up was refused this long, while
 * the device is online, reads as `stalled` too: it can't hear the object's
 * commits, and a socket that keeps failing to open (or hangs while opening)
 * would otherwise leave every screen on the replica's old rows until a reload.
 * Offline, the replica keeps answering: that is what it is for. So it does
 * while the server can't be reached either, where the host can tell
 * (`HubApp.reachable`): `navigator.onLine` says only that there is a network.
 * And while the server says that it can't do anything now
 * (`LinkWire.close.tryLater`): asked in the replica's place, it has no answer.
 */
export const BEHIND_READS_MS = 5_000;
/** How often a replica that reads as `stalled` for that looks whether the server is still there. */
const BEHIND_LOOK_MS = 30_000;

/** The phases in which the replica hears nothing from the object. */
const BEHIND_PHASES: ReadonlySet<ReplicaPhase> = new Set(["connecting", "retrying"]);

/** How long a refused link waits for the object's word on the writes it sent, and on whether the others ran on an earlier visit. */
const LAST_WORD_MS = 2_000;
/** How a write ends that was never sent, as the person's access does. */
const NO_ACCESS: WireError = { code: "forbidden" };
/** How long the object may take to say whether a mutation ran. */
export const OUTCOME_WAIT_MS = 10_000;
/** How often it is asked in vain about a write of an earlier visit before the person hears that it may have run. */
const MAX_VAIN_ASKS = 3;

/** How long a returning replica's catch-up over HTTP may take before the socket's is waited for alone. */
export const CATCH_UP_WAIT_MS = 3_000;

/** How long a replica keeps a part of the rows after it was last used, unless the host says otherwise. */
export const DEFAULT_SCOPE_MS = 7 * 24 * 60 * 60_000;
/** When a link that holds parts first looks for ones to drop, out of the way of the page's opening, and the least and most it waits after that. */
const FIRST_TIDY_MS = 5_000;
const TIDY_AGAIN_MS = 60_000;
const TIDY_MS = 60 * 60_000;

/** Whether one schema version has more migrations than another. Two with as many differ in their rules, and neither says which came later. */
export function isNewer(version: string, than: string): boolean {
  const [one, other] = [migrationsIn(version), migrationsIn(than)];
  return one !== null && other !== null && one > other;
}

export type StopReason = Extract<ReplicaPhase, "forbidden" | "schema-mismatch" | "too-large" | "reload" | "signed-out">;

/** A holder as a link calls it. */
export type HolderHandle = {
  generation: number;
  /** Whether its replicas are saved to the device; false for a holder that fell back to memory. */
  saved?: boolean;
  call<T>(op: string, args: unknown): Promise<T>;
};

/** What the hub gives each link. */
export type LinkHost = {
  /** The application's socket protocol. */
  wire: LinkWire;
  /** The application's own channels on this link's socket; `noChannels` for none. */
  channels(): SocketChannels;
  /** The session's person and replica mode, or null when no session runs. */
  session(): { person: string; mode: ReplicaMode } | null;
  holder(): HolderHandle | null;
  token(options: { force?: boolean; newerThan?: string }): Promise<string | null>;
  socketUrl(spec: DeviceObjectSpec): string;
  /** The absolute snapshot URL for a path the object named, or null when it isn't a same-origin `/live/` path. */
  snapshotUrl(path: string): string | null;
  /** The absolute URL of the object's catch-up over HTTP, or null for none; without it, only the socket catches up. */
  catchUpUrl?(spec: DeviceObjectSpec): string | null;
  openSocket?: OpenSocket;
  /** For a returning replica's catch-up over HTTP before its socket opens; without it, only the socket catches up. */
  fetch?: typeof fetch;
  /** Sends to every tab that has this object open. */
  notify(message: HubMessage): void;
  /** Deletes the person's replica of this object. False when it may still be there, as with no holder to do it. */
  wipeReplica(spec: DeviceObjectSpec): Promise<boolean | void>;
  signedOut(): void;
  otherPerson(): void;
  reload(): void;
  /** The object's replicas are of another schema; `objectSchema` is the one it sent. */
  schemaMismatch(objectSchema: string, deviceSchema: string): void;
  /** On a new socket, the object's replicas are of this code's schema. */
  schemaMatch?(): void;
  /**
   * The holder's device code is of `version`: this link's, whose replica it opened, or another. After another,
   * `holder()` gives none and `lacksCode()` says so, until another holder attaches.
   */
  holderCode?(version: string): void;
  lacksCode?(): boolean;
  /** The writes that wait in the object's replica, by ID and in order, from a holder whose code can't open it. Rejects when they can't be read now. */
  writesSaved?(): Promise<string[]>;
  /** Sends to one tab (a write's `settled`); false when it is no longer there. */
  tell(tab: string, message: HubMessage): boolean;
  /** Whether a tab is still there. */
  hasTab(tab: string): boolean;
  /** The caller the session's token names: writes a replica saved run as it. */
  caller?(): Promise<unknown>;
  /** The caller a token last named, and when, or null. */
  lastCaller?(): { caller: unknown; at: number } | null;
  /** The replica remembers a caller from an earlier visit. */
  remembered?(last: { caller: unknown; at: number }): void;
  /** The host's limits for a replica that saves its writes: how old one may be and still be sent (`CATCH_UP_WINDOW_MS`), and how many may wait (`DEFAULT_SAVED_WAITING_WRITES`). */
  savedWrites?: { maxAgeMs?: number; maxWaiting?: number };
  maxWriteBytes?: number;
  /** How long a part of the rows stays after its last use (`DEFAULT_SCOPE_MS`). */
  scopeMs?: number;
  /** Tests: the drop limits instead of 200 writes and two minutes. */
  writeLimits?: { writes: number; ms: number };
  /** Tests: `HOLDER_STALL_MS` instead. */
  stallMs?: number;
  /** Tests: `BEHIND_READS_MS` instead. */
  behindMs?: number;
  /** A closed tab's write reached this link once it had closed, and no other took its place: one has to. */
  handOver?(write: MadeWrite | TabWrite, caller: unknown, schemaVersion: string, tab: string | null, again: boolean): void;
  /** `busy` may have ended for a reason other than a write settling. */
  quiet?(): void;
  /** Whether the device is online; `navigator.onLine` when left out. */
  online?: () => boolean;
  /** Whether the server answers at all (`HubApp.reachable`). */
  reachable?(spec: DeviceObjectSpec): Promise<boolean>;
  random?: () => number;
};

type ReplicaRef = { id: number; generation: number };
type SnapshotMessage = Extract<LinkServerMessage, { t: "snapshot" }>;
type Refusal = Extract<ReplicaInboxItem, { t: "refused" }>;
/** `asked`: the number of the `sync` a sync message answers; absent on the object's answers to writes. */
type InboxEntry = { item: ReplicaInboxItem | SnapshotMessage; asked?: number };
type Holder = HolderHandle;

/** One try to run a tab's write in the replica: `stamped` once it has its time, `taken` once the link sends it for a tab that closed. */
type WriteAttempt<Caller> = { stamped?: PendingWrite<Caller>; taken: boolean };

export class ObjectLink<Caller> {
  readonly key: string;
  readonly spec: DeviceObjectSpec;
  readonly #host: LinkHost;
  /** Instant writes waiting for the object (`link-writes.ts`). */
  readonly #writes: LinkWrites<Caller>;
  readonly #counters: LinkCounters = { syncs: 0, outOfStep: 0, snapshots: 0, resets: 0, failures: 0, checks: 0, mismatches: 0 };
  /** When the catch-up that is under way began, and the snapshots there had been. */
  #behindSince: { at: number; snapshots: number } | null = null;
  #caughtUp: CaughtUp | null = null;
  /** The number of the `sync` after which the object offered to compare the replica, or null. */
  #checkOffered: number | null = null;
  /** Every row the replica asked for had come after the last messages. */
  #whole = false;
  /** The replica differed from the object's rows, was fetched again and hasn't been found the same since. */
  #refetched = false;
  readonly #backoff: Backoff;
  /** Starts the reconnect delays over once a socket has stayed open. */
  #steadyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delays between `sync`s the object answered with trouble, or that failed to apply. */
  readonly #syncBackoff: Backoff;
  /** Starts them over once the replica has stayed whole. */
  #wholeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The tabs that have the object open, by ID. */
  readonly #wanted = new Set<string>();
  #status: ReplicaStatus = { phase: "waiting", version: null };
  #stopped: StopReason | null = null;
  #closed = false;
  #replica: ReplicaRef | null = null;
  #opening = false;
  /** A new socket's first `sync` waits in the queue behind the replica's opening: the opening leaves it to that. */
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
  readonly #stepped = new Set<ReplicaStep>();
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #resyncTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #refresh: TokenRefresh;
  #keepalive: LinkKeepalive | null = null;
  /** A queued holder call has gone unanswered past `HOLDER_STALL_MS` (`status` then reads `stalled`). */
  #stalled = false;
  /** The holder calls unanswered that long now: the replica reads as stalled until the last of them ends. */
  #overdue = 0;
  /** The replica has heard nothing from the object for `BEHIND_READS_MS` while online (`status` then reads `stalled`). */
  #behind = false;
  #behindTimer: ReturnType<typeof setTimeout> | null = null;
  /** At the last look the device was offline or the server gone. */
  #away = false;
  /** The server closed a socket to be tried later, and has answered nothing since but tokens: it is there, and can't be asked. */
  #tryLater = false;
  /** The last message failed to apply (a full disk, a broken file) and none has applied since: the replica is missing rows (`status` then reads `stalled`). */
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
  /** Rises each time the replica goes back to its saved version, and is the number of the `sync` sent for that: rows sent for an earlier one no longer fit it. */
  #asked = 0;
  /** The number of the last `sync` sent on the current socket. */
  #socketAsked = 0;
  /** The protocol the current socket's object is asked in. */
  #speaks = SYNC_PROTOCOL;
  /** The current socket's object has answered a `sync` with rows or a snapshot. */
  #answered = false;
  /** Writes may go out on the current socket (`#admitWrites`). */
  #admitted = false;
  /** Another schema that the current socket's object named, until a replica has taken that in: one whose holder turns out to have other code never does. */
  #otherNamed: string | null = null;
  /** The object puts the `sync`'s number on what it sends. Per socket: its build may change between two. */
  #numbered = false;
  /** The object sends no rows until the next `sync`: the socket has sent none, or its last one ended in a `snapshot`. An error doesn't say so: it may answer something else. */
  #quiet = true;
  /**
   * A socket dropped, and the next one's `sync` isn't answered yet: commits
   * meanwhile sent their notices to no one. One that wrote only tables
   * without a visibility rule left the version as it
   * was, so the catch-up's delta shows nothing of it.
   */
  #missedNotices = false;
  /** Tables whose rows a holder may have got without a word of it before it went, in a replica that shows none yet. */
  #untold: readonly string[] = [];
  /** The replica asked for rows, and answers no query until they are here or the next `sync` makes it forget them. */
  #waitsForRows = false;
  /**
   * The last tab let go and `IDLE_CLOSE_MS` passed with instant writes still
   * waiting: the link stays, sending them, until they settle. In a replica that
   * doesn't save them, only until they pass the drop limits, or
   * `MAX_WAITING_MS` more pass.
   */
  #idleWithWrites = false;
  /** The last replica opened saves its writes. */
  #saves = false;
  /** A replica has opened under this link, so its list has every write the replica saved before: a hub that restarted lacks the older ones until then. */
  #opened = false;
  /** None opened, but the holder, whose code is another's, said which writes wait in the file, and this link has them all. */
  #hasSaved = false;
  #askingSaved = false;
  /** Writes that ended without being confirmed and that no tab heard of (`late`). */
  #late: LateOutcome[] = [];
  /** Those of them no replica holds: the object refused the person, and theirs was deleted. */
  #unsaved: LateOutcome[] = [];
  /** Writes the replica gave up that may have run: told as such only once the object has been asked. */
  #unsure: LateOutcome[] = [];
  /** Writes that ended with the person's access, while the replica is being deleted: told after it. */
  #ends: EndedWrite<Caller>[] | null = null;
  /** How often the object was asked about those and said nothing. */
  #vainAsks = 0;
  /** Messages the sockets have brought, pongs too. */
  #heard = 0;
  #askingUnsure = false;
  /** Why the link stopped, until the object has answered it since: it may well stop again. */
  #unanswered: StopReason | null = null;
  /** The last `sync` on the current socket was a question of the schema alone (`#askSchema`), not a replica's own. */
  #askedSchema = false;
  /** Asks on the current socket whether a mutation ran, by ID. */
  readonly #asks = new Map<string, Set<(answer: { ran: boolean } | null) => void>>();
  /** Told as each write is answered, and when the socket goes. */
  #onWord: (() => void) | null = null;
  /** Refusals received with no replica open: recorded once one opens, and then told. */
  readonly #heldRefusals: Refusal[] = [];
  /**
   * Writes that ended here, or that a tab sends another way, while no replica
   * was open to forget them: every opening takes up what the replica saved
   * (another hub may have used it meanwhile), but for these. A replica opened
   * in memory because the files were busy can't forget them either: they
   * stay here for the next saved one.
   */
  readonly #leaveOut: Set<string> = new Set();
  /** Writes confirmed while no replica was open: the saved list still has them, and may give them up as too old. */
  readonly #ran: Set<string> = new Set();
  /**
   * Writes that no replica is known to list, in the order they came here: those this link sends, and those handed on.
   * Whether each was made for a hub before this one, whose tab sends it again.
   */
  readonly #unlisted: Map<string, boolean> = new Map();
  /** Those that this link doesn't send, or no longer since it stopped or closed: the next replica to open is given them. */
  readonly #handed: PendingWrite<Caller>[] = [];
  /** The link that took over from this one. */
  #next: ObjectLink<Caller> | null = null;
  /** The session's caller, as of the last replica opened: a link serves one person. */
  #caller: Caller | null = null;
  /** Writes let go when the holder stalled, that it may still run and that are then undone. */
  #undoing = 0;
  /** Ended writes to clear from the replica once one is open. */
  readonly #clearLater: Set<string> = new Set();
  /** The parts of the rows each tab uses (`scopeKey`). */
  readonly #used = new Map<string, readonly string[]>();
  /** The parts the replica holds. */
  #held: ReadonlySet<string> = new Set();
  /** The parts asked for since the last `sync`, and those it was told to drop. */
  readonly #following = new Set<string>();
  readonly #dropping = new Set<string>();
  /** The parts in use that the object doesn't give. */
  readonly #refusedScopes = new Map<string, SyncErrorCode>();
  #tidyTimer: ReturnType<typeof setTimeout> | null = null;
  /** After a read that failed over rows that stand (the disk): the pages ask again then, as nothing else may tell them to. */
  #readTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #readBackoff: Backoff;
  /** There was something to drop, and no object to say so to. */
  #tidyDue = false;
  /** Called once the link closes itself for being idle. */
  onIdle: (() => void) | null = null;
  /** The application's channels on this socket (`SocketChannels`). */
  readonly #live: SocketChannels;
  readonly #wire: LinkWire;

  /** `before`: the closed link of another schema version whose place this one takes, over the same replica file. */
  constructor(spec: DeviceObjectSpec, host: LinkHost, before?: ObjectLink<Caller>) {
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
        markSent: (ids) => this.#markSent(ids),
      },
      // A replica that saves its writes keeps them however long the socket is down.
      () =>
        host.writeLimits ??
        (this.#savesWrites
          ? { writes: host.savedWrites?.maxWaiting ?? DEFAULT_SAVED_WAITING_WRITES, ms: Number.POSITIVE_INFINITY }
          : { writes: MAX_WAITING_WRITES, ms: MAX_WAITING_MS }),
    );
    if (before) {
      // What the file must still be told. The same sets: a write that the closed link had running may yet join them.
      this.#leaveOut = before.#leaveOut;
      this.#ran = before.#ran;
      this.#clearLater = before.#clearLater;
      this.#unsaved = before.#unsaved;
      this.#handed = before.#handed;
      this.#unlisted = before.#unlisted;
      // Refusals no replica has recorded: these writes mustn't go out again.
      this.#heldRefusals = before.#heldRefusals;
      this.#writes.follow(before.#writes);
      before.#next = this;
    }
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

  get status(): ReplicaStatus {
    return this.#handedOff ? { ...this.#status, phase: "stalled" } : this.#status;
  }

  /** Reads and writes go to the object: the holder is frozen, or the replica hears nothing from the object or can't apply it. */
  get #handedOff(): boolean {
    return this.#stalled || this.#behind || this.#broken;
  }

  /** The object has said on this socket that its replicas are of this link's schema version. */
  get agreed(): boolean {
    return this.#admitted && this.#socket !== null;
  }

  /** How many tabs have the object open. */
  get wanted(): number {
    return this.#wanted.size;
  }

  get stopped(): StopReason | null {
    return this.#stopped;
  }

  /** A replica would be of use: the link runs, and if it had stopped, the object has answered it since. */
  get usesReplica(): boolean {
    return !this.#stopped && !this.#closed && this.#unanswered === null;
  }

  /** The instant writes waiting for the object, in the order they were made. */
  get pending(): PendingWrites<Caller> {
    return this.#writes.pending;
  }

  /** Past the drop limits: new writes aren't run here. */
  get lost(): boolean {
    return this.#writes.lost;
  }

  /** Writes that ended without being confirmed and that no tab heard of. */
  get late(): readonly LateOutcome[] {
    return this.#late;
  }

  /**
   * The person has seen these ended writes: the replica forgets them, now or
   * when it next opens. An open replica forgets them first and the tabs hear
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

  /** A tab got no answer to these writes and sends them another way: a replica that saved one must not send it too. */
  forgetUnanswered(ids: readonly string[]) {
    for (const id of ids) if (!this.pending.has(id)) this.#leaveOut.add(id);
  }

  /** The tab that made this write is there to hear how it ends. */
  #hasTabFor(id: string): boolean {
    const tab = this.pending.get(id)?.tab;
    return tab !== null && tab !== undefined && this.#host.hasTab(tab);
  }

  /** There is a replica to record how a write ended. */
  get #replicaOpen(): boolean {
    const holder = this.#host.holder();
    return holder !== null && this.#replica?.generation === holder.generation;
  }

  /** The replica keeps its writes on the device, however long the socket is down. With no holder, as the last replica opened did. */
  get #savesWrites(): boolean {
    if (this.#host.writeLimits) return false;
    const holder = this.#host.holder();
    return holder ? holder.saved === true : this.#saves;
  }

  /** What waits as the link ends is for the next replica: this one's saves it, or none has opened here, and the next to may. */
  get #keeps(): boolean {
    return this.#saves || !this.#opened;
  }

  /** Every write that a replica saved before is known here: this link's go out in their turn, and never ahead of one they may build on. */
  get #knowsOlder(): boolean {
    return this.#opened || this.#hasSaved;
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
      this.#replica = null;
      // That page has nothing to reload for.
      this.#setPhase("waiting");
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
    if (this.#wanted.delete(tab)) this.#closeSoon();
  }

  /** Closes the link in 10 s, or once its writes have gone, unless a tab opens the object meanwhile. */
  #closeSoon() {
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

  /** Closes an idle link after the drop limits' two minutes, unless its replica saves its writes: closing would drop them there too. */
  #waitForWrites() {
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#savesWrites && this.#writesWaiting) this.#waitForWrites();
      else this.#closeIdle();
    }, this.#host.writeLimits?.ms ?? MAX_WAITING_MS);
  }

  /** Instant writes wait for the object, and aren't past the drop limits unless the replica saves them. */
  get #writesWaiting(): boolean {
    return this.pending.size > 0 && (this.#savesWrites || !this.#writes.lost);
  }

  /** Writes waiting keep the link working while no tab has the object open. */
  get #needed(): boolean {
    return this.#wanted.size > 0 || this.pending.size > 0 || this.#handed.length > 0;
  }

  /**
   * No tab wants the object, and no write keeps it: it closes (waiting writes
   * end `unavailable`) and the hub forgets it. Not while only it has a write for
   * the next replica, or one that waits behind those in the file (`#askSaved`), or,
   * stopped, how writes ended that no one has heard of. Nor while the replica may
   * still run one that only it would undo.
   */
  #closeIdle() {
    if (this.#closed || this.#wanted.size > 0 || this.#undoing > 0) return;
    this.#idleWithWrites = this.#handed.length > 0 || (this.pending.size > 0 && !this.#knowsOlder && this.#host.lacksCode?.() === true);
    if (this.#idleWithWrites || (this.#stopped && this.#unsaved.length)) return;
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
   * Another build's hub mustn't get the replica yet: this link has a write
   * for it that no other replica would know of, or isn't done with its own.
   */
  get busy(): boolean {
    return this.unsettled || (this.#handed.length > 0 && !this.#stopped);
  }

  /** No replica has heard how these writes went, and the next to open would send them again, or say that one never went out. */
  get owes(): boolean {
    return this.#handed.length + this.#leaveOut.size + this.#ran.size + this.#clearLater.size + this.#heldRefusals.length + this.#unsaved.length + this.#writes.unmarked.length > 0;
  }

  /** A write waits for the object or may still run in the replica, or the replica may hold one that only this link knows to leave out. */
  get unsettled(): boolean {
    if (this.pending.size > 0 || this.#undoing > 0) return true;
    return this.#leaveOut.size > 0 && !this.#replica && this.#needed && !this.#stopped && !this.#closed;
  }

  /** A holder attached or went away: the replica opens again from its file under the new one. */
  holderChanged() {
    this.#replica = null;
    this.#opening = false;
    this.#broken = false;
    if (this.#stopped || this.#closed) return;
    this.#writes.limitsChanged();
    if (!this.#host.holder()) {
      if (this.#socket && this.#otherNamed) return this.#otherSchema(this.#otherNamed);
      // The socket opened as its holder was about to open the replica, which had other code.
      if (this.#host.lacksCode?.()) void this.#enqueue(async () => this.#askSchema());
      this.#setPhase("waiting");
      this.#settleAnswered();
    }
    this.#drive();
  }

  /**
   * With no holder, reads go to the object, which has the writes it
   * answered: their tabs hear now, since another build may have the replicas
   * for long. The replica still lists them; whoever opens it next sends them
   * again and gets the object's record of the first run.
   */
  #settleAnswered() {
    if (this.#host.holder()) return;
    this.#confirm(this.pending.all().flatMap((write) => (write.answeredAt === undefined ? [] : [write.id])));
  }

  #confirm(ids: readonly string[]) {
    for (const id of ids) this.#ran.add(id);
    this.#writes.settle(ids.map((id) => ({ id, ok: true as const })));
  }

  /** Stops for good (until a tab opens it anew after `forbidden`, or the schema retry). */
  stop(reason: StopReason) {
    this.#stopped = reason;
    this.#unanswered = reason;
    this.#stalled = this.#behind = this.#broken = false;
    this.#idleWithWrites = false;
    this.#letGo();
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
        this.#replica = null;
        this.#drive();
      }, SCHEMA_RETRY_MS);
    }
    if (this.#wanted.size === 0) this.#closeSoon();
    this.#host.quiet?.();
  }

  /** Closes the socket and forgets everything. Saved writes go out another time, unless the session `ended` (`unauthenticated`) or stopped saving. */
  close(ended?: "unauthenticated" | "unavailable") {
    this.#closed = true;
    this.#idleWithWrites = false;
    this.#stalled = this.#behind = this.#broken = false;
    this.#holdRefusals();
    const { forget, kept } = this.#writes.drop({ code: ended ?? "unavailable" }, this.#keeps && ended === undefined, this.#listed);
    // No replica of this session takes these up any more.
    if (ended !== undefined) for (const write of this.#handed) if (write.tab !== null) this.#host.tell(write.tab, { t: "settled", object: this.key, id: write.id, outcome: "unknown", error: { code: ended } });
    this.#forget(forget);
    this.#handOn(kept);
    this.#leaveReplica();
    this.#closeSocket(1000, "closed");
    this.#live.closeAll(1000, "closed");
    this.#clearTimers();
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  /** The holder may close its file from now on, when another replica needs the room. One of an older build keeps it open. */
  #leaveReplica() {
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (holder && replica?.generation === holder.generation) void holder.call("leave", { id: replica.id } satisfies ReplicaArgs).catch(() => undefined);
  }

  /** A replica is known to have the write. */
  readonly #listed = (id: string) => !this.#unlisted.has(id);

  /** These writes wait in the replica from now on; those it may not list are kept for the next one that opens. */
  #handOn(kept: readonly PendingWrite<Caller>[]) {
    this.#handed.push(...kept.filter((write) => !this.#listed(write.id)));
    this.#handed.splice(0, this.#handed.length, ...this.#asTheyCame(this.#handed));
  }

  /** Writes that no replica is known to list, in the order they came, but the ones sent again first: they were made before this hub began. */
  #asTheyCame<Write extends { id: string }>(writes: readonly Write[]): Write[] {
    const came = new Map([...this.#unlisted].sort(([, a], [, b]) => Number(b) - Number(a)).map(([id], at) => [id, at]));
    return [...writes].sort((a, b) => (came.get(a.id) ?? -1) - (came.get(b.id) ?? -1));
  }

  /**
   * A write that no link of its `schemaVersion` could take, since its tab
   * closed or the versions changed: the replica is given it when it opens
   * next, as one it saved. `tab`, if it is there, hears then that it is `kept`, or
   * how it ended. `again`: an earlier hub had it, and its tab sends it again.
   */
  handOver(write: MadeWrite | TabWrite, caller: Caller | null, schemaVersion: string, tab: string | null = null, again = "now" in write): void {
    const link = this.#current;
    if (link.#closed) return this.#host.handOver?.(write, caller, schemaVersion, tab, again);
    const tell = (end: WriteOutcome) => tab !== null && link.#host.tell(tab, { t: "settled", object: link.key, id: write.id, ...end });
    if (link.#refusedBefore(write.id, tab)) return;
    if (link.pending.has(write.id)) return void (link.#listed(write.id) ? tell({ outcome: "kept" }) : link.pending.claim(write.id, tab));
    const held = link.#handed.find(({ id }) => id === write.id);
    if (held) return void (held.tab ??= tab);
    // What a replica may have saved of it isn't known here.
    const { sent: _sent, ...made } = { ...link.#writes.stamp(write, caller ?? link.#caller, null), ...write } as PendingWrite<Caller>;
    // No replica takes it up any more, and its tab may have sent it on a socket that went.
    if (link.#stopped === "forbidden") {
      const end = { outcome: "unknown", error: { code: "forbidden" } } as const;
      if (!tell(end)) link.#unrecorded([{ id: made.id, method: made.method, madeAt: made.now, endedAt: Date.now(), ...end }]);
      return;
    }
    link.#handed.push({ ...made, schemaVersion, tab });
    if (!link.#unlisted.has(made.id)) link.#unlisted.set(made.id, again);
    link.#takeHanded();
    // One of a newer build waits for the object's word, and the socket may have dropped with nothing left that needed it.
    link.#drive();
    link.#closeSoon();
  }

  /** The link that has this one's place now. */
  get #current(): ObjectLink<Caller> {
    return this.#next ? this.#next.#current : this;
  }

  /**
   * The writes handed on that a replica of this link may be given. One of a
   * newer build only once the object has said that it went back to this
   * version: until then the newer code may still bring the write to it.
   */
  get #takeable(): PendingWrite<Caller>[] {
    return this.#handed.filter(({ schemaVersion }) => this.agreed || schemaVersion === undefined || !isNewer(schemaVersion, this.spec.schemaVersion));
  }

  /** What waits here and these, in the order they were made: after what a replica has listed, as they came. */
  #withHanded(handed: readonly PendingWrite<Caller>[]): ReplicaWrite<Caller>[] {
    const waiting = this.pending.forReplica();
    const at = waiting.map(({ id }) => !this.#unlisted.has(id)).lastIndexOf(true) + 1;
    return [...waiting.slice(0, at), ...this.#asTheyCame([...handed.filter((write) => !this.pending.has(write.id)).map(replicaWrite), ...waiting.slice(at)])];
  }

  /** Takes up the writes handed on. A replica that is open opens again for them. */
  #takeHanded() {
    if (this.#stopped || this.#closed || !this.#takeable.length) return;
    this.#replica = null;
    this.#drive();
  }

  /**
   * The holder's code can't open the replica, but which writes wait in the file
   * can be read without it. When this link has them all, they go out from here, in
   * the file's order, since the holder may stay for long. Else they wait for the
   * code that opens it: sent ahead of one that only the file has, an edit would
   * reach the object before the write that made its row.
   */
  async #askSaved() {
    if (this.#askingSaved || !this.#host.writesSaved || !(this.pending.size || this.#handed.length)) return;
    this.#askingSaved = true;
    const saved = await this.#host.writesSaved().catch(() => null);
    this.#askingSaved = false;
    if (this.#closed || this.#stopped || !this.#host.lacksCode?.()) return;
    if (!saved) return this.#retryLater();
    const over = new Set([...this.#leaveOut, ...this.#ran, ...this.#heldRefusals.map(({ id }) => id)]);
    const own = new Set([...this.pending.ids(), ...this.#ownHanded.map(({ id }) => id), ...over]);
    if (!saved.every((id) => own.has(id))) return;
    this.#hasSaved = true;
    this.#keepHanded();
    this.pending.arrange(saved);
    if (this.#admitted) void this.#writes.flush();
  }

  get #ownHanded(): PendingWrite<Caller>[] {
    return this.#handed.filter(({ schemaVersion }) => schemaVersion === this.spec.schemaVersion);
  }

  /** With no replica to give them to, and maybe none for long, those of this version go out from here. */
  #keepHanded() {
    const own = this.#ownHanded;
    if (!own.length) return;
    this.#handed.splice(0, this.#handed.length, ...this.#handed.filter((write) => !own.includes(write)));
    for (const write of own) if (!this.pending.has(write.id)) void this.resend(write, write.caller, write.tab);
    // Ahead of what has come since.
    this.pending.arrange(this.#withHanded([]).map(({ id }) => id));
  }

  /**
   * As this link ends: what the object refused, for the replica that opens next to record, since no other word of it
   * comes. Also what the replica was just given: it may go before it has recorded that.
   */
  #holdRefusals() {
    for (const { id } of this.pending.all()) {
      const word = this.pending.word(id);
      if (word?.ok === false && !this.#heldRefusals.some((held) => held.id === id)) this.#heldRefusals.push({ t: "refused", id, error: word.error });
    }
  }

  /** The writes refused before this link took them up don't go out again. */
  #recallRefusals() {
    for (const { id, error } of this.#heldRefusals) if (this.pending.has(id) && !this.pending.word(id)) this.pending.refused(id, error);
  }

  // ---- Parts of the rows ---------------------------------------------------------

  /** What the tabs hear of the parts: those held, and those refused. Null while there is nothing to say. */
  get scopes(): Extract<HubMessage, { t: "scopes" }> | null {
    if (!this.#held.size && !this.#refusedScopes.size) return null;
    return { t: "scopes", object: this.key, held: [...this.#held], refused: [...this.#refusedScopes] };
  }

  /** Every part `tab` uses from now on. */
  useScopes(tab: string, used: readonly string[]) {
    const before = this.#allUsed();
    if (used.length) this.#used.set(tab, used);
    else if (!this.#used.delete(tab)) return;
    const now = this.#allUsed();
    const released = [...before].filter((key) => !now.has(key));
    // Used again, it is asked for again.
    for (const key of released) if (this.#refusedScopes.delete(key)) this.#following.delete(key);
    // One that found no room may have the place of one let go.
    if (released.length) this.#askAgainForRoom();
    if (this.#closed || this.#stopped) return;
    this.#enqueue(async () => {
      if (released.some((key) => this.#held.has(key))) {
        // They stay for `scopeMs` from now.
        await this.#withReplica(async (holder, id) => void (await holder.call("useScopes", { id, used: [...released, ...now], before: Number.NEGATIVE_INFINITY } satisfies UseScopesArgs)));
        this.#tidyIn(Math.min(this.#scopeMs, TIDY_MS));
      }
      await this.#followUsed();
    });
  }

  get #scopeMs(): number {
    return this.#host.scopeMs ?? DEFAULT_SCOPE_MS;
  }

  #allUsed(): Set<string> {
    return new Set([...this.#used.values()].flat());
  }

  /** The object has answered this socket's last `sync` in this build's protocol, and sends rows. */
  get #mayFollow(): boolean {
    return this.#socketSynced && this.#answered && !this.#quiet && this.#speaks === SYNC_PROTOCOL && !this.#stopped && !this.#closed;
  }

  /** Asks for the parts in use that the replica lacks, in its turn of the queue. */
  async #followUsed() {
    if (this.#tidyDue && this.#mayFollow) await this.#tidy();
    const missing = [...this.#allUsed()].filter((key) => (!this.#held.has(key) || this.#dropping.has(key)) && !this.#following.has(key));
    if (!missing.length) return;
    // Longer than an object reads: it would take the message for a broken one.
    const wrong = missing.filter((key) => key.length > MAX_SCOPE_SIZE);
    for (const key of wrong) this.#refuse(key, "invalid_args");
    const asked = missing.filter((key) => !wrong.includes(key));
    if (!asked.length || !this.#mayFollow) return;
    const holding = new Set([...this.#held, ...this.#following].filter((key) => !this.#dropping.has(key) && !this.#refusedScopes.has(key)));
    const over = holding.size + asked.length - MAX_SCOPES;
    if (over > 0) await this.#tidy(over);
    await this.#withReplica(async () => {
      if (!this.#mayFollow) return;
      for (const key of asked) if (this.#send({ t: "follow", ...scopeOf(key) })) this.#following.add(key);
    });
  }

  /** Drops the parts no one has used for `scopeMs`, and `room` more if so many are idle. In its turn of the queue. */
  async #tidy(room = 0) {
    await this.#withReplica(async (holder, id) => {
      const args: UseScopesArgs = { id, used: [...this.#allUsed()], before: Date.now() - this.#scopeMs, room };
      const idle = (await holder.call<string[]>("useScopes", args)).filter((key) => !this.#dropping.has(key));
      this.#tidyDue = idle.length > 0 && !(this.#mayFollow && this.#send({ t: "unfollow", scopes: idle.map(scopeOf) }));
      if (this.#tidyDue) return;
      for (const key of idle) this.#dropping.add(key);
    });
  }

  /** Looks for parts to drop after `ms`, then every hour, while the replica holds any. */
  #tidyIn(ms: number) {
    if (this.#tidyTimer) clearTimeout(this.#tidyTimer);
    this.#tidyTimer = setTimeout(() => {
      this.#tidyTimer = null;
      if (this.#closed || this.#stopped || !this.#held.size) return;
      void this.#enqueue(() => this.#tidy());
      this.#tidyIn(Math.max(TIDY_AGAIN_MS, Math.min(this.#scopeMs, TIDY_MS)));
    }, ms);
  }

  #refuse(key: string, code: SyncErrorCode) {
    this.#following.add(key);
    if (this.#refusedScopes.get(key) === code) return;
    this.#refusedScopes.set(key, code);
    this.#tellScopes();
  }

  /** The replica holds these parts now. */
  #holds(keys: readonly string[]) {
    const before = this.#held;
    const same = keys.length === before.size && keys.every((key) => before.has(key));
    if (same) return;
    this.#held = new Set(keys);
    for (const key of this.#held) {
      this.#refusedScopes.delete(key);
      if (!this.#dropping.has(key)) this.#following.delete(key);
    }
    for (const key of [...this.#dropping]) if (!this.#held.has(key)) this.#dropping.delete(key);
    // Some went: there may be room for one refused before.
    if (keys.length < before.size) this.#askAgainForRoom();
    if (this.#held.size && !this.#tidyTimer) this.#tidyIn(FIRST_TIDY_MS);
    this.#tellScopes();
  }

  #askAgainForRoom() {
    for (const [key, code] of this.#refusedScopes) {
      if (code !== "too_large") continue;
      // The tabs hear of it with its answer.
      this.#refusedScopes.delete(key);
      this.#following.delete(key);
    }
  }

  #tellScopes() {
    this.#host.notify({ t: "scopes", object: this.key, held: [...this.#held], refused: [...this.#refusedScopes] });
  }

  // ---- Waiting writes and outcomes -------------------------------------------------

  /** What waits for the object, oldest first. */
  waiting(): WaitingWrite[] {
    return this.pending.all().map(({ id, method, args, now, sent }) => ({ id, method, args, madeAt: now, sent: sent !== false }));
  }

  /** Drops a write that was never sent. False when it may have been, or when no replica is open to forget it. */
  cancel(id: string): Promise<boolean> {
    return this.#writes.cancel(id, async () => {
      const holder = this.#host.holder();
      const replica = this.#replica;
      if (!holder || !replica || replica.generation !== holder.generation) return false;
      try {
        // Only then is it told: a write that came back with the next visit would run after all.
        const tables = await this.#watched(() => holder.call<string[]>("forget", { id: replica.id, ids: [id] } satisfies ForgetArgs));
        // Opened again meanwhile, with the list as it was: the write goes on.
        if (this.#replica !== replica && this.pending.has(id)) return false;
        if (tables.length && !this.#closed && !this.#stopped) this.#host.notify({ t: "changed", object: this.key, tables, version: this.#status.version, notice: [] });
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Asks the object whether the person's mutation ran, or null when it can't say now: no socket, or it is of an older build. */
  outcome(id: string): Promise<{ ran: boolean } | null> {
    const word = this.pending.word(id);
    if (word) return Promise.resolve({ ran: word.ok });
    if (!this.#numbered || this.#speaks !== SYNC_PROTOCOL) return Promise.resolve(null);
    return this.#askRan(id, OUTCOME_WAIT_MS);
  }

  #askRan(id: string, ms: number): Promise<{ ran: boolean } | null> {
    return new Promise((resolve) => {
      const done = (answer: { ran: boolean } | null) => {
        clearTimeout(timer);
        const waiting = this.#asks.get(id);
        waiting?.delete(done);
        if (waiting?.size === 0) this.#asks.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(() => done(null), ms);
      const waiting = this.#asks.get(id);
      if (waiting) return void waiting.add(done);
      this.#asks.set(id, new Set([done]));
      if (!this.#send({ t: "outcome", id })) done(null);
    });
  }

  #answerAsks(id: string, answer: { ran: boolean } | null) {
    for (const done of [...(this.#asks.get(id) ?? [])]) done(answer);
  }

  /**
   * Writes given up when the replica opened that an earlier visit may have
   * sent: one that ran is over and no one is told; one that surely didn't
   * ends as if it had never been sent; the rest stay `unknown`.
   */
  async #askUnsure() {
    if (this.#askingUnsure || this.#unsure.length === 0) return;
    this.#askingUnsure = true;
    const socket = this.#socket;
    const began = Date.now();
    const heard = this.#heard;
    let again = false;
    try {
      const asked = [...this.#unsure];
      const answers = await Promise.all(asked.map((outcome) => this.outcome(outcome.id)));
      // Lost meanwhile: the next socket is asked, as often.
      if (this.#socket !== socket || this.#stopped || this.#closed) {
        this.#vainAsks = 0;
        return;
      }
      // No word on a socket that seems open: asked again, a few times. An object of 0.2 never says. Nor does a socket that
      // has gone silent, which its keepalive ends in a while: the object may know, and the next socket is asked.
      if (this.#speaks === SYNC_PROTOCOL && answers.includes(null) && (++this.#vainAsks < MAX_VAIN_ASKS || this.#heard === heard)) {
        // At once after a wait, as a quiet object sends nothing more and a slow answer may be on its way; else with the next message.
        again = Date.now() - began >= OUTCOME_WAIT_MS;
        return;
      }
      this.#vainAsks = 0;
      const told: LateOutcome[] = [];
      asked.forEach((outcome, index) => {
        const answer = answers[index];
        if (answer?.ran) return;
        const sure = answer && this.#hasReceipt(outcome.madeAt);
        told.push(sure ? { ...outcome, outcome: outcome.error ? "refused" : "expired" } : outcome);
      });
      this.#unsure = this.#unsure.filter((outcome) => !asked.includes(outcome));
      void this.#clearEnded(asked.filter((_, index) => answers[index]?.ran).map((outcome) => outcome.id));
      if (told.length) this.#setLate([...this.#late, ...told]);
    } finally {
      this.#askingUnsure = false;
      if (again) void this.#askUnsure();
    }
  }

  /** Receipts are kept this long: with none, a write made since hasn't run. */
  #hasReceipt(madeAt: number): boolean {
    return this.#writes.objectNow() - madeAt < CATCH_UP_WINDOW_MS;
  }

  /** Before writes go out for the first time: the replica saves that they may have run. */
  #markSent(ids: readonly string[]): Promise<boolean> | null {
    const holder = this.#host.holder();
    const replica = this.#replica;
    // With no holder they go out all the same, and the next one is told when it lists its writes.
    if (!this.#saves || !holder) return null;
    let saved = false;
    const mark = async (now: Holder, id: number) => {
      await now.call("markSent", { id, ids: [...ids] } satisfies ForgetArgs);
      saved = true;
    };
    // A replica that is opening saves it once it is open: the writes wait for that too.
    const run = replica && this.#replicaOpen ? this.#watched(() => mark(holder, replica.id)).catch(() => undefined) : this.#enqueue(() => this.#withReplica(mark));
    // A frozen holder does it once it wakes, unless another takes over first.
    return this.#inTime(this.#unlessStalled(run)).then(() => saved);
  }

  /** Resolves once the object has answered every write sent on this socket, or won't. */
  async #lastWord() {
    if (!this.#writes.unanswered) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, LAST_WORD_MS);
      this.#onWord = () => {
        if (this.#socket && !this.#closed && this.#writes.unanswered) return;
        clearTimeout(timer);
        resolve();
      };
    });
    this.#onWord = null;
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

  /** The replica's rows per table and the link's own state. */
  async inspect(): Promise<ReplicaInspection> {
    const link = {
      sockets: this.#sockets,
      socketOpen: this.#socket !== null,
      holderGeneration: this.#replica?.generation ?? null,
      pending: this.pending.ids(),
      lost: this.#writes.lost,
      counters: { ...this.#counters },
      caughtUp: this.#caughtUp,
    };
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (!holder || !replica || replica.generation !== holder.generation) return { label: null, version: null, savedVersion: null, scopes: [], tables: {}, writes: [], link };
    const state = await holder.call<ReplicaState & { tables: Record<string, number>; bytes?: number; writes: string[] }>("inspect", { id: replica.id });
    return { ...state, link };
  }

  /**
   * Runs a client query over the replica as `caller`. Not ready
   * without a holder, an open replica or a caller, or once the link stopped
   * (the replica was deleted, emptied, or this code is too old). It doesn't
   * wait in the link's queue: the holder runs it at once, over the rows as
   * they are, and says which version they show.
   */
  query(method: string, args: Json, caller: Caller | null): Promise<ReplicaAnswer> {
    return this.#ask(caller, (holder, id) => holder.call<ReplicaAnswer>("query", { id, method, args, caller } satisfies ReplicaQueryArgs<Caller>));
  }

  /** Reads whole tables of the replica, or what changed in them, whenever a query could. */
  rows(tables: RowsAsked, caller: Caller | null): Promise<RowsAnswer> {
    return this.#ask(caller, (holder, id) => holder.call<RowsAnswer>("rows", { id, tables } satisfies RowsArgs));
  }

  async #ask<T>(caller: Caller | null, run: (holder: Pick<RpcClient, "call">, id: number) => Promise<T>): Promise<T | { local: false; reason: NotLocalReason }> {
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (!caller || !holder || !replica || replica.generation !== holder.generation || this.#stopped || this.#closed) return { local: false, reason: "not-ready" };
    // The holder isn't answering: the object answers rather than a read that may never come back.
    if (this.#handedOff) return { local: false, reason: "unavailable" };
    try {
      // Watched as the queue's turns are: an idle replica's holder may have frozen with no turn to tell.
      const answer = await this.#watched(() => run(holder, replica.id));
      this.#readBackoff.reset();
      return answer;
    } catch (error) {
      if (this.#host.holder() !== holder || isHolderGone(error) || (error instanceof Error && error.name === "ReplicaGoneError"))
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
   * An instant write from tab `tab`: run in the replica as
   * `caller`, then kept and sent to the object, or not run (the tab sends it
   * as a confirmed write). Not ready without a replica with rows, or while a
   * snapshot downloads; `lost` past the drop limits. A holder that doesn't
   * answer in time leaves the write to the object too, and undoes it if it
   * runs it after all. A tab that closed meanwhile can't send it: the link does.
   */
  async write(write: TabWrite, caller: Caller | null, tab: string | null): Promise<WriteAnswer> {
    const attempt: WriteAttempt<Caller> = { taken: false };
    const answer = await this.#runInReplica(write, caller, tab, attempt);
    if (answer.local || tab === null || this.#host.hasTab(tab)) return answer;
    if (answer.reason === "lost" || answer.reason === "too-large" || this.pending.has(write.id)) return answer;
    // It outlasts a link that stopped or closed, but not the person's access or session.
    const over = this.#stopped !== null || this.#closed;
    if (over && (this.#stopped === "forbidden" || !this.#host.session())) return answer;
    attempt.taken = true;
    this.#leaveOut.delete(write.id);
    if (over) this.handOver(attempt.stamped ?? write, caller, this.spec.schemaVersion, null, false);
    else {
      const as = caller ?? this.#caller;
      // What the replica saved of it isn't known here, as for one a tab sends again.
      const { sent: _sent, ...made } = attempt.stamped ?? this.#writes.stamp(write, as, null);
      await this.resend(made, as, null, false);
    }
    return answer;
  }

  /** Runs a tab's write in the replica and keeps it, or says why not: then someone else sends it. */
  async #runInReplica(write: TabWrite, caller: Caller | null, tab: string | null, attempt: WriteAttempt<Caller>): Promise<WriteAnswer> {
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (
      !caller ||
      !holder ||
      !replica ||
      replica.generation !== holder.generation ||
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
    let result: HolderWriteResult | "stalled";
    try {
      const run = this.#watched(() => holder.call<HolderWriteResult>("write", { id: replica.id, write: replicaWrite(pending) } satisfies WriteArgs<Caller>));
      result = await this.#unlessStalled(run);
      if (result === "stalled") {
        this.#undoing++;
        void run
          .then(
            (late) => {
              if (!late.local) return;
              if (!attempt.taken) return this.#undoLate(holder, replica.id, write.id);
              // Its tab closed and the link sends it, so it stays.
              if ("value" in late) this.#wrote(late);
            },
            () => void (attempt.taken || this.#leaveOut.add(write.id)),
          )
          .finally(() => {
            this.#undoing--;
            // What kept an idle link is done.
            if (!this.#closed) this.#closeSoon();
            this.#host.quiet?.();
          });
        return { local: false, reason: "unavailable" };
      }
    } catch (error) {
      const gone = this.#host.holder() !== holder || isHolderGone(error);
      // It may have run and been saved before the holder went: the tab sends it another way.
      if (gone) this.#leaveOut.add(write.id);
      if (gone || (error instanceof Error && error.name === "ReplicaGoneError")) return { local: false, reason: "not-ready" };
      this.#problem(error);
      return { local: false, reason: "unavailable" };
    }
    if (!result.local) return { local: false, reason: result.reason };
    if ("error" in result) return { local: true, error: result.error };
    // The link closed or the holder changed while it ran: the replica's next opening undoes it.
    if (this.#closed || this.#stopped || this.#host.holder() !== holder) {
      this.#leaveOut.add(write.id);
      return { local: false, reason: "unavailable" };
    }
    this.#wrote(result);
    const { life, schemaVersion } = result;
    this.#writes.keep({ ...pending, ...(life === undefined ? {} : { life }), ...(schemaVersion === undefined ? {} : { schemaVersion }) });
    // Its tab may have closed the object while it ran, and the socket dropped with nothing left that needed it.
    this.#drive();
    return { local: true, value: result.value, now: pending.now, ...(life === undefined ? {} : { life }) };
  }

  /**
   * A write a tab made through a hub that restarted (WebKit, `hub.ts`), or
   * that its tab closed on before it was answered (no `tab` hears of it):
   * kept under its first ID and `now`, run in the replica if one is open (and
   * kept even if it doesn't run there), and sent.
   */
  async resend(write: MadeWrite, caller: Caller | null, tab: string | null, again = true) {
    // One the replica saved and this link took up: the tab that made it hears how it ends.
    if (this.pending.has(write.id)) return this.pending.claim(write.id, tab);
    if (this.#stopped || this.#closed || this.#refusedBefore(write.id, tab)) return;
    const pending: PendingWrite<Caller> = { ...write, schemaVersion: this.spec.schemaVersion, caller, tab };
    if (!this.#unlisted.has(write.id)) this.#unlisted.set(write.id, again);
    // One that the object refused before, with no replica to record it, doesn't go out again: it waits for that.
    this.#writes.keep(pending, this.#heldRefusals.find(({ id }) => id === write.id)?.error);
    // It may be all that keeps the link: no tab need have the object open.
    this.#drive();
    await this.#listInReplica(pending);
  }

  /** The replica recorded that the object refused it, and the hub restarted before its tab heard: that word stands, or it might run now. */
  #refusedBefore(id: string, tab: string | null): boolean {
    const error = this.#late.find((late) => late.id === id && late.outcome === "refused")?.error;
    if (!error) return false;
    if (tab !== null && this.#host.tell(tab, { t: "settled", object: this.key, id, outcome: "refused", error })) this.clearLate([id]);
    return true;
  }

  /** A link that stopped sends nothing: its writes wait in the replica, or end with the person's access. */
  #letGo() {
    if (this.#stopped === "forbidden") return this.#endAll();
    this.#holdRefusals();
    const { forget, kept } = this.#writes.drop({ code: "unavailable" }, this.#keeps, this.#listed);
    this.#forget(forget);
    this.#handOn(kept);
  }

  /** Has the open replica list a write this link already sends, and run it if it can. One without rows yet runs it over the snapshot. */
  async #listInReplica(write: PendingWrite<Caller>) {
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (!holder || !replica || replica.generation !== holder.generation) return;
    try {
      const result = await holder.call<HolderWriteResult>("write", { id: replica.id, write: replicaWrite(write), keep: true } satisfies WriteArgs<Caller>);
      this.#unlisted.delete(write.id);
      if (result.local && "value" in result) this.#wrote(result);
    } catch {
      // The next holder runs it when it opens the replica.
    }
  }

  /** A write ran in the replica alone: tabs hear which of its rows changed. */
  #wrote({ tables, changedRows }: { tables: string[]; changedRows?: ChangedRows }) {
    if (tables.length) this.#host.notify({ t: "changed", object: this.key, tables, version: this.#status.version, notice: [], ...(changedRows ? { changedRows } : {}) });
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
      if (this.#knowsOlder) this.#keepHanded();
      else if (this.#host.lacksCode?.()) void this.#askSaved();
      // Writes this link keeps go out all the same, since another build may have the replicas for long; but never ahead of older ones it doesn't know of.
      // With a holder of other code the object is asked for its version: the replicas go to a tab of this one only once that is the object's (`hub.ts`).
      const asks = (this.#opened && this.pending.size) || this.#host.lacksCode?.();
      if (asks && !this.#socket && !this.#connecting && !this.#retryTimer) void this.#connect();
      return;
    }
    // The replica opens and the socket connects side by side; `sync` goes once both are there.
    if ((!this.#replica || this.#replica.generation !== holder.generation) && !this.#opening) {
      this.#opening = true;
      this.#enqueue(() => this.#openReplica());
    }
    if (!this.#socket && !this.#connecting && !this.#retryTimer) void this.#connect();
  }

  async #openReplica() {
    // The token's claims come first (cached after the first ask): a "view as" token moves the session to memory replicas before any file opens.
    const token = await this.#host.token({}).catch(() => undefined);
    // The writes the replica saved are taken up as the session's caller.
    const caller = token ? ((await this.#host.caller?.().catch(() => null)) ?? null) : null;
    this.#opening = false;
    if (this.#closed || this.#stopped) return;
    if (token === null) return this.#host.signedOut();
    if (caller) this.pending.madeBy((this.#caller = caller as Caller));
    const session = this.#host.session();
    const holder = this.#host.holder();
    if (!session || !holder || this.#closed || this.#stopped) return;
    if (this.#replica?.generation === holder.generation) return;
    this.#setPhase("connecting");
    try {
      const handed = this.#takeable;
      // The holder undoes what the replica's undo log holds and runs the pending writes again before answering, so nothing reads the replica in between.
      const opened = await holder.call<OpenedReplica<Caller> | OtherCode>("open", {
        person: session.person,
        object: this.spec,
        mode: session.mode,
        writes: this.#withHanded(handed),
        adopt: true,
        maxBytes: this.#maxWriteBytes,
        oldest: Date.now() - (this.#host.savedWrites?.maxAgeMs ?? CATCH_UP_WINDOW_MS),
        sent: this.#writes.unmarked,
        caller: caller as Caller | null,
        ownCode: this.#host.holderCode !== undefined,
      } satisfies OpenArgs<Caller>);
      if (this.#host.holder() !== holder) return;
      if ("otherCode" in opened) return this.#host.holderCode?.(opened.otherCode);
      // One of 0.3.0-beta.1 doesn't say: it opens a replica of any version, and has the code of its own.
      if (opened.code !== undefined) this.#host.holderCode?.(opened.code);
      this.#replica = { id: opened.id, generation: holder.generation };
      // It opens at its saved version: what waits here for the replica before it no longer fits.
      this.#asked++;
      this.#holds(opened.scopes);
      this.#saves = opened.saved !== false;
      if (opened.lastCaller) this.#host.remembered?.(opened.lastCaller);
      this.#remember();
      this.#opened = true;
      this.#writes.limitsChanged();
      this.#handed.splice(0, this.#handed.length, ...this.#handed.filter((write) => !handed.includes(write)));
      // It lists them, or has given them up and recorded that.
      for (const { id, tab } of handed) {
        if (this.pending.has(id)) this.pending.claim(id, tab);
        else {
          this.#unlisted.delete(id);
          if (tab !== null) this.#host.tell(tab, { t: "settled", object: this.key, id, outcome: "kept" });
        }
      }
      this.#takeUp(opened);
      // Stopped while it opened: its writes wait in the replica, as they would had it stopped now. Held here, they would keep the link from ever making way for another version.
      if (this.#stopped && !this.#closed) this.#letGo();
      if (this.#closed) this.#leaveReplica();
      this.#step("replica-opened");
      // A tab reads a replica only once it knows the replica has rows, and while the socket can't open the phase doesn't
      // change again. So say the version here, once: after the catch-up request has left, since the tabs' first
      // reads would otherwise run in the holder ahead of it (about 20 ms on a returning visit).
      let said = opened.version === this.#status.version;
      let toldOfRows = false;
      // A snapshot in pages, say: they are told with the first version that shows rows.
      this.#untold = opened.version === null && opened.savedVersion !== null ? (opened.tables ?? []) : [];
      this.#status = { ...this.#status, version: opened.version };
      const sayVersion = () => {
        if (this.#replica?.id !== opened.id) return;
        // The holder or the hub before may have gone between a commit and its notice, and what was saved isn't told by the version.
        // Also while the replica reads as stalled: whoever asks then is told so, and asks again after it.
        if (!toldOfRows && opened.version !== null) this.#host.notify({ t: "changed", object: this.key, tables: opened.tables ?? [], version: null, notice: [] });
        toldOfRows = true;
        if (this.#handedOff || said) return;
        said = true;
        this.#host.notify({ t: "status", object: this.key, status: this.#status });
      };
      if (this.#socket && !this.#syncQueued) await this.#withReplica((now, id) => this.#sendSync(now, id));
      else {
        // The socket isn't there yet: catch up over the page's connection meanwhile. Its `sync` waits in the queue behind this.
        // A replica without a version has nothing to catch up from: its snapshot comes with the socket.
        if (!this.#socket && opened.savedVersion !== null) await this.#catchUpByRequest(holder, opened.id, sayVersion);
        this.#drive();
      }
      sayVersion();
      // The writes handed on may have ended in the replica, with nothing left to wait for.
      if (this.#idleWithWrites && !this.#writesWaiting) this.#closeIdle();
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
      this.#numbered = false;
      this.#speaks = SYNC_PROTOCOL;
      this.#answered = false;
      this.#admitted = false;
      this.#otherNamed = null;
      this.#quiet = true;
      this.#sockets++;
      this.#step("socket-open");
      this.#remember();
      this.#steadyTimer = setTimeout(() => this.#backoff.reset(), STEADY_SOCKET_MS);
      this.#keepalive = this.#wire.keepalive(
        () => socket.send(this.#wire.ping),
        () => {
          // Died without closing: reads would trust a replica that no longer hears anything.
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
        await this.#withReplica((holder, id) => this.#sendSync(holder, id));
        this.#askSchema();
      });
    } catch {
      // A refused upgrade looks like a network failure here: the next try
      // asks for a fresh token, since the kept one would be refused again.
      this.#forceToken = true;
      this.#tryLater = false;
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
    this.#dropAsks();
    // Writes sent on it and not confirmed go again on the next; the drop limit's clock starts now.
    this.#writes.socketLost();
    this.#clearSocketTimers();
    // Their live clients reconnect as after their own socket dropped, and come back here.
    this.#live.closeAll(code, "lost");
    if (this.#closed || this.#stopped) return;
    if (!this.#needed) return;
    if (code === this.#wire.close.otherPerson) return this.#host.otherPerson();
    this.#tryLater = code === this.#wire.close.tryLater;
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
    this.#heard++;
    this.#keepalive?.heard();
    if (data === this.#wire.pong) return;
    let message: LinkServerMessage;
    try {
      message = JSON.parse(data) as LinkServerMessage;
    } catch {
      return;
    }
    // Not a message of any kind. One that is, and is wrong inside, fails in the replica, which asks again.
    if (typeof message !== "object" || message === null) return;
    if (message.t === "error" && typeof message.error?.code !== "string") message = { ...message, error: { code: "internal" } };
    if (message.t !== "authOk") this.#tryLater = false;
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
        this.#answered = true;
        if (message.t !== "snapshot" || labelSchemaVersion(message.schema) === this.spec.schemaVersion) {
          // Whether the rows of a replica fit is only said in answer to one.
          if (this.#unanswered !== "too-large" || !this.#askedSchema) this.#unanswered = null;
          this.#admitWrites();
        } else if (!this.#host.holder()) return this.#otherSchema(message.schema);
        else this.#otherNamed = message.schema;
        if (this.#unsure.length) void this.#askUnsure();
        // One that answers an earlier `sync` says nothing of the last.
        if (message.t === "snapshot" && (message.n ?? this.#socketAsked) === this.#socketAsked) this.#quiet = true;
        return this.#take(message, message.n ?? this.#socketAsked);
      case "checks":
        // After what is waiting for the replica: it is asked for once that leaves the replica whole.
        this.#checkOffered = message.n ?? this.#socketAsked;
        return this.#enqueue(async () => this.#askCheck());
      case "check":
      case "unfollowed":
        return this.#take(message, message.n ?? this.#socketAsked);
      case "followed":
        if (!("refused" in message)) return this.#take(message, message.n ?? this.#socketAsked);
        // One that answers an earlier `sync` is asked for again.
        if ((message.n ?? this.#socketAsked) === this.#asked) this.#refuse(scopeKey(message), message.refused);
        return;
      case "reload":
        return this.#host.reload();
      case "error":
        // With an ID it refuses a write (or answers a subscription this link never makes); without, the sync itself.
        if (message.id) {
          this.#answerAsks(message.id, null);
          if (!this.pending.has(message.id)) return;
          this.pending.refused(message.id, message.error);
          this.#take({ t: "refused", id: message.id, error: message.error });
          this.#onWord?.();
          return;
        }
        // Asked on the socket that brought it: a turn of the queue may come when the next one is open, whose object hasn't said which protocol it speaks.
        const ran = message.error.code === "forbidden" ? this.#whichRan() : null;
        return this.#enqueue(() => (ran ? this.#forbidden(ran) : this.#syncError(message.error.code)));
      case "mutResult":
        // Settles once the replica reaches its version: a delta carries the write's rows.
        if (!this.pending.has(message.id)) return;
        this.pending.answered(message.id, message.version ?? null);
        this.#onWord?.();
        return this.#take({ t: "answered", id: message.id, version: message.version ?? null });
      case "outcome":
        return this.#answerAsks(message.id, { ran: message.ran === true });
      case "authOk":
        if (typeof message.now === "number") this.#writes.learnClock(message.now);
        return;
      default:
        return;
    }
  }

  /**
   * The object answered `sync`, and its schema is this code's: the pending
   * writes go again under their first IDs, in order (the object runs a
   * repeat once), before any newer one. An object of another schema gets
   * none of them: they wait for the code that brings them over
   * (`migrateWrite`), or for the object this code was deployed with. Nor does
   * one get them while older ones may wait in a replica this link hasn't seen.
   */
  #admitWrites() {
    if (this.#admitted || !this.#socket) return;
    this.#admitted = true;
    if (this.#knowsOlder) void this.#writes.flush();
    this.#host.schemaMatch?.();
    this.#takeHanded();
  }

  /**
   * A hub whose replica is another's to hold still sends the writes it has:
   * it asks for rows as an empty replica would, for the schema the answer
   * names (`#admitWrites`), and reads none. So does one whose holder's code is
   * of another version.
   */
  #askSchema() {
    if (this.#socketSynced || this.#host.holder() || !(this.pending.toSend().length || this.#host.lacksCode?.())) return;
    const n = ++this.#asked;
    if (!this.#send({ t: "sync", protocol: this.#speaks, schema: this.spec.schemaVersion, version: null, life: null, n })) return;
    this.#socketAsked = n;
    this.#askedSchema = true;
    this.#quiet = false;
    this.#socketSynced = true;
  }

  #otherSchema(schema: string) {
    this.#status = { ...this.#status, version: null };
    this.stop("schema-mismatch");
    this.#host.schemaMismatch(labelSchemaVersion(schema), this.spec.schemaVersion);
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
        if (this.#fits(first)) await this.#withReplica((holder, id) => this.#snapshot(holder, id, path, schema));
        continue;
      }
      const at = this.#inbox.findIndex((entry) => entry.item.t === "snapshot");
      const batch = this.#inbox.splice(0, at < 0 ? this.#inbox.length : at);
      const failed = await this.#drain(batch.filter((entry) => this.#fits(entry)).map((entry) => entry.item as ReplicaInboxItem));
      // What it gave back waits for the `sync` later: a replica that goes on failing isn't tried without a pause. With the replica or its holder gone, no `sync` waits and the answers settle without it.
      if (failed && this.#resyncTimer) return;
    }
  }

  /** Whether the replica can take an entry: rows sent before its last `sync` no longer fit it (**Asked again** above). Their notice still counts. */
  #fits({ item, asked }: InboxEntry): boolean {
    if (asked === undefined || asked === this.#asked) return true;
    if (item.t === "delta" && item.changed && !this.#handedOff) this.#noticeAlone(item);
    return false;
  }

  /** One batch of messages in one holder call: the rebase. True when the replica failed at it. */
  async #drain(batch: ReplicaInboxItem[]): Promise<boolean> {
    // Answers to writes no longer waiting change nothing.
    const items = batch.filter((item) => (item.t === "refused" || item.t === "answered" ? this.pending.has(item.id) : true));
    const answers = items.filter((item) => item.t === "refused" || item.t === "answered");
    if (items.length === 0) return false;
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (!holder || !replica || replica.generation !== holder.generation || this.#stopped || this.#closed) {
      // No replica: deltas are dropped (the next holder syncs again), and the tabs, which read from the object, hear of them.
      if (!this.#handedOff && !this.#stopped && !this.#closed) for (const item of items) if (item.t === "delta") this.#noticeAlone(item);
      // An answer settles when there is no holder; one that is opening the replica confirms it there.
      // A refusal is held until a replica can record it: told now, the write would still be in the file, and go out again should this hub end first.
      // Only where replicas are in memory is it told at once, to a tab that waits, and the next opening leaves the write out.
      const refused = answers.filter((item) => item.t === "refused");
      const waited = (id: string) => !this.#saves && this.#hasTabFor(id);
      this.#heldRefusals.push(...refused.filter((item) => !waited(item.id)));
      const heard = refused.filter((item) => waited(item.id));
      for (const item of heard) this.#leaveOut.add(item.id);
      this.#writes.settle(heard.map((item) => ({ id: item.id, ok: false as const, error: item.error })));
      if (!holder) {
        this.#confirm(answers.flatMap((item) => (item.t === "answered" ? [item.id] : [])));
        this.#settleAnswered();
      }
      return false;
    }
    let result: HolderDrainResult;
    try {
      result = await holder.call<HolderDrainResult>("drain", { id: replica.id, items } satisfies DrainArgs);
    } catch (error) {
      // The replica rolled back: deltas come again after `sync`, the object's answers don't, so they wait for the next turn.
      if (!this.#stopped && !this.#closed) this.#inbox.unshift(...answers.map((item) => ({ item })));
      await this.#failed(holder, replica.id, error);
      return true;
    }
    if (result.status !== "reset") this.#failures = 0;
    else this.#counters.resets++;
    if (result.status === "out-of-step") this.#counters.outOfStep++;
    // The first deltas on a socket after a drop: anything may have changed, at this version too (`#missedNotices`).
    const reconnected = this.#missedNotices && this.#socketSynced && items.some((item) => item.t === "delta");
    if (reconnected) this.#missedNotices = false;
    if (result.rows.length) this.#waitsForRows = true;
    else if (result.readable) this.#waitsForRows = false;
    this.#changed(
      result.tables,
      result.version,
      result.status === "reset" ? "catching-up" : result.deltas ? "current" : this.#status.phase,
      reconnected ? undefined : noticeOf(items),
      !reconnected && noticeHeldAtVersion(items),
      result.changedRows,
      result.readable,
    );
    this.#holds(result.scopes);
    if (result.status === "applied" && result.deltas) this.#mend();
    // The object answers `rows` only on a socket that has sent `sync`. Asked after a catch-up over HTTP, they
    // go with that `sync`: it names the saved version, which stays before the `visible` lists (replica.ts).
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
    this.#whole = result.status === "applied" && result.whole;
    if (!this.#whole) this.#clearWholeTimer();
    // Not at the first message that applies: an object that lists a row and then refuses to send it would be asked twice a second.
    else this.#wholeTimer ??= setTimeout(() => this.#syncBackoff.reset(), STEADY_SOCKET_MS);
    if (result.checked && this.#checked(result.checked)) return false;
    this.#askCheck();
    if (result.status === "applied") await this.#followUsed();
    else if (this.#host.holder() === holder) await this.#withReplica((now, id) => this.#sendSync(now, id));
    return false;
  }

  /** Takes the object's offer to compare the replica, once per offer, when no row is on its way. */
  #askCheck() {
    if (this.#checkOffered === null || !this.#whole) return;
    // Offered before the last `sync`: the replica went back since.
    const fresh = this.#checkOffered === this.#asked;
    this.#checkOffered = null;
    if (fresh) this.#send({ t: "check" });
  }

  /** Tells the tabs how the replica compared. One that differs is fetched whole: its version can't be trusted for the other tables either. True then. */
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
      this.#withReplica(async (holder, id) => {
        await holder.call<ReplicaState>("reset", { id });
        this.#holds([]);
        this.#changed([], null, "catching-up", undefined);
        await this.#sendSync(holder, id);
      }),
    );
    return true;
  }

  async #snapshot(holder: Holder, id: number, path: string, schema: string) {
    if (labelSchemaVersion(schema) !== this.spec.schemaVersion) {
      // The object's replicas are built by other code: empty this one rather than download what it can't hold.
      await holder.call<ReplicaState>("reset", { id });
      this.#holds([]);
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
        this.#holds([]);
        // A whole snapshot names nothing: anything may have changed.
        this.#changed(outcome.tables, outcome.version, "catching-up", undefined);
        return this.#sendSync(holder, id);
      case "schema-mismatch":
        return this.#otherSchema(outcome.schema);
      case "cut":
        this.#holds([]);
        this.#changed([], null, "catching-up", undefined);
        throw new Error(outcome.reason);
      case "refused":
        if (outcome.code === "forbidden") return this.#forbidden(this.#numbered ? this.#whichRan() : null);
        if (outcome.emptied) {
          this.#holds([]);
          this.#changed([], null, "catching-up", undefined);
        }
        if (outcome.code === "token_expired" || outcome.code === "unauthenticated") {
          await this.#host.token({ force: true });
        }
        return this.#resyncLater();
    }
  }

  async #syncError(code: string) {
    if (this.#stopped || this.#closed) return;
    if (code === "too_large") return this.stop("too-large");
    // A device newer than the object, during a deploy: it may speak the protocol before. It has sent nothing yet, so nothing of it is on its way.
    if (code === "unavailable" && this.#socketSynced && !this.#answered && this.#speaks === SYNC_PROTOCOL) {
      this.#speaks = SYNC_PROTOCOL - 1;
      this.#quiet = true;
      this.#socketSynced = false;
      await this.#withReplica((holder, id) => this.#sendSync(holder, id));
      return this.#askSchema();
    }
    this.#setPhase("retrying");
    this.#resyncLater();
  }

  /** The person has no access any more: the replica goes, and its waiting writes with it. */
  async #forbidden(asked: Promise<Map<string, boolean>> | null) {
    if (this.#stopped || this.#closed) return;
    this.#replica = null;
    this.#status = { ...this.#status, version: null };
    // Its refusals of the writes sent after `sync` are right behind: without them, those might have run.
    const [ran] = await Promise.all([asked ?? new Map<string, boolean>(), this.#lastWord()]);
    if (this.#stopped || this.#closed) return;
    // No replica takes these up any more: how they end is told with the others.
    for (const write of this.#handed.splice(0)) this.pending.add(write);
    for (const { id, now } of this.pending.all()) {
      if (this.pending.word(id)) continue;
      if (ran.get(id)) this.pending.answered(id, 0);
      else if (ran.has(id) && this.#hasReceipt(now)) this.pending.refused(id, NO_ACCESS);
    }
    this.#holds([]);
    this.#ends = [];
    this.stop("forbidden");
    // A frozen holder deletes it once it wakes, and the tabs don't wait for that.
    const gone = await this.#inTime(this.#host.wipeReplica(this.spec));
    // Not before: in a browser that closes first the replica is still there, and sends the writes should the person get access again.
    const ends = this.#ends;
    this.#ends = null;
    this.#tellEnds(ends, gone === true);
  }

  /**
   * Which of the waiting writes ran, as far as the object says: a person's receipts stay theirs without access.
   * What an earlier visit saved isn't enough. It has a write as never sent that went out while no tab could note it.
   */
  async #whichRan(): Promise<Map<string, boolean>> {
    const ran = new Map<string, boolean>();
    if (this.#speaks !== SYNC_PROTOCOL) return ran;
    this.#writes.stopSending();
    const asked = [...this.pending.ids().filter((id) => !this.pending.word(id)), ...this.#handed.map(({ id }) => id)];
    await Promise.all(asked.map(async (id) => {
      const answer = await this.#askRan(id, LAST_WORD_MS);
      if (answer) ran.set(id, answer.ran);
    }));
    return ran;
  }

  /** The waiting writes end with the person's access: a replica that opens after all doesn't send them. */
  #endAll() {
    const ends = this.#writes.end(NO_ACCESS);
    this.#forget(ends.map(({ write }) => write.id));
    // The replica's own list goes with it.
    const told = new Set(this.#late.map(({ id }) => id));
    this.#unsaved = [...this.#late, ...this.#unsaved.filter(({ id }) => !told.has(id)), ...this.#unsure.splice(0)];
    if (this.#ends) this.#ends.push(...ends);
    // One that opened too late for that: these are its own.
    else this.#tellEnds(ends, false);
  }

  /** `gone`: the replica is deleted. Else a later visit may send them, and no one can say that they are refused, whatever the object said. */
  #tellEnds(ends: readonly EndedWrite<Caller>[], gone: boolean) {
    const { untold } = this.#writes.tell(gone ? ends : ends.map(({ write, end }) => ({ write, end: end.outcome === "refused" ? { ...end, outcome: "unknown" } : end })));
    const link = this.#current;
    // A tab may have opened it anew meanwhile, or another link have its place.
    if (link !== this || this.#stopped !== "forbidden") return link.#unrecorded(untold);
    this.#unsaved = [...this.#unsaved, ...untold];
    if (!this.#closed) this.#setLate(this.#unsaved);
  }

  async #sendSync(holder: Holder, id: number) {
    const socket = this.#socket;
    if (!socket) return;
    // From here on, what the object sent before no longer fits the replica.
    const n = ++this.#asked;
    this.#following.clear();
    this.#dropping.clear();
    this.#whole = false;
    // An object that numbers nothing may still have rows on their way: ask it on a new socket, where they can't come.
    if (!this.#quiet && !this.#numbered) {
      this.#lost(socket, 1000);
      return socket.close(1000, "sync again");
    }
    this.#step("sync-asked");
    const message = await holder.call<SyncMessage>("syncMessage", { id });
    if (this.#host.holder() !== holder) return;
    if (this.#waitsForRows) {
      // No longer: it can be read again, and the phase may stay as it is.
      this.#waitsForRows = false;
      this.#host.notify({ t: "changed", object: this.key, tables: [], version: null, notice: [] });
    }
    if (this.#socket !== socket || !this.#send({ ...message, protocol: this.#speaks, n })) return;
    this.#socketAsked = n;
    this.#askedSchema = false;
    this.#quiet = false;
    this.#socketSynced = true;
    this.#counters.syncs++;
    this.#step("sync-sent");
    // A replica the request caught up stays current: the socket brings what came after.
    if (this.#status.phase !== "current") this.#setPhase("catching-up");
    // On a socket that has answered one before, they needn't wait for the answer to this one.
    await this.#followUsed();
  }

  /**
   * A returning replica's catch-up over HTTP while its socket opens
   * (a POST to the host's `catchUpUrl`, for the messages the socket's `sync`
   * would get): Cloudflare takes 0.55–1.2 s for a WebSocket upgrade about
   * half the time, and the browser opens one per IP at a time, while this
   * rides the page's connection. Only deltas
   * and `visible` lists are taken; anything else (a snapshot, an error, no
   * answer in `CATCH_UP_WAIT_MS`) leaves the catch-up to the socket. The
   * socket's `sync` then goes from the replica's saved version, which stays
   * before any `visible` list this brought, so the socket's catch-up asks
   * for those rows again (replica.ts).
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
      const n = ++this.#asked;
      const message = await holder.call<SyncMessage>("syncMessage", { id });
      this.#step("catch-up-asked");
      asked?.();
      const response = await fetcher(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...message, n }),
        signal: controller.signal,
      });
      if (!response.ok) return;
      answer = await response.json();
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
    if (this.#closed || this.#stopped || this.#host.holder() !== holder || this.#replica?.id !== id) return;
    if (!Array.isArray(answer) || answer.length === 0 || !answer.every((item: { t?: unknown } | null) => item?.t === "delta" || item?.t === "visible")) return;
    this.#step("catch-up-answer");
    await this.#drain(answer as ReplicaInboxItem[]);
  }

  /** Sends `sync` again after a delay, on the socket open then. */
  #resyncLater() {
    this.#clearWholeTimer();
    if (this.#resyncTimer || this.#stopped || this.#closed) return;
    this.#resyncTimer = setTimeout(() => {
      this.#resyncTimer = null;
      this.#enqueue(() => this.#withReplica((holder, id) => this.#sendSync(holder, id)));
      // The object's answers a failed replica gave back.
      if (this.#inbox.length) this.#queuePump();
    }, this.#syncBackoff.next());
  }

  /**
   * After an apply: tabs holding the object hear which tables changed and
   * what the object's commits wrote (`notice`, undefined for anything), then
   * the new status if it moved. A commit to tables the replica doesn't hold is
   * still heard, for reads that went to the object. The notice
   * carries the replica's version only when `heldAtVersion`: a read answered at
   * that version or later then holds what it names (`askOnNotices`).
   */
  #changed(tables: string[], version: number | null, phase: ReplicaPhase, notice: string[] | undefined, heldAtVersion = true, changedRows?: ChangedRows, readable = false) {
    const before = this.#status;
    const wasHandedOff = this.#handedOff;
    if (version !== null && this.#untold.length) {
      tables = [...new Set([...tables, ...this.#untold])];
      changedRows = undefined;
      this.#untold = [];
    }
    this.#timeCatchUp(phase);
    this.#status = { phase, version };
    this.#watchBehind();
    // With nothing changed, a tab whose query found the replica waiting for rows hears that it can ask again.
    if (tables.length || notice === undefined || notice.length || readable) {
      this.#host.notify({ t: "changed", object: this.key, tables, version: heldAtVersion ? version : null, ...(notice ? { notice } : {}), ...(changedRows ? { changedRows } : {}) });
    }
    if (!this.#handedOff && (wasHandedOff || before.phase !== phase || before.version !== version))
      this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  /**
   * Tells the tabs of a commit the replica doesn't show yet, without a version,
   * so reads that went to the object ask again. While stalled, as they come:
   * the replica applies them once the holder answers. And for one the replica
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

  /** Runs a write on a holder that may be frozen: `stalled` once the replica is marked so, while the call goes on. */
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

  /** What `run` gives, or null when it takes longer than a holder may. */
  async #inTime<T>(run: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), this.#host.stallMs ?? HOLDER_STALL_MS)));
    try {
      return await Promise.race([run, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** What a replica listed when it opened: saved writes to take up, and the ended ones no tab heard of. */
  #takeUp(opened: OpenedReplica<Caller>) {
    // Older holders answer without the lists.
    const writes = opened.writes ?? [];
    // Given up by the replica as too old, though how they ended is known here.
    const refused = (id: string) => this.pending.word(id)?.ok === false && this.#hasTabFor(id);
    for (const { id } of opened.ended ?? []) if (this.#ran.has(id) || refused(id) || (this.#leaveOut.has(id) && !this.pending.has(id))) this.#clearLater.add(id);
    if (this.#saves) this.#ran.clear();
    // Recorded as refused before the hub restarted, and sent again by a tab that hadn't heard: that word stands, or it might run now.
    for (const { id, outcome, error } of opened.ended ?? []) {
      if (outcome !== "refused" || !error || !this.pending.has(id) || this.pending.word(id)) continue;
      if (this.#writes.settle([{ id, ok: false, error }]).has(id)) this.#clearLater.add(id);
      this.#leaveOut.add(id);
    }
    // Ended here with no replica open, or sent another way by the tab that got no answer.
    const over = writes.filter((write) => this.#leaveOut.has(write.id) && !this.pending.has(write.id)).map((write) => write.id);
    if (this.#saves) this.#leaveOut.clear();
    const joined = this.#writes.adopt(over.length ? writes.filter((write) => !over.includes(write.id)) : writes);
    // Heard by a link before this one.
    this.#recallRefusals();
    this.#forget(over);
    // Taken while the replica was opening, after it was given the list: it has to know them to record a refusal.
    const listed = new Set(writes.map((write) => write.id));
    for (const id of listed) this.#unlisted.delete(id);
    if (opened.writes) for (const write of this.pending.all()) if (!listed.has(write.id)) void this.#listInReplica(write);
    // On a socket that takes writes already these follow. Otherwise they go with the others, in the replica's order.
    if (this.#admitted && (joined || !this.#writes.flushed)) void this.#writes.flush();
    // Seen by the person, or heard by a tab, while no replica was open.
    const cleared = [...this.#clearLater];
    void this.#clearEnded(cleared);
    const ended = (opened.ended ?? []).filter((outcome) => !cleared.includes(outcome.id));
    // Told before under another holder: as it was told, since the object may have been asked.
    const told = new Map(this.#late.map((outcome) => [outcome.id, outcome]));
    this.#unsure = ended.filter((outcome) => outcome.outcome === "unknown" && !told.has(outcome.id));
    this.#setLate([...ended.filter((outcome) => !this.#unsure.includes(outcome)).map((outcome) => told.get(outcome.id) ?? outcome), ...this.#unsaved]);
    if (this.#answered) void this.#askUnsure();
    // Those of writes that still wait for the object's word (`#takeable`) stay with them.
    const later = this.#heldRefusals.filter(({ id }) => this.#handed.some((write) => write.id === id));
    for (const item of this.#heldRefusals.splice(0, Infinity, ...later)) if (!later.includes(item)) this.#take(item);
    this.#host.quiet?.();
    // Handed on while it opened.
    this.#takeHanded();
  }

  #setLate(late: readonly LateOutcome[]) {
    if (late.length === 0 && this.#late.length === 0) return;
    this.#late = [...late];
    this.#host.notify({ t: "late", object: this.key, outcomes: this.#late });
  }

  /**
   * Takes writes off the replica's list, if one is open: their tabs heard they
   * ended. Without one, the next opening leaves them out. One the replica fails
   * at is tried again: nothing else would take its rows out.
   */
  #forget(ids: readonly string[], backoff = new Backoff({ random: this.#host.random })) {
    const holder = this.#host.holder();
    const replica = this.#replica;
    const later = () => {
      for (const id of ids) this.#leaveOut.add(id);
    };
    if (ids.length === 0) return;
    if (!this.#saves) later();
    if (!holder || !replica || replica.generation !== holder.generation) return later();
    void holder.call<string[]>("forget", { id: replica.id, ids: [...ids] } satisfies ForgetArgs).then(
      (tables) => {
        if (this.#saves) for (const id of ids) this.#leaveOut.delete(id);
        if (tables.length && !this.#closed && !this.#stopped) this.#host.notify({ t: "changed", object: this.key, tables, version: this.#status.version, notice: [] });
      },
      (error: unknown) => {
        later();
        if (isHolderGone(error)) return;
        setTimeout(() => {
          if (this.#replica === replica && !this.#closed && !this.#stopped) this.#forget(ids, backoff);
        }, backoff.next());
      },
    );
  }

  /** The replica forgets ended writes a tab has heard of, now or once it is open. */
  async #clearEnded(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const holder = this.#host.holder();
    const replica = this.#replica;
    const saves = this.#saves;
    // Listed until the saved replica has forgotten them: another may open meanwhile.
    for (const id of ids) this.#clearLater.add(id);
    if (!holder || !replica || replica.generation !== holder.generation) return;
    try {
      await holder.call("clearEnded", { id: replica.id, ids: [...ids] } satisfies ForgetArgs);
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

  /** Refusals no tab heard, of writes the replica couldn't list (its disk failed): told for as long as this hub lives. */
  #unrecorded(refused: readonly LateOutcome[]) {
    if (!refused.length) return;
    this.#unsaved = [...this.#unsaved, ...refused];
    this.#setLate([...this.#late, ...refused]);
  }

  /** A write its tab sent to the object instead ran in the replica after all: it is undone there. */
  async #undoLate(holder: Holder, id: number, write: string) {
    // Until it is undone, and for good if the replica closes first.
    this.#leaveOut.add(write);
    const backoff = new Backoff({ random: this.#host.random });
    for (let failed = true; failed; ) {
      failed = false;
      await this.#enqueue(() =>
        this.#withReplica(async (now, replica) => {
          if (now !== holder || replica !== id) return;
          const items: ReplicaInboxItem[] = [{ t: "refused", id: write, error: { code: "unavailable" } }];
          failed = true;
          const result = await holder.call<DrainResult>("drain", { id, items } satisfies DrainArgs);
          failed = false;
          this.#leaveOut.delete(write);
          // Its tab was told to send it another way.
          this.#clearEnded((result.ended ?? []).map((outcome) => outcome.id));
          this.#changed(result.tables, result.version, result.status === "reset" ? "catching-up" : this.#status.phase, [], false, result.changedRows);
          if (result.status === "reset") await this.#sendSync(holder, id);
        }),
      );
      // The object never hears of it, so nothing else would take its rows out of the replica.
      if (failed) await new Promise((resolve) => setTimeout(resolve, backoff.next()));
    }
  }

  /** A message failed to apply: the replica is missing what it carried until one applies again. */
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

  /** Tabs hear the replica is `stalled`, or no longer, and that anything may have changed: what waits for the holder, or what the object wrote unheard. */
  #handOff() {
    this.#host.notify({ t: "status", object: this.key, status: this.status });
    this.#host.notify({ t: "changed", object: this.key, tables: [], version: null });
  }

  /**
   * After the phase moved: in a phase that hears nothing from the object
   * (`BEHIND_PHASES`), the replica hands its reads to the object once
   * `BEHIND_READS_MS` pass online with the server there; any other phase
   * takes them back, and so does a server that goes. The caller tells the
   * tabs the new status.
   */
  #watchBehind() {
    if (!BEHIND_PHASES.has(this.#status.phase)) {
      if (this.#behindTimer) clearTimeout(this.#behindTimer);
      this.#behindTimer = null;
      this.#behind = this.#away = false;
      return;
    }
    if (this.#behindTimer || this.#closed || this.#stopped) return;
    const timer = setTimeout(() => void this.#lookBehind(timer), this.#behind ? BEHIND_LOOK_MS : (this.#host.behindMs ?? BEHIND_READS_MS));
    this.#behindTimer = timer;
  }

  /** The time is up: whether the object can be asked in the replica's place. Offline, or with no server there or one that can't answer, the replica is all there is. */
  async #lookBehind(timer: ReturnType<typeof setTimeout>) {
    const { online = deviceOnline, reachable } = this.#host;
    const there = !this.#tryLater && online() && (!reachable || (await reachable(this.spec).catch(() => false)));
    // The phase moved while it was asked, or the link closed.
    if (this.#behindTimer !== timer) return;
    this.#behindTimer = null;
    const back = there && this.#away;
    this.#away = !there;
    // Just back: a socket first, since the object's answers would lack the writes that wait here.
    if (back) {
      this.wake();
      return this.#watchBehind();
    }
    const wasHandedOff = this.#handedOff;
    this.#behind = there;
    if (this.#handedOff !== wasHandedOff) this.#handOff();
    this.#watchBehind();
  }

  // ---- Plumbing ---------------------------------------------------------------

  /** Runs `run` with the current holder and replica, or drops the work when there is none (the next holder syncs again). */
  async #withReplica(run: (holder: Holder, id: number) => Promise<void>) {
    const holder = this.#host.holder();
    const replica = this.#replica;
    if (!holder || !replica || replica.generation !== holder.generation || this.#stopped || this.#closed) return;
    try {
      await run(holder, replica.id);
    } catch (error) {
      await this.#failed(holder, replica.id, error);
    }
  }

  /** A holder call failed: open the replica again if it closed, else count it, empty the replica after three, and sync again later. */
  async #failed(holder: Holder, id: number, error: unknown) {
    if (this.#closed || this.#host.holder() !== holder || isHolderGone(error)) return;
    if (error instanceof Error && error.name === "ReplicaGoneError") {
      // Closed under the link (a wipe elsewhere): open it again.
      this.#replica = null;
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
      await holder.call("reset", { id }).then(
        () => this.#holds([]),
        () => undefined,
      );
    }
    this.#resyncLater();
  }

  /** Tells the tabs each step once per socket, for traces (`step` messages). */
  #step(step: ReplicaStep) {
    if (this.#stepped.has(step)) return;
    this.#stepped.add(step);
    this.#host.notify({ t: "step", object: this.key, step, at: performance.timeOrigin + performance.now() });
  }

  #enqueue(run: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(() => this.#watched(run)).catch((error: unknown) => this.#problem(error));
    return this.#queue;
  }

  /** Runs a holder call or a turn of the queue, marking the replica stalled while it takes longer than `HOLDER_STALL_MS`. */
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

  /** Notes how long the replica took to become current, for diagnostics. */
  #timeCatchUp(phase: ReplicaPhase) {
    if (phase === "connecting" || phase === "catching-up") this.#behindSince ??= { at: Date.now(), snapshots: this.#counters.snapshots };
    else {
      if (phase === "current" && this.#behindSince)
        this.#caughtUp = { at: Date.now(), ms: Date.now() - this.#behindSince.at, by: this.#counters.snapshots > this.#behindSince.snapshots ? "snapshot" : "changes" };
      this.#behindSince = null;
    }
  }

  #setPhase(phase: ReplicaPhase) {
    if (this.#status.phase === phase) return;
    this.#timeCatchUp(phase);
    this.#status = { ...this.#status, phase };
    this.#watchBehind();
    if (!this.#handedOff) this.#host.notify({ t: "status", object: this.key, status: this.#status });
  }

  /** The replica and the hub keep who the session's token names, to go on as them while none can be had. */
  #remember() {
    const last = this.#host.lastCaller?.();
    if (!last) return;
    this.pending.madeBy((this.#caller = last.caller as Caller));
    const holder = this.#host.holder();
    const replica = this.#replica;
    if ((!this.#saves && !this.pending.size) || !holder || !replica || replica.generation !== holder.generation) return;
    void holder.call<string[] | undefined>("remember", { id: replica.id, ...last } satisfies RememberArgs).then(
      // Older holders answer nothing.
      (tables) => {
        if (tables?.length && this.#replica === replica) this.#host.notify({ t: "changed", object: this.key, tables, version: this.#status.version, notice: [] });
      },
      () => undefined,
    );
  }

  /** The socket went: no one answers what was asked on it. */
  #dropAsks() {
    this.#numbered = this.#admitted = this.#answered = false;
    for (const id of [...this.#asks.keys()]) this.#answerAsks(id, null);
    this.#onWord?.();
  }

  #closeSocket(code: number, reason: string) {
    const socket = this.#socket;
    this.#socket = null;
    this.#dropAsks();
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
    for (const timer of [this.#retryTimer, this.#resyncTimer, this.#idleTimer, this.#behindTimer, this.#tidyTimer, this.#readTimer]) if (timer) clearTimeout(timer);
    this.#retryTimer = this.#resyncTimer = this.#idleTimer = this.#behindTimer = this.#tidyTimer = this.#readTimer = null;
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
 * Whether a read answered at the replica's version holds everything a batch's
 * notice names. Not when a delta names a change without moving the version
 * (`from` = `to`): a commit that wrote only tables without a visibility rule
 * (a background job's progress, say) leaves the object's
 * version as it was, as presence and relay notices do, so an answer read
 * before it carries the same version.
 */
function noticeHeldAtVersion(items: readonly ReplicaInboxItem[]): boolean {
  return !items.some((item) => item.t === "delta" && Array.isArray(item.changed) && item.changed.length > 0 && item.to === item.from);
}

/**
 * What the object's commits in a batch wrote, from its deltas' `changed`
 *. A commit's pass names it on its last delta, and a change
 * outside a commit (who is present, a relay source) comes as an empty delta
 * at the replica's version naming it alone. A delta that moves the version
 * without `changed` is a catch-up (after `sync`, a `rows` answer, the HTTP
 * catch-up) or an object of an older build: undefined, for anything. Further
 * rows of a version and a `visible` list add nothing.
 */
function noticeOf(items: readonly ReplicaInboxItem[]): string[] | undefined {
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
