import type { CopyAnswer } from "./messages.js";
import { tell } from "./tell.js";

/**
 * One query kept current from a copy: it runs, then runs again
 * when a `changed` notice names a table its last answer read. The hub sends
 * `changed` only after a message's transaction committed, so a rerun never
 * sees a delta half applied.
 *
 * - **Coalesced.** One run at a time; notices during a run make one more
 *   run after it, however many came.
 * - **Never backwards.** A local answer older than one already given (a copy
 *   that syncs again goes back to its saved version) is held back; the next
 *   notice or status change runs it again. Only within one opening of the
 *   copy: a new holder says the saved version, which trails, of a file that
 *   has the rows that were shown.
 * - **Not local.** After `not-ready` or `unavailable`, any notice or status
 *   change runs it again.
 * - **Outdated.** A copy that can't answer any more, or is marked stalled,
 *   runs it again even after a local answer: nothing would bring that one up
 *   to date, and the run says why, so the page can ask the object. After
 *   `unruled`, `no-method` or `history` a change doesn't run it
 *   again: the build's code and rules decided that, not the
 *   copy's state (a handler whose reads depend on its data could read a
 *   ruled table next time; it stays with the object until it is watched
 *   anew).
 * - **A listener that throws** is reported, and given the answer of the next
 *   change or status.
 * - Nothing is delivered after the returned function is called.
 */

export type WatchSource = {
  run(): Promise<CopyAnswer>;
  /** Tables whose rows changed, after each commit. */
  onChange(listener: (tables: string[]) => void): () => void;
  /**
   * Anything that may let a not-ready answer through: the copy's status, the
   * sync state. `outdated` when the copy stopped moving or can't answer: a
   * local answer may be behind, so it runs again (and goes to the object).
   */
  onStatus(listener: (outdated: boolean) => void): () => void;
};

const RETRYABLE = new Set(["not-ready", "unavailable"]);

export function watchCopy(source: WatchSource, listener: (answer: CopyAnswer) => void): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let last: CopyAnswer | null = null;
  /** The newest version given of one opening of the copy, and whether a run was held back for being older. */
  let shown = -Infinity;
  let opening: number | undefined;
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
        let answer: CopyAnswer;
        try {
          answer = await source.run();
        } catch {
          answer = { local: false, reason: "unavailable" };
        }
        if (stopped) return;
        if (answer.local && answer.version < shown && answer.opening === opening) {
          heldBack = true;
          continue;
        }
        heldBack = false;
        if (answer.local) [shown, opening] = [answer.version, answer.opening];
        last = tell(listener, answer) ? answer : null;
      } while (again && !stopped);
    } finally {
      running = false;
    }
  };

  /** Whether the copy's state could change the last answer at all. */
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
  const stopStatus = source.onStatus((outdated) => {
    if (outdated || !last || heldBack || (!last.local && RETRYABLE.has(last.reason))) void pump();
  });
  void pump();

  return () => {
    stopped = true;
    stopChange();
    stopStatus();
  };
}
