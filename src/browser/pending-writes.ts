import type { CopyWrite } from "../core/index.js";

/**
 * Instant writes waiting for the object, kept
 * per object in the hub, not in the holder, so they outlive a hand-over and a
 * dropped socket. Each was run in the copy once; it waits here until a delta
 * confirms it (`applied`, or the object's answer at a version the copy
 * reached) or the object refuses it.
 *
 * - **Hand-over.** A new holder opens the copy, undoes leftover undo entries
 *   and runs these again there, in order, before anything reads it
 *   (`CopyWrites.replace`).
 * - **Reconnect.** A new socket gets them again under their first IDs, in
 *   order; the object answers a repeat from `_mutations`, so it writes once.
 * - **Order** is the order they were made (a `Map` keeps insertion order).
 * - **A closed browser.** The copy saves the list too (`saved-writes.ts`);
 *   a link's first opening of it takes up what was saved (`adopt`), with no
 *   tab waiting for those.
 */

export type PendingWrite<Caller> = CopyWrite<Caller> & {
  /** The tab that made it, told when it settles; null for one no tab waits for. */
  tab: string | null;
};

/** A pending write as the copy runs it. */
export const copyWrite = <Caller>({ tab: _tab, ...write }: PendingWrite<Caller>): CopyWrite<Caller> => write;

export class PendingWrites<Caller> {
  readonly #writes = new Map<string, PendingWrite<Caller>>();
  /** Those the object refused, until the copy has taken them out. */
  readonly #refused = new Set<string>();

  add(write: PendingWrite<Caller>) {
    this.#writes.set(write.id, write);
  }

  has(id: string): boolean {
    return this.#writes.has(id);
  }

  /** The object answered the write at `version` (`mutResult`): the copy confirms it once it reaches that version. */
  answered(id: string, version: number | null) {
    const write = this.#writes.get(id);
    if (write && version !== null) this.#writes.set(id, { ...write, answeredAt: version });
  }

  /** The object refused the write: it isn't sent again while the copy still has to undo it, since by then it might run. */
  refused(id: string) {
    if (this.#writes.has(id)) this.#refused.add(id);
  }

  /** Those a new socket gets again, in order. */
  toSend(): PendingWrite<Caller>[] {
    return this.all().filter((write) => !this.#refused.has(write.id));
  }

  /** Removes the writes a delta confirmed or the object refused; returns the ones that were waiting. */
  settle(ids: readonly string[]): PendingWrite<Caller>[] {
    const settled: PendingWrite<Caller>[] = [];
    for (const id of ids) {
      const write = this.#writes.get(id);
      if (!write) continue;
      this.#writes.delete(id);
      this.#refused.delete(id);
      settled.push(write);
    }
    return settled;
  }

  /**
   * Takes up the copy's list (`OpenedCopy.writes`): the writes it holds that
   * this lacks join with no tab, and the order becomes the copy's, with
   * anything made since at the end. Returns the ones that joined.
   */
  adopt(listed: readonly CopyWrite<Caller>[]): PendingWrite<Caller>[] {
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

  /** As the copy runs them: without the tab. */
  forCopy(): CopyWrite<Caller>[] {
    return this.all().map(copyWrite);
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
    return all;
  }
}
