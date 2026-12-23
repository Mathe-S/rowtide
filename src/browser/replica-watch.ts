import type { ReplicaAnswer } from "./messages.js";

/**
 * One query kept current from a replica: it runs, then runs again
 * when a `changed` notice names a table its last answer read. The hub sends
 * `changed` only after a message's transaction committed, so a rerun never
 * sees a delta half applied.
 *
 * - **Coalesced.** One run at a time; notices during a run make one more
 *   run after it, however many came.
 * - **Never backwards.** A local answer older than one already given (a new
 *   holder reopens a replica at its saved version, which trails what was
 *   shown) is held back; the next notice or status change runs it again.
 * - **Not local.** After `not-ready`, `unavailable` or `not-held`, any
 *   notice or status change runs it again. So does a part of the object's
 *   rows that came or went, whatever the last answer was.
 * - **Stalled.** A replica marked stalled runs it again even after a local
 *   answer: that answer may be behind, and the run says `unavailable`. After `unruled`, `unscoped`, `no-method` or `history` it
 *   doesn't run again: the build's code and rules decided that, not the
 *   replica's state (a handler whose reads depend on its data could read a
 *   ruled table next time; it stays with the object until it is watched
 *   anew).
 * - Nothing is delivered after the returned function is called.
 */

export type WatchSource = {
  run(): Promise<ReplicaAnswer>;
  /** Tables whose rows changed, after each commit. */
  onChange(listener: (tables: string[]) => void): () => void;
  /**
   * Anything that may let a not-ready answer through: the replica's status, the
   * sync state. `stalled` when the replica stopped moving: a local answer may be
   * behind, so it runs again (and goes to the object).
   */
  onStatus(listener: (stalled: boolean) => void): () => void;
};

const RETRYABLE = new Set(["not-ready", "unavailable", "not-held"]);

export function watchReplica(source: WatchSource, listener: (answer: ReplicaAnswer) => void): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let last: ReplicaAnswer | null = null;
  /** The newest version given, and whether a run was held back for being older. */
  let shown = -Infinity;
  let heldBack = false;

  const pump = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        let answer: ReplicaAnswer;
        try {
          answer = await source.run();
        } catch {
          answer = { local: false, reason: "unavailable" };
        }
        if (stopped) return;
        if (answer.local && answer.version < shown) {
          heldBack = true;
          continue;
        }
        heldBack = false;
        if (answer.local) shown = answer.version;
        last = answer;
        listener(answer);
      } while (again && !stopped);
    } finally {
      running = false;
    }
  };

  /** Whether the replica's state could change the last answer at all. */
  const settled = () => last !== null && !heldBack && !last.local && !RETRYABLE.has(last.reason);
  const stopChange = source.onChange((tables) => {
    if (settled()) return;
    // A run under way may have read before this commit, and its reads may differ from the last answer's.
    if (running) {
      again = true;
      return;
    }
    if (last?.local && !heldBack && !tables.some((table) => (last as { tables: string[] }).tables.includes(table))) return;
    void pump();
  });
  const stopStatus = source.onStatus((stalled) => {
    if (stalled || !last || heldBack || (!last.local && RETRYABLE.has(last.reason))) void pump();
  });
  void pump();

  return () => {
    stopped = true;
    stopChange();
    stopStatus();
  };
}
