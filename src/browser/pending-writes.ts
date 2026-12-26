import type { ReplicaWrite, WireError } from "../core/index.js";

/**
 * Instant writes waiting for the object, kept
 * per object in the hub, not in the holder, so they outlive a hand-over and a
 * dropped socket. Each was run in the replica once; it waits here until a delta
 * confirms it (`applied`, or the object's answer at a version the replica
 * reached) or the object refuses it.
 *
 * - **Hand-over.** A new holder opens the replica, undoes leftover undo entries
 *   and runs these again there, in order, before anything reads it
 *   (`ReplicaWrites.replace`).
 * - **Reconnect.** A new socket gets them again under their first IDs, in
 *   order; the object answers a repeat from `_mutations`, so it writes once.
 * - **Order** is the order they were made (a `Map` keeps insertion order).
 * - **A closed browser.** The replica saves the list too (`saved-writes.ts`);
 *   a link's first opening of it takes up what was saved (`adopt`), with no
 *   tab waiting for those.
 */

export type PendingWrite<Caller> = ReplicaWrite<Caller> & {
  /** The tab that made it, told when it settles; null for one no tab waits for. */
  tab: string | null;
};

/** A pending write as the replica runs it. */
export const replicaWrite = <Caller>({ tab: _tab, ...write }: PendingWrite<Caller>): ReplicaWrite<Caller> => write;

export class PendingWrites<Caller> {
  readonly #writes = new Map<string, PendingWrite<Caller>>();
  /** Those the object refused, and why, until the replica has taken them out. */
  readonly #refused = new Map<string, WireError>();

  /** Those a person takes back, until the replica has forgotten them: they don't go out meanwhile. */
  readonly #held = new Set<string>();

  hold(id: string) {
    this.#held.add(id);
  }

  letGo(id: string) {
    this.#held.delete(id);
  }

  add(write: PendingWrite<Caller>) {
    this.#writes.set(write.id, write);
  }

  has(id: string): boolean {
    return this.#writes.has(id);
  }

  /** The object answered the write at `version` (`mutResult`): the replica confirms it once it reaches that version. */
  answered(id: string, version: number | null) {
    const write = this.#writes.get(id);
    if (write && version !== null) this.#writes.set(id, { ...write, answeredAt: version });
  }

  /** The object refused the write: it isn't sent again while the replica still has to undo it, since by then it might run. */
  refused(id: string, error: WireError) {
    if (this.#writes.has(id)) this.#refused.set(id, error);
  }

  /** What the object said of a write that still waits for the replica to show it, or null. */
  word(id: string): { ok: true } | { ok: false; error: WireError } | null {
    const error = this.#refused.get(id);
    if (error) return { ok: false, error };
    return this.#writes.get(id)?.answeredAt === undefined ? null : { ok: true };
  }

  get(id: string): PendingWrite<Caller> | undefined {
    return this.#writes.get(id);
  }

  /** It waits, and the tab that sent it again couldn't say whether it had gone out before. */
  maybeSent(id: string): boolean {
    return this.#writes.has(id) && this.#writes.get(id)!.sent === undefined;
  }

  /** It went out: from here on it may have run. */
  sent(id: string) {
    const write = this.#writes.get(id);
    if (write && write.sent !== true) this.#writes.set(id, { ...write, sent: true });
  }

  /** Those a new socket gets again, in order. None made after one that is held: it may go out after all, and they may build on it. */
  toSend(): PendingWrite<Caller>[] {
    const all = this.all();
    const held = all.findIndex((write) => this.#held.has(write.id));
    return (held < 0 ? all : all.slice(0, held)).filter((write) => !this.#refused.has(write.id));
  }

  /** One is held, and those made after it wait. */
  get holding(): boolean {
    return this.#held.size > 0;
  }

  /** Removes the writes a delta confirmed or the object refused; returns the ones that were waiting. */
  settle(ids: readonly string[]): PendingWrite<Caller>[] {
    const settled: PendingWrite<Caller>[] = [];
    for (const id of ids) {
      const write = this.#writes.get(id);
      if (!write) continue;
      this.#writes.delete(id);
      this.#refused.delete(id);
      this.#held.delete(id);
      settled.push(write);
    }
    return settled;
  }

  /**
   * Takes up the replica's list (`OpenedReplica.writes`): the writes it holds that
   * this lacks join with no tab, and the order becomes the replica's, with
   * anything made since at the end. Returns the ones that joined.
   */
  adopt(listed: readonly ReplicaWrite<Caller>[]): PendingWrite<Caller>[] {
    const joined: PendingWrite<Caller>[] = [];
    const next = new Map<string, PendingWrite<Caller>>();
    for (const write of listed) {
      const known = this.#writes.get(write.id);
      if (known) next.set(write.id, known);
      else {
        const taken = { ...write, tab: null };
        next.set(write.id, taken);
        joined.push(taken);
      }
    }
    for (const [id, write] of this.#writes) if (!next.has(id)) next.set(id, write);
    this.#writes.clear();
    for (const [id, write] of next) this.#writes.set(id, write);
    return joined;
  }

  /** Puts these first, in this order, with what the replica hasn't listed after them. */
  arrange(ids: readonly string[]) {
    const listed = ids.flatMap((id) => this.#writes.get(id) ?? []);
    const rest = this.all().filter(({ id }) => !ids.includes(id));
    this.#writes.clear();
    for (const write of [...listed, ...rest]) this.#writes.set(write.id, write);
  }

  /** A tab sent a write again that waits here with no tab: it hears how the write ends. */
  claim(id: string, tab: string | null) {
    const write = this.#writes.get(id);
    if (write && write.tab === null && tab !== null) this.#writes.set(id, { ...write, tab });
  }

  /** Writes kept before anyone could say who made them (no tab gave a token) are the session's person's. */
  madeBy(caller: Caller) {
    for (const [id, write] of this.#writes) if (write.caller === null) this.#writes.set(id, { ...write, caller });
  }

  /** In the order they were made. */
  all(): PendingWrite<Caller>[] {
    return [...this.#writes.values()];
  }

  /** As the replica runs them: without the tab. */
  forReplica(): ReplicaWrite<Caller>[] {
    return this.all().map(replicaWrite);
  }

  ids(): string[] {
    return [...this.#writes.keys()];
  }

  get size(): number {
    return this.#writes.size;
  }

  /** Empties the list; returns what was waiting. */
  clear(): PendingWrite<Caller>[] {
    const all = this.all();
    this.#writes.clear();
    this.#refused.clear();
    this.#held.clear();
    return all;
  }
}
