import type { ReplicaMigrations, ReplicaObject, Json, NotLocalReason, RowsRead, SyncErrorCode, WireError, WriteOutcome } from "../core/index.js";
import type { CheckMismatch } from "./replica.js";
import type { ChangedRows, ReplicaPoint, TableRows } from "./row-changes.js";
import type { LateOutcome } from "./saved-writes.js";

/** Where a replica lives: `saved` in the private file system (or memory where refused), `memory` never saved. */
export type ReplicaMode = "saved" | "memory";

/** An object a tab wants a replica of: what the shared device entry gives. */
export type DeviceObjectSpec = ReplicaObject & {
  /** The device code's `syncSchemaVersion` for this object. */
  schemaVersion: string;
  migrations: ReplicaMigrations;
  /** The device code's instant mutations (`ReplicaRunner.instant`): a tab runs these in the replica first. */
  instant?: readonly string[];
};

/** Where an object's replica stands, as tabs see it. */
export type ReplicaPhase =
  /** No tab of this build holds the replicas: one is starting, or a tab of another build holds them, or has this object's in the schema version of its own code. */
  | "waiting"
  /** The holder is opening the replica, or the socket is opening. */
  | "connecting"
  /** `sync` was sent: a snapshot download or a catch-up is under way. */
  | "catching-up"
  /** Caught up; deltas arrive as the object commits. */
  | "current"
  /**
   * The socket dropped, or the object asked to try later: reads continue
   * from the replica, offline and while the server can't be reached
   * (`HubApp.reachable`), or for `BEHIND_READS_MS`, then it reads as
   * `stalled`.
   */
  | "retrying"
  /**
   * The holder hasn't answered the link for a while (a tab frozen in the
   * background), or the replica has heard nothing from the object for a while
   * online: the replica may be behind without knowing it, so reads go to the
   * object until the holder answers and a socket syncs again.
   */
  | "stalled"
  /** Stopped: the person has no access (the replica was deleted). */
  | "forbidden"
  /** Stopped: the object's schema isn't this code's (the replica was emptied). */
  | "schema-mismatch"
  /** Stopped: the object couldn't send the replica a message, twice; tried again after ten minutes. */
  | "too-large"
  /** Stopped: the object refuses this code, or has more migrations than it knows (`reload`). */
  | "reload"
  /** Stopped: signed out, or another person signed in (the person's replicas were deleted). */
  | "signed-out";

export type ReplicaStatus = {
  phase: ReplicaPhase;
  /** The version the replica's rows show, or null before its first snapshot. */
  version: number | null;
};

/**
 * A query's answer from the person's replica, or why it must go to
 * the object. `version` is the replica's version the answer shows; `tables`
 * are the tables it read, so a change to one of them reruns it, but for one
 * to other rows than it looked for (`rows`). `point` says which changes it
 * was read after. Both are missing from a holder of an older build.
 */
export type ReplicaAnswer =
  | { local: true; value: Json; tables: string[]; version: number; rows?: RowsRead; point?: ReplicaPoint }
  | { local: true; error: WireError; tables: string[]; version: number; rows?: RowsRead; point?: ReplicaPoint }
  | { local: false; reason: NotLocalReason };

/** Why an instant write isn't run in the replica: the tab sends it as a confirmed write instead. */
export type WriteNotLocalReason =
  | Exclude<NotLocalReason, "history">
  /**
   * The socket is down and the drop limits have passed: the connection is
   * lost. In a saved replica, the host's count (`savedWrites.maxWaiting`, 1,000
   * by default); in memory, 200 waiting writes, or two minutes since the
   * first unsent one.
   */
  | "lost"
  /** Larger than a write may be (`HubApp.maxWriteBytes`): it would never get through on the socket. */
  | "too-large";

/**
 * The hub's answer to a tab's instant write: run in the replica
 * (with the `now` it ran with, which the tab keeps to send it again to a
 * restarted hub), refused there, or not run.
 */
export type WriteAnswer = { local: true; value: Json; now: number; life?: string } | { local: true; error: WireError } | { local: false; reason: WriteNotLocalReason };

