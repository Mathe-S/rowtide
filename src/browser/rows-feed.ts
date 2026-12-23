import type { NotLocalReason } from "../core/index.js";
import type { RowsAnswer, RowsAsked } from "./messages.js";
import type { ChangedRows, ReplicaPoint, TableRows } from "./row-changes.js";
import type { WatchSource } from "./replica-watch.js";

/**
 * Whole tables of a replica, kept current in a store of the page's own: every
 * row once, then the rows that change. It is what feeds a query engine that
 * works on changes (`@rowtide/sync/tanstack-db`); a page that shows a
 * query's answer uses `watch`.
 *
 * - **One state.** What one call gives, of however many tables, is the
 *   replica after one of its transactions. An instant write that is undone
 *   and run again over another's change is one transaction, so no call shows
 *   the rows between.
 * - **Coalesced.** One read at a time; changes during a read make one more
 *   after it. A read says what changed since the last one given, or gives a
 *   table whole when the holder can't say.
 * - **Never backwards.** A replica that syncs again goes back to its saved
 *   version: nothing is given until it has caught up. A new holder says that
 *   version too, of a file that has the rows that were given: its tables are
 *   given whole.
 * - **Nothing is taken back** while the replica can't answer (it is opening,
 *   stalled, signed out): its status says so. A table that the person's rules
 *   stop sending is given as its `reason`, and whole again should they send it
 *   later.
 */

/** The tables that have something new. `reason`: a page can't read that table here, and has none of its rows. */
export type FedRows = { version: number; tables: { [table: string]: TableRows | { reason: NotLocalReason } } };

export type RowsFeed = {
  /** Gives this table too, from all of its rows on. `needs` names the parts it is about (`scopeKey`), of a table sent in parts: it waits until the replica holds them. */
  want(table: string, needs?: readonly string[]): void;
  /** Gives this table no longer. */
  drop(table: string): void;
  stop(): void;
};

export type RowsSource = Pick<WatchSource, "onChange" | "onStatus"> & { read(tables: RowsAsked): Promise<RowsAnswer> };

/** Reasons that the replica's state may lift; the others are the rules' and the code's. */
const LATER = new Set<NotLocalReason>(["not-ready", "not-held", "unavailable"]);
/** After this many changes to other tables, a read keeps its place in what the holder remembers. */
const KEEP_UP = 100;

export function feedRows(source: RowsSource, listener: (rows: FedRows) => void): RowsFeed {
  type Wanted = { since: ReplicaPoint | null; needs: string[]; waits: boolean; refused: NotLocalReason | null };
  const wanted = new Map<string, Wanted>();
  /** The newest version given, of one opening of the replica. */
  let shown = -Infinity;
  let opening: number | undefined;
  /** The last change that was heard of, or read after. */
  let heard: ReplicaPoint | null = null;
  let running = false;
  let again = false;
  let stopped = false;
  /** The last read didn't answer, or was behind: any sign of life asks again. */
  let behind = true;

  const read = async () => {
    const asked = new Map(wanted);
    if (!asked.size) return;
    let answer: RowsAnswer;
    try {
      answer = await source.read(Object.fromEntries([...asked].map(([table, { since, needs }]) => [table, { since, needs }])));
    } catch {
      answer = { local: false, reason: "unavailable" };
    }
    // A hub of an older build answers something else.
    behind = answer?.local !== true || (answer.version < shown && answer.point.opening === opening);
    if (stopped || !answer.local || behind) return;
    [shown, opening] = [answer.version, answer.point.opening];
    heard = answer.point;
    const tables: FedRows["tables"] = {};
    for (const [table, its] of asked) {
      // Dropped, or wanted anew, meanwhile.
      if (wanted.get(table) !== its) continue;
      const rows = answer.tables[table] ?? { reason: "unavailable" as const };
      its.waits = "reason" in rows && LATER.has(rows.reason);
      if (its.waits) continue;
      const { refused } = its;
      its.refused = "reason" in rows ? rows.reason : null;
      its.since = "reason" in rows ? null : answer.point;
      if ("reason" in rows ? refused !== rows.reason : rows.whole || rows.rows.length || rows.remove.length) tables[table] = rows;
    }
    if (Object.keys(tables).length) listener({ version: answer.version, tables });
  };

  const pump = async () => {
    if (stopped) return;
    if (running) return void (again = true);
    running = true;
    try {
      do {
        again = false;
        await read();
      } while (again && !stopped);
    } finally {
      running = false;
    }
  };

  /** Whether a change is to a table that is wanted, or one more would lose a place, or others before it never came here: they were told to no one, or it is another opening's. */
  const matters = (tables: readonly string[], changed?: ChangedRows): boolean =>
    behind ||
    (changed !== undefined && heard !== null && (changed.point.opening !== heard.opening || changed.point.changes > heard.changes + 1)) ||
    tables.some((table) => wanted.has(table) && changed?.tables[table] !== null) ||
    [...wanted.values()].some(({ since }) => since !== null && changed !== undefined && changed.point.changes - since.changes > KEEP_UP);

  const stopChange = source.onChange((tables, changed) => {
    if (running || matters(tables, changed)) void pump();
    if (changed) heard = changed.point;
  });
  const stopStatus = source.onStatus(() => {
    if (behind || running || [...wanted.values()].some(({ waits }) => waits)) void pump();
  });

  return {
    want(table, needs = []) {
      wanted.set(table, { since: null, needs: [...needs], waits: false, refused: null });
      // Those wanted in one turn are read together.
      queueMicrotask(() => void pump());
    },
    drop: (table) => void wanted.delete(table),
    stop() {
      stopped = true;
      stopChange();
      stopStatus();
    },
  };
}
