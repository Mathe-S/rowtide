import type { CopyMigrations, CopyObject, Json, NotLocalReason, WireError } from "../core/index.js";
import type { CheckMismatch } from "./device-copy.js";
import type { LateOutcome } from "./saved-writes.js";

/** Where a copy lives: `saved` in the private file system (or memory where refused), `memory` never saved. */
export type CopyMode = "saved" | "memory";

/** An object a tab wants a copy of: what the shared device entry gives. */
export type DeviceObjectSpec = CopyObject & {
  /** The device code's `syncSchemaVersion` for this object. */
  schemaVersion: string;
  migrations: CopyMigrations;
  /** The device code's instant mutations (`CopyRunner.instant`): a tab runs these in the copy first. */
  instant?: readonly string[];
};

/** Where an object's copy stands, as tabs see it. */
export type CopyPhase =
  /** No tab of this build holds the copies: one is starting, or a tab of another build holds them. */
  | "waiting"
  /** The holder is opening the copy, or the socket is opening. */
  | "connecting"
  /** `sync` was sent: a snapshot download or a catch-up is under way. */
  | "catching-up"
  /** Caught up; deltas arrive as the object commits. */
  | "current"
  /**
   * The socket dropped, or the object asked to try later: reads continue
   * from the copy, offline or for `BEHIND_READS_MS` online, then it reads
   * as `stalled`.
   */
  | "retrying"
  /**
   * The holder hasn't answered the link for a while (a tab frozen in the
   * background), or the copy has heard nothing from the object for a while
   * online: the copy may be behind without knowing it, so reads go to the
   * object until the holder answers and a socket syncs again.
   */
  | "stalled"
  /** Stopped: the person has no access (the copy was deleted). */
  | "forbidden"
  /** Stopped: the object's schema isn't this code's (the copy was emptied). */
  | "schema-mismatch"
  /** Stopped: the object couldn't send the copy a message, twice; tried again after ten minutes. */
  | "too-large"
  /** Stopped: the object refuses this code (`reload`). */
  | "reload"
  /** Stopped: signed out, or another person signed in (the person's copies were deleted). */
  | "signed-out";

export type CopyStatus = {
  phase: CopyPhase;
  /** The version the copy's rows show, or null before its first snapshot. */
  version: number | null;
};

/**
 * A query's answer from the person's copy, or why it must go to
 * the object. `version` is the copy's version the answer shows; `tables`
 * are the tables it read, so a change to one of them reruns it. `opening`, in
 * a watched query's answers, counts the times the tab's copies were opened
 * anew, and is missing before the first: versions compare only within one,
 * since the version a copy opens at trails the rows in its file.
 */
export type CopyAnswer =
  | { local: true; value: Json; tables: string[]; version: number; opening?: number }
  | { local: true; error: WireError; tables: string[]; version: number; opening?: number }
  | { local: false; reason: NotLocalReason };

/** Why an instant write isn't run in the copy: the tab sends it as a confirmed write instead. */
export type WriteNotLocalReason =
  | Exclude<NotLocalReason, "history">
  /**
   * The socket is down and the drop limits have passed: the connection is
   * lost. In a saved copy, the host's count (`savedWrites.maxWaiting`, 1,000
   * by default); in memory, 200 waiting writes, or two minutes since the
   * first unsent one.
   */
  | "lost"
  /** Larger than a write may be (`HubApp.maxWriteBytes`): it would never get through on the socket. */
  | "too-large";

/**
 * The hub's answer to a tab's instant write: run in the copy
 * (with the `now` it ran with, which the tab keeps to send it again to a
 * restarted hub), refused there, or not run.
 */
export type WriteAnswer = { local: true; value: Json; now: number } | { local: true; error: WireError } | { local: false; reason: WriteNotLocalReason };

/** A write as a tab hands it over: the ID is the tab's (`crypto.randomUUID`), `now` the hub's unless sent again. */
export type TabWrite = { id: string; method: string; args: Json };

/** The holder's `query` operation: one client query over one open copy, as the person. */
export type CopyQueryArgs<Caller> = { id: number; method: string; args: Json; caller: Caller | null };