/** A write as a tab hands it over: the ID is the tab's (`crypto.randomUUID`), `now` the hub's unless sent again. */
export type TabWrite = { id: string; method: string; args: Json };

/** A write that ran in the replica: a tab keeps it to hand it to a restarted hub (`life`: the object's, of the replica it ran in). */
export type MadeWrite = TabWrite & { now: number; life?: string };

/** An instant write that waits for the object, for a list of them. */
export type WaitingWrite = {
  id: string;
  method: string;
  args: Json;
  /** The `now` it ran with: the object's time, as the device knew it. */
  madeAt: number;
  /** Whether it may have been sent: until then it can be cancelled. */
  sent: boolean;
};

/**
 * One part of an object's rows, as a tab that uses it sees it. `ready`: the
 * replica holds it. `refused`: the object doesn't give it, and why:
 * `invalid_args` for a scope or arguments it doesn't know, `too_large` when
 * the device uses as many as it may hold already.
 */
export type ScopeState = { ready: boolean; refused: SyncErrorCode | null };

/** The holder's `query` operation: one client query over one open replica, as the person. */
export type ReplicaQueryArgs<Caller> = { id: number; method: string; args: Json; caller: Caller | null };

/** The tables a page reads whole: for each, the point its rows stand at (null for none yet) and the parts (`scopeKey`) it is about, of a table sent in parts. */
export type RowsAsked = { [table: string]: { since: ReplicaPoint | null; needs: string[] } };

/** The rows of each table asked for, all at one version, or why it isn't given. */
export type RowsAnswer = { local: true; version: number; point: ReplicaPoint; tables: { [table: string]: TableRows | { reason: NotLocalReason } } } | { local: false; reason: NotLocalReason };

/** The hub's state, as each tab sees it. */
export type HubState = {
  /** A holder is attached: replicas can open. */
  holder: boolean;
  /** Whether the holder saves replicas (false in memory mode and where the file system is refused). */
  saved: boolean;
  /** Why a `saved` session holds its replicas in memory, or null. */
  fallback: string | null;
  /**
   * This tab's session ended: signed out, replaced by another person's tab,
   * this code is too old for an object (`reload`), or the hub speaks another
   * transport version than this tab (`other-build`: the tab keeps live
   * queries until it reloads).
   */
  ended: null | "signed-out" | "replaced" | "reload" | "other-build";
  /**
   * How many of this person's tabs talk to the hub, this one included: the
   * leave warning shows only in the last.
   * Missing from an older hub: tabs then warn as before.
   */
  tabs?: number;
};

/** A browser's local session selection. It cannot authorize access to a resource. */
export type SessionHint = { person: string; viewAs: boolean };

