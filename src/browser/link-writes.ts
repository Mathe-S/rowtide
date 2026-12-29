import type { ReplicaWrite, Json, WireError, WriteOutcome, WriteSettled } from "../core/index.js";
import type { HubMessage, TabWrite } from "./messages.js";
import { PendingWrites, type PendingWrite } from "./pending-writes.js";
import type { LateOutcome } from "./saved-writes.js";

/**
 * One object's instant writes on their way to the object: what a link keeps
 * after a write ran in its replica, until the object settles it. The link runs writes in the replica and owns the socket; this
 * decides when a write goes out, and tells the tabs how writes end.
 *
 * - **Clock.** A write's `now` is the device's clock corrected by the offset
 *   learned from `authOk`, which the link asks for with `auth` on each new
 *   socket.
 * - **Sending.** A write goes out as `mut` at once when every older one has
 *   gone out on the current socket; otherwise it waits. A new socket gets,
 *   once the object has answered `sync` with this code's schema,
 *   every pending write again under its first ID, in order (the object runs
 *   a repeat once), before any newer one; not one it already refused. A
 *   replica that saves its writes is told first which are about to go out
 *   for the first time (`markSent`), so that whoever takes them up later
 *   knows they may have run.
 * - **Settling.** A delta's `applied`, or the object's answer once the replica
 *   reaches its version, confirms a write; an `error` with its ID refuses
 *   it, and the replica's rebase undoes it. The tab that made it hears
 *   `settled`, and every tab of the object hears how many still wait
 *   (`writes`, for the leave warning and the lost-connection state).
 * - **Drop limits.** Past 200 waiting writes while the
 *   socket is down, or two minutes since the first one that couldn't go
 *   out, the link is `lost`: new writes go to the object as confirmed
 *   writes, and waiting ones still go on reconnect, after which `lost`
 *   clears. A replica that saves its writes (`saved-writes.ts`) has no time
 *   limit, and its count is the host's (`DEFAULT_SAVED_WAITING_WRITES`).
 *   Which limits hold is known once a replica opens: the link then says so
 *   (`limitsChanged`).
 * - **Stop or close** (`drop`). Where the replica saves its writes they are
 *   `kept`: they stay saved and go again the next time it opens. Where they
 *   can't be, one that was never sent ends `refused` and one that was,
 *   `unknown`; those a tab heard of are taken off the replica's list. As the
 *   person's access ends the two halves come apart (`end`, `tell`): the tabs
 *   hear once the replica, which could still send them, is gone. The tab of one
 *   that no replica is known to have hears `kept` only once one does: until then a
 *   hub that restarts gets it from that tab alone.
 */

/** Instant writes that may wait while the socket is down... */
export const MAX_WAITING_WRITES = 200;
/** ...and for how long after the first unsent one. */
export const MAX_WAITING_MS = 2 * 60_000;

/** How many writes may wait in a replica that saves them, unless the host says otherwise. */
export const DEFAULT_SAVED_WAITING_WRITES = 1_000;

/** How large a write's message may be, unless the host says otherwise. */
export const DEFAULT_MAX_WRITE_BYTES = 512 * 1024;

export type WriteLimits = { writes: number; ms: number };

/** A write as the object receives it: the same ID and `now` on every send. `life`: the object's life it was made in, when the replica knew; an object that has started over since refuses the write. */
export type MutMessage = { t: "mut"; id: string; method: string; args: Json; now: number; life?: string };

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
  /** Before writes go out for the first time: resolves with whether the replica has it saved, and never rejects. Null when there is nothing to save it in. */
  markSent?(ids: readonly string[]): Promise<boolean> | null;
};

/** What a link's end left: `forget`, writes over for good that the replica must take out; `untold`, how those ended that no tab heard of; `kept`, those a replica that saves its writes takes up when it next opens, to send them or to record that they were refused. */
export type DroppedWrites<Caller = unknown> = { forget: string[]; untold: LateOutcome[]; kept: PendingWrite<Caller>[] };