/** The hub's state, as each tab sees it. */
export type HubState = {
  /** A holder is attached: copies can open. */
  holder: boolean;
  /** Whether the holder saves copies (false in memory mode and where the file system is refused). */
  saved: boolean;
  /** Why a `saved` session holds its copies in memory, or null. */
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
  | { t: "close"; object: CopyObject }
  /** The answer to `token?`: null when signed out; `error` when the request failed (not signed out). */
  | { t: "token"; id: number; token: string | null; error?: string }
  /** This tab took the holder lock: the port (transferred with it) reaches its SQLite worker. */
  | { t: "holder"; generation: string }
  /** This tab is giving the copies up (it stops syncing); it closes its worker after `holder-released`. */
  | { t: "holder-release"; generation: string }
  /** A tab of another build waits for the copies: the hub lets this holder go once no write waits, answered with `holder-yielded`. */
  | { t: "holder-yield"; generation: string }
  | { t: "call"; id: number; op: "inspect"; object: CopyObject }
  /** Runs a client query over the copy as the hub's token's person; answered with a `CopyAnswer`. */
  | { t: "call"; id: number; op: "query"; object: CopyObject; method: string; args: Json }
  /** Runs an instant write in the copy and sends it to the object; answered with a `WriteAnswer`, then `settled` once the object decided. */
  | { t: "call"; id: number; op: "write"; object: CopyObject; write: TabWrite }
  /** A write this tab made that a restarted hub doesn't know: kept and sent under its first ID and `now`. */
  | { t: "resend"; object: CopyObject; write: TabWrite & { now: number } }
  /** Writes this tab asked for and got no answer to (the hub went): the tab sends them another way, so a copy that saved one drops it. */
  | { t: "forget"; object: CopyObject; ids: string[] }
  /** The person has seen these ended writes (`late`): the copy forgets them. */
  | { t: "late-clear"; object: CopyObject; ids: string[] }
  /** Deletes the person's copies now (sign-out). Answered with `signed-out`. */
  | { t: "sign-out"; id: number; person: string }
  /** The tab is looked at again, or the network is back: connections are tried or asked now, not at the next timer. */
  | { t: "wake" }
  | { t: "bye" }
  /**
   * The tab's own client wants a socket to an object it has open: a channel
   * on the object's link (`SocketChannels`), answered with `live-opened`
   * once the link's socket is open, or `live-closed` when the hub can't carry it.
   */
  | { t: "live-open"; channel: number; object: CopyObject }
  /** What the tab's client sent on the channel, as it would on a socket. */
  | { t: "live-send"; channel: number; data: string }
  /** The tab's client closed the channel. */
  | { t: "live-close"; channel: number }
  /** Harness only (the hub's `testHooks`): adds a pending write without sending it. */
  | { t: "test:pending"; object: CopyObject; id: string }
  /** Harness only: the hub's tabs, links and holder, answered as `answer`. */
  | { t: "test:dump"; id: number };

export type CopyStep = "token" | "copy-opened" | "catch-up-asked" | "catch-up-answer" | "snapshot" | "socket-open" | "sync-asked" | "sync-sent" | "answer";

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
  | { t: "status"; object: string; status: CopyStatus }
  /**
   * The copy committed: `tables` are its tables whose rows changed, for its
   * queries; `notice` names what the object's commits wrote (the deltas'
   * `changed`), for reads that went to the object. `notice` is
   * absent when anything may have changed (a snapshot, a delta from an
   * object of an older build), and empty when the object wrote nothing (a
   * write run in the copy alone, rows asked for).
   */
  | { t: "changed"; object: string; tables: string[]; version: number | null; notice?: string[] }
  /** To the tab that made it: a delta confirmed the write, or the object refused it (the copy has undone it then). */
  | { t: "settled"; object: string; id: string; ok: true }
  | { t: "settled"; object: string; id: string; ok: false; error: WireError }
  /** Every write of the object's copy that ended without being applied and that no tab heard of: the whole list, on each change. */
  | { t: "late"; object: string; outcomes: LateOutcome[] }
  /** The object's writes waiting for it, and whether they are past the drop limits. */
  | { t: "writes"; object: string; pending: number; lost: boolean }
  /** The object refuses this code: the app asks the person to reload. */
  | { t: "reload" }
  /** Copies of these people were deleted: forget them in the sign-out record. */
  | { t: "wiped"; persons: string[] }
  | { t: "holder-released"; generation: string }
  /** The hub let the holder go as asked (`holder-yield`): that tab closes its worker and lets the lock go, and the hub's other tabs wait for it again behind the asking build's. */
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
  /** The copy was compared with the object's rows at `version`; no mismatch means every table held the same. */
  | { t: "checked"; object: string; version: number; mismatches: CheckMismatch[] }
  | { t: "problem"; object: string; message: string } | { t: "step"; object: string; step: CopyStep; at: number };

/** What a tab can read about a copy for diagnostics and tests. */
export type CopyInspection = {
  label: string | null;
  version: number | null;
  savedVersion: number | null;
  /** Rows per table. */
  tables: Record<string, number>;
  /** Instant writes whose effects the copy shows (its undo log), oldest first. */
  writes: string[];
  /** The hub's side: its socket for this object, the holder that opened the copy, and the pending writes it keeps. */
  link: LinkInspection;
};

export type LinkCounters = {
  /** `sync`s sent, and how many of them because a message didn't follow on from the copy. */
  syncs: number;
  outOfStep: number;
  /** Snapshots applied, and copies emptied for one because their rows couldn't be trusted. */
  snapshots: number;
  resets: number;
  /** Messages the copy failed to apply. */
  failures: number;
  checks: number;
  mismatches: number;
};

export type LinkInspection = {
  /** Sockets the hub opened for this object so far; the same number before and after a hand-over means the socket stayed. */
  sockets: number;
  socketOpen: boolean;
  /** Which holder opened the copy (each new holder counts up). */
  holderGeneration: number | null;
  /** IDs of writes waiting for the object, in order; kept across hand-overs. */
  pending: string[];
  /** Past the drop limits: new writes go to the object as confirmed writes. */
  lost: boolean;
  /** What happened to the copy since the hub started; missing from an older hub. */
  counters?: LinkCounters;
};