export type TabMessage =
  | ({ t: "hello"; v: number; tab: string; wipes: string[] } & SessionHint)
  | { t: "open"; object: DeviceObjectSpec }
  | { t: "close"; object: ReplicaObject }
  /** Every part of the object's rows this tab uses now (`scopeKey`), on each change. */
  | { t: "scopes"; object: ReplicaObject; used: string[] }
  /** The answer to `token?`: null when signed out; `error` when the request failed (not signed out). */
  | { t: "token"; id: number; token: string | null; error?: string }
  /** This tab took the holder lock: the port (transferred with it) reaches its SQLite worker. */
  | { t: "holder"; generation: string }
  /** This tab is giving the replicas up (it stops syncing); it closes its worker after `holder-released`. */
  | { t: "holder-release"; generation: string }
  /**
   * Whether this tab can hold the replicas: it waits for the holder lock, or
   * has it. False once its SQLite worker failed to start. The hub gives the
   * replicas to a tab that can when their schema version needs its build's code.
   */
  | { t: "holder-wait"; waits: boolean }
  /** A tab of another build waits for the replicas: the hub lets this holder go once no write waits, answered with `holder-yielded`. */
  | { t: "holder-yield"; generation: string }
  | { t: "call"; id: number; op: "inspect"; object: ReplicaObject }
  /** Runs a client query over the replica as the hub's token's person; answered with a `ReplicaAnswer`. */
  | { t: "call"; id: number; op: "query"; object: ReplicaObject; method: string; args: Json }
  /** Reads whole tables of the replica, or what changed in them; answered with a `RowsAnswer`. */
  | { t: "call"; id: number; op: "rows"; object: ReplicaObject; tables: RowsAsked }
  /** Runs an instant write in the replica and sends it to the object; answered with a `WriteAnswer`, then `settled` once the object decided. */
  | { t: "call"; id: number; op: "write"; object: ReplicaObject; write: TabWrite }
  /** The object's waiting writes, oldest first; answered with `WaitingWrite[]`. */
  | { t: "call"; id: number; op: "waiting"; object: ReplicaObject }
  /** Drops a write that was never sent; answered with whether it did. */
  | { t: "call"; id: number; op: "cancel"; object: ReplicaObject; write: string }
  /** Asks the object whether a mutation ran; answered with `{ ran }`, or null when it can't be asked now. */
  | { t: "call"; id: number; op: "outcome"; object: ReplicaObject; write: string }
  /** A write this tab made that a restarted hub doesn't know: kept and sent under its first ID and `now`. With the object's spec when the tab has closed it. */
  | { t: "resend"; object: ReplicaObject | DeviceObjectSpec; write: MadeWrite }
  /** Writes this tab asked for and got no answer to (the hub went): the tab sends them another way, so a replica that saved one drops it. */
  | { t: "forget"; object: ReplicaObject; ids: string[] }
  /** The person has seen these ended writes (`late`): the replica forgets them. */
  | { t: "late-clear"; object: ReplicaObject; ids: string[] }
  /** Deletes the person's replicas now (sign-out). Answered with `signed-out`. */
  | { t: "sign-out"; id: number; person: string }
  /** The tab is looked at again, or the network is back: connections are tried or asked now, not at the next timer. */
  | { t: "wake" }
  | { t: "bye" }
  /**
   * The tab's own client wants a socket to an object it has open: a channel
   * on the object's link (`SocketChannels`), answered with `live-opened`
   * once the link's socket is open, or `live-closed` when the hub can't carry it.
   */
  | { t: "live-open"; channel: number; object: ReplicaObject }
  /** What the tab's client sent on the channel, as it would on a socket. */
  | { t: "live-send"; channel: number; data: string }
  /** The tab's client closed the channel. */
  | { t: "live-close"; channel: number }
  /** Harness only (the hub's `testHooks`): adds a pending write without sending it. */
  | { t: "test:pending"; object: ReplicaObject; id: string }
  /** Harness only: the hub's tabs, links and holder, answered as `answer`. */
  | { t: "test:dump"; id: number };

export type ReplicaStep = "token" | "replica-opened" | "catch-up-asked" | "catch-up-answer" | "snapshot" | "socket-open" | "sync-asked" | "sync-sent" | "answer";

