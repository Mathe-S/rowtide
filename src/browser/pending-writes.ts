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
 */

export type PendingWrite<Caller> = CopyWrite<Caller> & {
  /** The tab that made it, told when it settles; null for one no tab waits for. */
  tab: string | null;
};

/** A pending write as the copy runs it. */
export const copyWrite = <Caller>({ id, method, args, now, caller, answeredAt }: PendingWrite<Caller>): CopyWrite<Caller> =>
  answeredAt === undefined ? { id, method, args, now, caller } : { id, method, args, now, caller, answeredAt };

export class PendingWrites<Caller> {
  readonly #writes = new Map<string, PendingWrite<Caller>>();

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

  /** Removes the writes a delta confirmed or the object refused; returns the ones that were waiting. */
  settle(ids: readonly string[]): PendingWrite<Caller>[] {
    const settled: PendingWrite<Caller>[] = [];
    for (const id of ids) {
      const write = this.#writes.get(id);
      if (!write) continue;
      this.#writes.delete(id);
      settled.push(write);
    }
    return settled;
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
    return all;
  }
}
