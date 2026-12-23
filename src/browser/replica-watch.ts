import type { Json } from "../core/index.js";
import type { ReplicaAnswer } from "./messages.js";
import { concerns, type ChangedRows, type ReplicaPoint } from "./row-changes.js";
import { tell } from "./tell.js";

/**
 * One query kept current from a replica: it runs, then runs again
 * when a `changed` notice names a table its last answer read. The hub sends
 * `changed` only after a message's transaction committed, so a rerun never
 * sees a delta half applied.
 *
 * - **Coalesced.** One run at a time; notices during a run make one more
 *   run after it, however many came.
 * - **By row.** A change to a table it read runs it again only when it can
 *   matter: when it is to a row the query looked for, as far as both say
 *   (`RowsRead`, `ChangedRows`), and one the last answer was read before. After
 *   a change that never came here, the next one runs it again.
 * - **Never backwards.** A local answer older than one already given (a
 *   replica that syncs again goes back to its saved version) is held back; the
 *   next notice or status change runs it again. Only within one opening of the
 *   replica: a new holder says the saved version, which trails, of a file that
 *   has the rows that were shown.
 * - **Only news.** A local answer that says what the last one said isn't given
 *   again: the listener's stays true, at a later version too.
 * - **Not local.** After `not-ready`, `unavailable` or `not-held`, any
 *   notice or status change runs it again. So does a part of the object's
 *   rows that came or went, whatever the last answer was.
 * - **Outdated.** A replica that can't answer any more, or is marked stalled,
 *   runs it again even after a local answer: nothing would bring that one up
 *   to date, and the run says why, so the page can ask the object. After
 *   `unruled`, `unscoped`, `no-method` or `history` a change doesn't run it
 *   again: the build's code and rules decided that, not the
 *   replica's state (a handler whose reads depend on its data could read a
 *   ruled table next time; it stays with the object until it is watched
 *   anew).
 * - **A listener that throws** is reported, and given the answer of the next run
 *   whatever it says.
 * - Nothing is delivered after the returned function is called.
 */

export type WatchSource = {
  run(): Promise<ReplicaAnswer>;
  /** Tables whose rows changed, after each commit, and which rows when that is known. */
  onChange(listener: (tables: string[], changedRows?: ChangedRows) => void): () => void;
  /**
   * Anything that may let a not-ready answer through: the replica's status, the
   * sync state. `outdated` when the replica stopped moving or can't answer: a
   * local answer may be behind, so it runs again (and goes to the object).
   */
  onStatus(listener: (outdated: boolean) => void): () => void;
};

type Change = [tables: string[], rows: ChangedRows | undefined];

const RETRYABLE = new Set(["not-ready", "unavailable", "not-held"]);

export function watchReplica(source: WatchSource, listener: (answer: ReplicaAnswer) => void): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let last: ReplicaAnswer | null = null;
  /** The newest version given of one opening of the replica, and whether a run was held back for being older. */
  let shown = -Infinity;
  let opening: number | undefined;
  let heldBack = false;
  /** The change up to which the last answer stands: it was read there, or none since could matter to it. */
  let stands: ReplicaPoint | undefined;
  /** What changed during a run, which may have read before it or after. */
  let meanwhile: Change[] = [];

  /** Whether a change can matter to the last answer, a local one. */
  const matters = ([tables, rows]: Change): boolean => {
    if (!last?.local) return true;
    if (!rows || !stands || rows.point.opening !== stands.opening) return concerns(last, tables);
    if (rows.point.changes <= stands.changes) return false;
    // One before it never came here.
    if (rows.point.changes > stands.changes + 1) return true;
    if (concerns(last, tables, rows.tables)) return true;
    stands = rows.point;
    return false;
  };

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
        meanwhile = [];
        let answer: ReplicaAnswer;
        try {
          answer = await source.run();
        } catch {
          answer = { local: false, reason: "unavailable" };
        }
        if (stopped) return;
        if (answer.local && answer.version < shown && answer.point?.opening === opening) {
          heldBack = true;
          again ||= meanwhile.length > 0;
          continue;
        }
        heldBack = false;
        if (answer.local) [shown, opening] = [answer.version, answer.point?.opening];
        // What it read may differ all the same.
        const told = last;
        last = answer;
        stands = answer.local ? answer.point : undefined;
        again ||= meanwhile.some(matters);
        if ((!told || !saysTheSame(told, answer)) && !tell(listener, answer)) last = null;
      } while (again && !stopped);
    } finally {
      running = false;
    }
  };

  /** Whether the replica's state could change the last answer at all. */
  const settled = () => last !== null && !heldBack && !last.local && !RETRYABLE.has(last.reason);
  const stopChange = source.onChange((tables, rows) => {
    if (settled()) return;
    // Its reads may differ from the last answer's: looked at once it is here.
    if (running) return void meanwhile.push([tables, rows]);
    if (!heldBack && !matters([tables, rows])) return;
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

/** Two answers from the replica with the same value or refusal. One that isn't local asks for something to be done, every time. */
function saysTheSame(one: ReplicaAnswer, other: ReplicaAnswer): boolean {
  if (!one.local || !other.local) return false;
  if ("error" in one) return "error" in other && sameJson(one.error as Json, other.error as Json);
  return "value" in other && sameJson(one.value, other.value);
}

/** Whether two values are the same data. An array's order counts, an object's doesn't. */
function sameJson(one: Json | undefined, other: Json | undefined): boolean {
  if (one === other) return true;
  if (typeof one !== "object" || typeof other !== "object" || one === null || other === null) return false;
  if (Array.isArray(one) || Array.isArray(other))
    return Array.isArray(one) && Array.isArray(other) && one.length === other.length && one.every((value, at) => sameJson(value, other[at]));
  const keys = Object.keys(one);
  return keys.length === Object.keys(other).length && keys.every((key) => Object.hasOwn(other, key) && sameJson(one[key], other[key]));
}