export type HubMessage =
  /**
   * Sent on every new port. A tab that already said hello to a hub says it
   * again, with its opens and, if it holds, a new port to its SQLite worker:
   * WebKit restarts a shared worker whose hosting page closed and connects the
   * other pages' ports to the new one, which knows nothing.
   */
  | { t: "hello?" }
  /** The Web Lock the hub's shared worker holds for its life: a tab granted it knows the worker died. */
  | { t: "hub"; lock: string }
  | { t: "token?"; id: number; forceRefresh: boolean }
  | { t: "state"; state: HubState }
  | { t: "status"; object: string; status: ReplicaStatus }
  /**
   * The replica committed: `tables` are its tables whose rows changed, for its
   * queries; `notice` names what the object's commits wrote (the deltas'
   * `changed`), for reads that went to the object. `notice` is
   * absent when anything may have changed (a snapshot, a delta from an
   * object of an older build), and empty when the object wrote nothing (a
   * write run in the replica alone, rows asked for). `changedRows` says which
   * rows of `tables`, when the holder knows.
   */
  | { t: "changed"; object: string; tables: string[]; version: number | null; notice?: string[]; changedRows?: ChangedRows }
  /** The parts of the object's rows the replica holds (`scopeKey`), and those in use that the object doesn't give: all of them, on each change. */
  | { t: "scopes"; object: string; held: string[]; refused: [key: string, code: SyncErrorCode][] }
  /** To the tab that made it: how the write ended for it. */
  | ({ t: "settled"; object: string; id: string } & WriteOutcome)
  /** Every write of the object's replica that ended without being confirmed and that no tab heard of: the whole list, on each change. */
  | { t: "late"; object: string; outcomes: LateOutcome[] }
  /** The object's writes waiting for it, and whether they are past the drop limits. */
  | { t: "writes"; object: string; pending: number; lost: boolean }
  /** The object refuses this tab's code, or has more migrations than it knows: the app asks the person to reload. */
  | { t: "reload" }
  /** Replicas of these people were deleted: forget them in the sign-out record. */
  | { t: "wiped"; persons: string[] }
  | { t: "holder-released"; generation: string }
  /**
   * The hub let the holder go, as asked (`holder-yield`) or because a tab of
   * its own has the code the replicas need now: the holding tab closes its
   * worker and lets the lock go, and every tab that hears this waits for the
   * lock again behind the build that gets it.
   */
  | { t: "holder-yielded"; generation: string }
  | { t: "answer"; id: number; value?: unknown; error?: string }
  | { t: "signed-out"; id: number; wiped: boolean }
  /** A channel on a link's socket is open: the tab's client may send. */
  | { t: "live-opened"; channel: number }
  /** What the object sent the channel's client. */
  | { t: "live-message"; channel: number; data: string }
  /** The channel closed (the socket dropped with `code`, or the hub can't carry it); before `live-opened`, the tab opens its own socket. */
  | { t: "live-closed"; channel: number; code: number; reason: string }
  | SyncDiagnostic;

/** Application-sanitized status events. Keep row data and credentials out of the message. */
export type SyncDiagnostic =
  /** The replica was compared with the object's rows at `version`; no mismatch means every table held the same. */
  | { t: "checked"; object: string; version: number; mismatches: CheckMismatch[] }
  | { t: "problem"; object: string; message: string } | { t: "step"; object: string; step: ReplicaStep; at: number };

/** What a tab can read about a replica for diagnostics and tests. */
export type ReplicaInspection = {
  label: string | null;
  version: number | null;
  savedVersion: number | null;
  /** The parts it holds of the tables the object sends in parts (`scopeKey`). */
  scopes: string[];
  /** Rows per table. */
  tables: Record<string, number>;
  /** The size of its file, or of its memory; missing from a holder of an older build. */
  bytes?: number;
  /** Instant writes whose effects the replica shows (its undo log), oldest first. */
  writes: string[];
  /** The hub's side: its socket for this object, the holder that opened the replica, and the pending writes it keeps. */
  link: LinkInspection;
};

export type LinkCounters = {
  /** `sync`s sent, and how many of them because a message didn't follow on from the replica. */
  syncs: number;
  outOfStep: number;
  /** Snapshots applied, and replicas emptied for one because their rows couldn't be trusted. */
  snapshots: number;
  resets: number;
  /** Messages the replica failed to apply. */
  failures: number;
  checks: number;
  mismatches: number;
};

/**
 * The last time the replica became current after it wasn't: when (`at`, ms
 * since the epoch), how long it had been connecting and catching up, and
 * whether a whole snapshot came or only what had changed.
 */
export type CaughtUp = { at: number; ms: number; by: "changes" | "snapshot" };

export type LinkInspection = {
  /** Sockets the hub opened for this object so far; the same number before and after a hand-over means the socket stayed. */
  sockets: number;
  socketOpen: boolean;
  /** Which holder opened the replica (each new holder counts up). */
  holderGeneration: number | null;
  /** IDs of writes waiting for the object, in order; kept across hand-overs. */
  pending: string[];
  /** Past the drop limits: new writes go to the object as confirmed writes. */
  lost: boolean;
  /** What happened to the replica since the hub started; missing from an older hub. */
  counters?: LinkCounters;
  /** Null until it has; missing from an older hub. */
  caughtUp?: CaughtUp | null;
};