/** A write that waits no more, and how it ended. */
export type EndedWrite<Caller = unknown> = { write: PendingWrite<Caller>; end: WriteOutcome };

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
  /** A flush stopped at a write that its person is taking back: it goes on once that has ended. */
  #waitsForHeld = false;
  /** Nothing goes out any more, until these have ended (`stopSending`). */
  #silent = false;
  /** What has gone out on the current socket: nothing goes twice on one. */
  readonly #onSocket = new Set<string>();
  /** What went out for the first time with no replica to save that, until one lists its writes. */
  readonly #unmarked = new Set<string>();
  /** The open replica has them as never sent, which the tab that sent them again to a restarted hub couldn't say: marked before they go out. */
  readonly #unsentThere = new Set<string>();
  /** Rises with each flush and each lost socket: a flush that waited for the replica stops when it isn't the last. */
  #turn = 0;
  /** When the first write that couldn't go out was made (the drop limit's clock), or null. */
  #unsentSince: number | null = null;
  #lostTimer: ReturnType<typeof setTimeout> | null = null;
  #pastLimits = false;

  /** `limits` replaces 200 writes and two minutes: fixed, or read each time (a saved replica's differ from a memory one's). */
  constructor(key: string, host: LinkWritesHost, limits?: WriteLimits | (() => WriteLimits)) {
    this.#key = key;
    this.#host = host;
    this.#limits = typeof limits === "function" ? limits : () => limits ?? { writes: MAX_WAITING_WRITES, ms: MAX_WAITING_MS };
  }

  /** Past the drop limits: new writes aren't run in the replica. */
  get lost(): boolean {
    return this.#pastLimits;
  }

  /** On the current socket newer writes go straight out: the older ones have gone. */
  get flushed(): boolean {
    return this.#flushed;
  }

  /** What went out with no replica to save that: the next to open is told. */
  get unmarked(): string[] {
    return [...this.#unmarked];
  }

  /** This link takes another's place: what that one sent with no replica to save it may have run. */
  follow(before: LinkWrites<Caller>) {
    for (const id of before.#unmarked) this.#unmarked.add(id);
  }

  /** `authOk` gave the object's clock. */
  learnClock(objectNow: number) {
    this.#offset = objectNow - Date.now();
  }

  /** Another replica may have other limits: the time since the first unsent write is measured against those that hold now. */
  limitsChanged() {
    if (this.#unsentSince === null) return;
    const { writes } = this.#limits();
    this.#watchUnsent();
    if (this.#lostTimer === null && this.pending.size < writes) this.#setLost(false);
  }

  /** Why a new write with this ID can't run in the replica (`lost`, or a repeated ID), or null when it may. */
  refusal(id: string): "lost" | "unavailable" | null {
    if (!this.#host.socketOpen() && this.pending.size >= this.#limits().writes) this.#setLost(true);
    if (this.#pastLimits) return "lost";
    if (this.pending.has(id)) return "unavailable";
    return null;
  }

  /** A tab's write as it waits, with the device's `now` as the object sees it. `sent`: it goes straight out once it ran. */
  stamp(write: TabWrite, caller: Caller | null, tab: string | null): PendingWrite<Caller> {
    const stamped = { ...write, now: this.objectNow(), sent: this.#flushed, caller, tab };
    return this.#offset === null ? stamped : { ...stamped, clockOffset: this.#offset };
  }

  /** The object's clock, as far as it is known. */
  objectNow(): number {
    return Date.now() + (this.#offset ?? 0);
  }

  /**
   * Keeps a write and sends it, or keeps it until the socket opens and the older ones have gone. `sent`: what the
   * replica has saved of it, if that is known.
   */
  keep(write: PendingWrite<Caller>, refused?: WireError) {
    const marked = write.sent !== false;
    this.pending.add(marked ? { ...write, sent: write.sent === undefined ? undefined : false } : write);
    if (refused) this.pending.refused(write.id, refused);
    else if (!this.#flushed || (marked && !this.#send(write))) this.#keptUnsent();
    // It ran while older ones were still going out: the replica has it as never sent.
    else if (!marked) {
      this.#flushed = false;
      this.#keptUnsent();
      void this.flush();
    }
    this.#writesChanged();
  }

  /**
   * The replica opened and listed its writes: those it saved and this link
   * lacks (a browser that closed with writes waiting) join with no tab, in
   * the replica's order. The next `flush` sends them; until it has, newer ones wait. True when some joined.
   * What went out while no replica was open is saved as sent now: it may have run, also when this link has settled it since.
   */
  adopt(listed: readonly ReplicaWrite<Caller>[]): boolean {
    const late = listed.filter((write) => write.sent === false && this.#unmarked.has(write.id)).map((write) => write.id);
    this.#unmarked.clear();
    if (late.length)
      void this.#host.markSent?.(late)?.then((saved) => {
        if (!saved) for (const id of late) this.#unmarked.add(id);
      });
    this.#unsentThere.clear();
    for (const { id, sent } of listed) if (sent === false && !late.includes(id) && this.pending.maybeSent(id)) this.#unsentThere.add(id);
    if (this.pending.adopt(listed.map((write) => (late.includes(write.id) ? { ...write, sent: true } : write))).length === 0) return false;
    this.#flushed = false;
    this.#keptUnsent();
    this.#writesChanged();
    return true;
  }

  /** The object is about to say which of them ran, and they end by its answer: one that went out after the question could still run. */
  stopSending() {
    this.#silent = true;
    this.#flushed = false;
  }

  /** Every pending write that hasn't gone out on this socket, in order; then newer ones go straight out, and `lost` clears. */
  async flush(): Promise<void> {
    const turn = ++this.#turn;
    const marked = new Set<string>();
    while (this.#turn === turn && !this.#silent && this.#host.socketOpen()) {
      const waiting = this.pending.toSend().filter((write) => !this.#onSocket.has(write.id));
      const first = waiting.filter((write) => (write.sent === false || this.#unsentThere.has(write.id)) && !marked.has(write.id)).map((write) => write.id);
      const marking = first.length ? this.#host.markSent?.(first) : null;
      if (marking) {
        for (const id of first) marked.add(id);
        if (!(await marking)) for (const id of first) this.#unmarked.add(id);
        // More may have been made meanwhile, or one cancelled.
        continue;
      }
      if (!marking) for (const id of first) this.#unmarked.add(id);
      for (const write of waiting) if (!this.#send(write, marked.has(write.id))) return;
      if (this.pending.holding) return void (this.#waitsForHeld = true);
      this.#flushed = true;
      this.#unsentSince = null;
      if (this.#lostTimer) clearTimeout(this.#lostTimer);
      this.#lostTimer = null;
      return this.#setLost(false);
    }
  }

  #send(write: PendingWrite<Caller>, marked = false): boolean {
    if (!this.#host.send(mut(write))) return false;
    // A replica that opens later may have it as never sent.
    if (write.sent === undefined && !marked) this.#unmarked.add(write.id);
    this.#onSocket.add(write.id);
    this.pending.sent(write.id);
    return true;
  }

  /** Writes sent on this socket that the object hasn't answered. */
  get unanswered(): boolean {
    return [...this.#onSocket].some((id) => this.pending.has(id) && this.pending.word(id) === null);
  }

  #offSocket() {
    this.#flushed = this.#waitsForHeld = false;
    this.#turn++;
    this.#onSocket.clear();
  }

  /** The socket dropped: writes sent on it and not confirmed go again on the next; the drop limit's clock starts now. */
  socketLost() {
    this.#offSocket();
    if (this.pending.size) this.#keptUnsent();
  }

  /** Tells each write's tab how it ended, and every tab how many still wait. Returns the writes whose tab heard. */
  settle(settled: readonly WriteSettled[]): Set<string> {
    const heard = new Set<string>();
    if (settled.length === 0) return heard;
    const outcomes = new Map(settled.map((entry) => [entry.id, entry]));
    for (const write of this.pending.settle([...outcomes.keys()])) {
      this.#onSocket.delete(write.id);
      if (this.#tell(write, endOf(outcomes.get(write.id)!))) heard.add(write.id);
    }
    this.#writesChanged();
    return heard;
  }

  /**
   * The person takes back a write: it doesn't go out any more, and once the
   * replica has forgotten it (`forget`), its tab hears. False when it isn't
   * waiting, may have been sent, or couldn't be forgotten: then it goes on,
   * ahead of those made after it, which wait meanwhile.
   */
  async cancel(id: string, forget: () => Promise<boolean>): Promise<boolean> {
    if (this.pending.get(id)?.sent !== false) return false;
    this.pending.hold(id);
    const forgotten = await forget();
    if (forgotten) this.settle([{ id, ok: false, error: { code: "cancelled" } }]);
    else this.pending.letGo(id);
    if (this.#waitsForHeld) {
      this.#waitsForHeld = false;
      void this.flush();
    }
    return forgotten;
  }

  /**
   * The link stops or closes, and its socket with it. The object's own word
   * on a write stands. Of the others, `kept` ones go again when the replica
   * next opens; else one that was never sent is refused with `error`, and
   * one that was may have run. With `kept`, one that the object refused is
   * kept too, since no replica has recorded that yet: told now, it would go
   * out again should the browser close first. `saved`: whether a replica has it.
   */
  drop(error: WireError, kept: boolean, saved?: (id: string) => boolean): DroppedWrites<Caller> {
    const ends = this.end(error, kept);
    const { forget, untold } = this.tell(ends, saved);
    const unheard = new Set(kept ? untold.map(({ id }) => id) : []);
    const again = [...ends.filter(({ end }) => end.outcome === "kept"), ...ends.filter(({ write }) => unheard.has(write.id))];
    return { forget, untold, kept: again.map(({ write }) => write) };
  }

  /** The first half of `drop`: nothing waits any more, and no tab has heard. */
  end(error: WireError, kept = false): EndedWrite<Caller>[] {
    const ends = this.pending.all().map((write): EndedWrite<Caller> => {
      const word = this.pending.word(write.id);
      if (word && (word.ok || !kept)) return { write, end: endOf(word) };
      if (kept) return { write, end: { outcome: "kept" } };
      return { write, end: { outcome: write.sent === false ? "refused" : "unknown", error } };
    });
    this.pending.clear();
    this.#offSocket();
    this.#silent = false;
    if (this.#lostTimer) clearTimeout(this.#lostTimer);
    this.#lostTimer = null;
    this.#unsentSince = null;
    this.#pastLimits = false;
    return ends;
  }

  /** The second half: the tabs hear how their writes ended, and all of them that these wait no more. */
  tell(ends: readonly EndedWrite<Caller>[], saved: (id: string) => boolean = () => true): Omit<DroppedWrites, "kept"> {
    const forget: string[] = [];
    const untold: LateOutcome[] = [];
    for (const { write, end } of ends) {
      if (end.outcome === "kept" && !saved(write.id)) continue;
      const heard = this.#tell(write, end);
      if (end.outcome === "kept") continue;
      if (heard) forget.push(write.id);
      else if (end.outcome !== "confirmed") untold.push({ id: write.id, method: write.method, madeAt: write.now, endedAt: Date.now(), ...end });
    }
    if (ends.length) this.#writesChanged();
    return { forget, untold };
  }

  /** Whether the tab that made the write is there to hear how it ended. */
  #tell(write: PendingWrite<Caller>, end: WriteOutcome): boolean {
    return write.tab !== null && this.#host.tell(write.tab, { t: "settled", object: this.#key, id: write.id, ...end });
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
    // No time limit (a replica that saves its writes): only the count stops new ones.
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

/** The object's word on a write, as its tab hears it. */
const endOf = (word: { ok: true } | { ok: false; error: WireError }): WriteOutcome => (word.ok ? { outcome: "confirmed" } : { outcome: "refused", error: word.error });

function mut(write: PendingWrite<unknown>): MutMessage {
  return { t: "mut", id: write.id, method: write.method, args: write.args, now: write.now, ...(write.life === undefined ? {} : { life: write.life }) };
}
