import type { CopyWrite, Json, WireError, WriteSettled } from "../core/index.js";
import type { HubMessage, TabWrite } from "./messages.js";
import { PendingWrites, type PendingWrite } from "./pending-writes.js";

/**
 * One object's instant writes on their way to the object: what a link keeps
 * after a write ran in its copy, until the object settles it. The link runs writes in the copy and owns the socket; this
 * decides when a write goes out, and tells the tabs how writes end.
 *
 * - **Clock.** A write's `now` is the device's clock corrected by the offset
 *   learned from `authOk`, which the link asks for with `auth` on each new
 *   socket.
 * - **Sending.** A write goes out as `mut` at once when every older one has
 *   gone out on the current socket; otherwise it waits. A new socket gets,
 *   once the object has answered `sync` and isn't of an older release than
 *   this code, every pending write again under its first ID, in order (the
 *   object runs a repeat once), before any newer one; not one it already
 *   refused.
 * - **Settling.** A delta's `applied`, or the object's answer once the copy
 *   reaches its version, confirms a write; an `error` with its ID refuses
 *   it, and the copy's rebase undoes it. The tab that made it hears
 *   `settled`, and every tab of the object hears how many still wait
 *   (`writes`, for the leave warning and the lost-connection state).
 * - **Drop limits.** Past 200 waiting writes while the
 *   socket is down, or two minutes since the first one that couldn't go
 *   out, the link is `lost`: new writes go to the object as confirmed
 *   writes, and waiting ones still go on reconnect, after which `lost`
 *   clears. A copy that saves its writes (`saved-writes.ts`) has no time
 *   limit, and its count is the host's (`DEFAULT_SAVED_WAITING_WRITES`).
 *   Which limits hold is known once a copy opens: the link then says so
 *   (`limitsChanged`).
 * - **Stop or close.** Waiting writes end with an `error` for their tabs.
 *   Those a tab heard of are taken off the copy's saved list; the rest
 *   stay saved and go again the next time the copy opens.
 */

/** Instant writes that may wait while the socket is down... */
export const MAX_WAITING_WRITES = 200;
/** ...and for how long after the first unsent one. */
export const MAX_WAITING_MS = 2 * 60_000;

/** How many writes may wait in a copy that saves them, unless the host says otherwise. */
export const DEFAULT_SAVED_WAITING_WRITES = 1_000;

/** How large a write's message may be, unless the host says otherwise. */
export const DEFAULT_MAX_WRITE_BYTES = 512 * 1024;

export type WriteLimits = { writes: number; ms: number };

/** A write as the object receives it: the same ID and `now` on every send. */
export type MutMessage = { t: "mut"; id: string; method: string; args: Json; now: number };

/** What a link tells tabs about its writes. */
export type WritesMessage = Extract<HubMessage, { t: "settled" | "writes" }>;

/** What the link gives its writes. */
export type LinkWritesHost = {
  /** Sends on the link's current socket; false without one or when sending failed. */
  send(message: MutMessage): boolean;
  socketOpen(): boolean;
  /** Sends to every tab that has the object open. */
  notify(message: WritesMessage): void;
  /** Sends to one tab; false when it is no longer there. */
  tell(tab: string, message: WritesMessage): boolean;
};

export class LinkWrites<Caller> {
  /** The writes waiting for the object, in the order they were made. */
  readonly pending = new PendingWrites<Caller>();
  readonly #key: string;
  readonly #host: LinkWritesHost;
  readonly #limits: () => WriteLimits;
  /** The object's clock minus this one's, from `authOk`; null until learned. */
  #offset: number | null = null;
  /** Every pending write has gone out on the current socket: newer ones may go straight out. */
  #flushed = false;
  /** What has gone out on the current socket: nothing goes twice on one. */
  readonly #onSocket = new Set<string>();
  /** When the first write that couldn't go out was made (the drop limit's clock), or null. */
  #unsentSince: number | null = null;
  #lostTimer: ReturnType<typeof setTimeout> | null = null;
  #pastLimits = false;

  /** `limits` replaces 200 writes and two minutes: fixed, or read each time (a saved copy's differ from a memory one's). */
  constructor(key: string, host: LinkWritesHost, limits?: WriteLimits | (() => WriteLimits)) {
    this.#key = key;
    this.#host = host;
    this.#limits = typeof limits === "function" ? limits : () => limits ?? { writes: MAX_WAITING_WRITES, ms: MAX_WAITING_MS };
  }

  /** Past the drop limits: new writes aren't run in the copy. */
  get lost(): boolean {
    return this.#pastLimits;
  }

  /** `authOk` gave the object's clock. */
  learnClock(objectNow: number) {
    this.#offset = objectNow - Date.now();
  }

  /** Another copy may have other limits: the time since the first unsent write is measured against those that hold now. */
  limitsChanged() {
    if (this.#unsentSince === null) return;
    const { writes } = this.#limits();
    this.#watchUnsent();
    if (this.#lostTimer === null && this.pending.size < writes) this.#setLost(false);
  }

  /** Why a new write with this ID can't run in the copy (`lost`, or a repeated ID), or null when it may. */
  refusal(id: string): "lost" | "unavailable" | null {
    if (!this.#host.socketOpen() && this.pending.size >= this.#limits().writes) this.#setLost(true);
    if (this.#pastLimits) return "lost";
    if (this.pending.has(id)) return "unavailable";
    return null;
  }

  /** A tab's write as it waits, with the device's `now` as the object sees it. */
  stamp(write: TabWrite, caller: Caller | null, tab: string | null): PendingWrite<Caller> {
    const now = Date.now() + (this.#offset ?? 0);
    return this.#offset === null ? { ...write, now, caller, tab } : { ...write, now, clockOffset: this.#offset, caller, tab };
  }

  /** Keeps a write and sends it, or keeps it until the socket opens and the older ones have gone. */
  keep(write: PendingWrite<Caller>) {
    this.pending.add(write);
    if (!(this.#flushed && this.#send(write))) this.#keptUnsent();
    this.#writesChanged();
  }

  /**
   * The copy opened and listed its writes: those it saved and this link
   * lacks (a browser that closed with writes waiting) join with no tab, in
   * the copy's order, and go out with the rest.
   */
  adopt(listed: readonly CopyWrite<Caller>[]) {
    const joined = this.pending.adopt(listed);
    if (joined.length === 0) return;
    // The socket's flush has gone: these follow it. Before it, they go with it, in the copy's order.
    if (this.#flushed) {
      for (const write of joined) {
        if (this.#send(write)) continue;
        this.#flushed = false;
        break;
      }
    }
    if (!this.#flushed) this.#keptUnsent();
    this.#writesChanged();
  }

  /** A copy opened on a socket whose object hasn't said what it is: writes wait for the next `flush`. */
  hold() {
    this.#flushed = false;
  }

  #send(write: PendingWrite<Caller>): boolean {
    if (!this.#host.send(mut(write))) return false;
    this.#onSocket.add(write.id);
    return true;
  }

  /** Every pending write that hasn't gone out on this socket, in order; then newer ones go straight out, and `lost` clears. */
  flush() {
    if (!this.#host.socketOpen()) return;
    for (const write of this.pending.toSend()) {
      if (!this.#onSocket.has(write.id) && !this.#send(write)) return;
    }
    this.#flushed = true;
    this.#unsentSince = null;
    if (this.#lostTimer) clearTimeout(this.#lostTimer);
    this.#lostTimer = null;
    this.#setLost(false);
  }

  /** The socket dropped: writes sent on it and not confirmed go again on the next; the drop limit's clock starts now. */
  socketLost() {
    this.#flushed = false;
    this.#onSocket.clear();
    if (this.pending.size) this.#keptUnsent();
  }

  /** Tells each write's tab how it ended, and every tab how many still wait. Returns the writes whose tab heard. */
  settle(settled: readonly WriteSettled[]): Set<string> {
    const heard = new Set<string>();
    if (settled.length === 0) return heard;
    const outcomes = new Map(settled.map((entry) => [entry.id, entry]));
    for (const write of this.pending.settle([...outcomes.keys()])) {
      this.#onSocket.delete(write.id);
      const outcome = outcomes.get(write.id)!;
      if (write.tab && this.#host.tell(write.tab, { t: "settled", object: this.#key, ...outcome })) heard.add(write.id);
    }
    this.#writesChanged();
    return heard;
  }

  /**
   * The link stops or closes: waiting writes end with `error` for their tabs
   * (the object may still have run those it was sent), but for those the
   * object answered, which ran. Its socket closes
   * too, so a later write waits for the next socket's flush. Returns the
   * writes whose tab heard: the copy forgets those, and keeps the rest.
   */
  drop(error: WireError): string[] {
    this.#flushed = false;
    this.#onSocket.clear();
    const dropped = this.pending.clear();
    if (this.#lostTimer) clearTimeout(this.#lostTimer);
    this.#lostTimer = null;
    this.#unsentSince = null;
    this.#pastLimits = false;
    const heard: string[] = [];
    for (const write of dropped) {
      const outcome = write.answeredAt === undefined ? { ok: false as const, error } : { ok: true as const };
      if (write.tab && this.#host.tell(write.tab, { t: "settled", object: this.#key, id: write.id, ...outcome })) heard.push(write.id);
    }
    if (dropped.length) this.#writesChanged();
    return heard;
  }

  /** A write couldn't go out: the drop limit's clock starts with the first. */
  #keptUnsent() {
    if (this.#unsentSince !== null) return;
    this.#unsentSince = Date.now();
    this.#watchUnsent();
  }

  #watchUnsent() {
    if (this.#lostTimer) clearTimeout(this.#lostTimer);
    this.#lostTimer = null;
    const { ms } = this.#limits();
    // No time limit (a copy that saves its writes): only the count stops new ones.
    if (this.#unsentSince === null || !Number.isFinite(ms)) return;
    this.#lostTimer = setTimeout(
      () => {
        this.#lostTimer = null;
        if (this.#unsentSince !== null && this.pending.size) this.#setLost(true);
      },
      Math.max(0, this.#unsentSince + ms - Date.now()),
    );
  }

  #setLost(lost: boolean) {
    if (this.#pastLimits === lost) return;
    this.#pastLimits = lost;
    this.#writesChanged();
  }

  #writesChanged() {
    this.#host.notify({ t: "writes", object: this.#key, pending: this.pending.size, lost: this.#pastLimits });
  }
}

function mut(write: PendingWrite<unknown>): MutMessage {
  return { t: "mut", id: write.id, method: write.method, args: write.args, now: write.now };
}
