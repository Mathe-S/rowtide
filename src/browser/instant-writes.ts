import type { CopyInboxItem, CopyRunner, CopyWrite, CopyWriteResult, Json, WriteSettled } from "../core/index.js";
import { bindable, quote } from "./copy-tables.js";
import type { CopySnapshot, DeltaMessage, DeviceCopy, RowsMessage, SnapshotResult } from "./device-copy.js";
import { UndoConflictError } from "./undo-log.js";

/**
 * Instant writes in one copy: the holder's side. The hub keeps the writes
 * waiting for the object (`pending-writes.ts`) and hands each to the holder once; this
 * keeps the same list for the copy, in order, and runs it again whenever the
 * copy's rows move under it.
 *
 * - **A write** runs the object's instant mutation (`CopyRunner.write`) in a
 *   savepoint, its changes recorded in the undo log (`undo-log.ts`). It
 *   joins the list only when it ran; a refusal or a write the copy can't run
 *   leaves nothing behind.
 * - **Rebase.** Everything waiting for the copy (deltas, `visible` lists,
 *   the object's refusals and answers) goes into one transaction: undo every
 *   waiting write, apply the messages in order, drop the writes a delta
 *   contains (`applied`), the object refused, or the object answered at a
 *   version the copy has reached, run the rest again with their first IDs
 *   and `now`, commit. Tabs hear of it once, after the commit.
 * - **Confirm in place.** When the messages are only deltas whose `applied`
 *   writes are the oldest waiting ones, in order, the rows they carry equal
 *   the copy's, they carry every row those writes changed, and none a later
 *   write changed, the copy already is the object's state plus the later
 *   writes: those writes' undo entries go, the version moves, and nothing
 *   else changes.
 * - **A write that no longer runs** after a rebase (a delta removed its row)
 *   stays in the list with no effect until the object answers it.
 * - **Undo conflict.** A step that doesn't change exactly one row empties
 *   the copy for a snapshot (`DeviceCopy.reset`); the writes stay listed and
 *   run again over the snapshot.
 */

export type { CopyInboxItem, CopyWrite, WriteSettled };

export type DrainResult = {
  /** `out-of-step`: a delta didn't start at the copy's version (send `sync`); `reset`: undo met a row it didn't expect, and the copy was emptied for a snapshot. */
  status: "applied" | "out-of-step" | "reset";
  version: number | null;
  /** Tables whose rows changed, for one `changed` notice. */
  tables: string[];
  /** `rows` messages to send for rows a `visible` named and the copy lacks. */
  rows: RowsMessage[];
  /** A delta applied (the copy is current). */
  deltas: boolean;
  /** Writes confirmed or refused: the hub tells the tabs that made them. */
  settled: WriteSettled[];
  /** Confirmed in place: nothing was undone or run again. */
  inPlace: boolean;
};

type RowState = { removed: true } | { removed: false; columns: string[]; row: Json[] };

/** A held value and a delta's: SQLite's integers past 2^53 come back as BigInt. */
const sameValue = (held: unknown, sent: Json) => {
  const value = bindable(sent);
  return typeof held === "bigint" ? Number(held) === value : held === value;
};

export class CopyWrites<Caller> {
  readonly #copy: DeviceCopy;
  #writes: CopyWrite<Caller>[] = [];

  constructor(copy: DeviceCopy) {
    this.#copy = copy;
  }

  /** The writes waiting for the object, in the order they were made. */
  get ids(): string[] {
    return this.#writes.map((write) => write.id);
  }

  /**
   * Runs a new write in the copy, in its own transaction. `keep`: list it
   * even if it doesn't run here (a write the hub already sent, handed over
   * from a restarted hub), so later rebases try it again.
   */
  write(runner: CopyRunner<Caller> | null, write: CopyWrite<Caller>, { keep = false }: { keep?: boolean } = {}): CopyWriteResult {
    if (this.#writes.some((listed) => listed.id === write.id)) return { local: false, reason: "unavailable" };
    const result = this.#copy.inTransaction(() => this.#run(runner, write));
    if (keep || (result.local && "value" in result)) this.#writes.push(write);
    return result;
  }

  /**
   * Replaces the list (a hub's writes, when a holder opens the copy): undoes
   * every entry the log holds, leftovers of a worker that died included,
   * then runs the given writes in order. Returns the tables it changed.
   */
  replace(runner: CopyRunner<Caller> | null, writes: readonly CopyWrite<Caller>[]): string[] {
    const tables = new Set<string>();
    try {
      this.#copy.inTransaction(() => {
        for (const table of this.#copy.undo.undoAll()) tables.add(table);
        for (const write of writes) if (!this.#contains(write)) this.#runInto(runner, write, tables);
      });
    } catch (error) {
      if (!(error instanceof UndoConflictError)) throw error;
      this.#copy.reset();
    }
    this.#writes = [...writes];
    return [...tables];
  }

  /** Every message waiting for the copy, in one transaction. */
  drain(runner: CopyRunner<Caller> | null, items: readonly CopyInboxItem[]): DrainResult {
    return this.#confirmInPlace(items) ?? this.#rebase(runner, items);
  }

  /**
   * A snapshot: its tables replace the copy's, so the log is emptied rather
   * than undone, and the waiting writes run again over it, in one
   * transaction. The tables the log named are reported as changed too.
   */
  applySnapshot(runner: CopyRunner<Caller> | null, snapshot: CopySnapshot): SnapshotResult {
    return this.#copy.inTransaction(() => {
      const undone = this.#copy.undo.tables();
      this.#copy.undo.clear();
      const result = this.#copy.applySnapshot(snapshot);
      if (result.status !== "applied") return result;
      const tables = new Set([...result.tables, ...undone]);
      for (const write of this.#writes) if (!this.#contains(write)) this.#runInto(runner, write, tables);
      return { ...result, tables: [...tables] };
    });
  }

  // ---- Internals ------------------------------------------------------------

  #rebase(runner: CopyRunner<Caller> | null, items: readonly CopyInboxItem[]): DrainResult {
    const copy = this.#copy;
    const settled = new Map<string, WriteSettled>();
    const answered = new Map<string, number>();
    const tables = new Set<string>();
    const rows: RowsMessage[] = [];
    let outOfStep = false;
    let deltas = false;
    let remaining = this.#writes;
    try {
      copy.inTransaction(() => {
        for (const table of copy.undo.undoAll()) tables.add(table);
        for (const item of items) {
          if (item.t === "refused") {
            settled.set(item.id, { id: item.id, ok: false, error: item.error });
          } else if (item.t === "answered") {
            // Without a version, the delta carrying the write came before its answer on the socket.
            answered.set(item.id, item.version ?? copy.version ?? Number.MAX_SAFE_INTEGER);
          } else if (!outOfStep) {
            const result = copy.receive(item);
            if (result.status === "out-of-step") {
              outOfStep = true;
              continue;
            }
            for (const table of result.tables) tables.add(table);
            if ("rows" in result) rows.push(...result.rows);
            if (item.t === "delta") {
              deltas = true;
              for (const id of item.applied) settled.set(id, { id, ok: true });
            }
          }
        }
        remaining = [];
        for (const write of this.#writes) {
          const at = answered.get(write.id) ?? write.answeredAt;
          if (!settled.has(write.id) && at !== undefined && copy.version !== null && copy.version >= at) settled.set(write.id, { id: write.id, ok: true });
          if (settled.has(write.id)) continue;
          remaining.push(at === undefined ? write : { ...write, answeredAt: at });
        }
        for (const write of remaining) this.#runInto(runner, write, tables);
      });
    } catch (error) {
      if (!(error instanceof UndoConflictError)) throw error;
      // The copy can't be trusted: emptied for a snapshot. The object's word on writes still stands.
      copy.reset();
      for (const item of items) {
        if (item.t === "refused") settled.set(item.id, { id: item.id, ok: false, error: item.error });
        else if (item.t === "delta") for (const id of item.applied) settled.set(id, { id, ok: true });
        // Any snapshot is read after the answer, so it holds the write.
        else if (item.t === "answered") answered.set(item.id, item.version ?? 0);
      }
      this.#writes = this.#writes
        .filter((write) => !settled.has(write.id))
        .map((write) => (answered.has(write.id) ? { ...write, answeredAt: answered.get(write.id) } : write));
      return { status: "reset", version: null, tables: [], rows: [], deltas: false, settled: [...settled.values()], inPlace: false };
    }
    this.#writes = remaining;
    return {
      status: outOfStep ? "out-of-step" : "applied",
      version: copy.version,
      tables: [...tables],
      rows,
      deltas,
      settled: [...settled.values()],
      inPlace: false,
    };
  }

  /** Whether the copy's rows already hold the write: the object answered it at a version the copy has reached (the next drain confirms it). */
  #contains(write: CopyWrite<Caller>): boolean {
    const version = this.#copy.version;
    return write.answeredAt !== undefined && version !== null && version >= write.answeredAt;
  }

  /** The fast path, or null when the messages need a rebase. */
  #confirmInPlace(items: readonly CopyInboxItem[]): DrainResult | null {
    const copy = this.#copy;
    if (items.length === 0 || copy.version === null || this.#writes.length === 0) return null;
    const deltas: DeltaMessage[] = [];
    for (const item of items) if (item.t === "delta") deltas.push(item);
    if (deltas.length === 0) return null;
    const listed = new Set(this.ids);
    const applied = deltas.flatMap((delta) => delta.applied).filter((id) => listed.has(id));
    const confirmed = new Set(applied);
    // Answers to the writes these deltas confirm add nothing; anything else needs the rebase.
    if (items.some((item) => item.t !== "delta" && !(item.t === "answered" && (confirmed.has(item.id) || !listed.has(item.id))))) return null;
    if (applied.length === 0 || applied.some((id, index) => this.#writes[index]?.id !== id)) return null;
    // The deltas must follow on from the copy's version.
    let version = copy.version;
    for (const delta of deltas) {
      if (delta.from === delta.to) continue;
      if (delta.from !== version) return null;
      version = delta.to;
    }
    // The last state of each row they carry, as applying them in order would leave it.
    const carried = new Map<string, { table: string; id: string; state: RowState }>();
    for (const delta of deltas) {
      for (const change of delta.tables) {
        for (const id of change.remove) carried.set(`${change.table}\n${id}`, { table: change.table, id, state: { removed: true } });
        change.upsert.ids.forEach((id, index) =>
          carried.set(`${change.table}\n${id}`, {
            table: change.table,
            id,
            state: { removed: false, columns: change.upsert.columns, row: change.upsert.rows[index] ?? [] },
          }),
        );
      }
    }
    const later = copy.undo.touched(this.#writes.slice(applied.length).map((write) => write.id));
    for (const [key, { table, id, state }] of carried) {
      if (later.has(key) || !this.#holds(table, id, state)) return null;
    }
    for (const key of copy.undo.touched(applied)) if (!carried.has(key)) return null;
    copy.inTransaction(() => {
      copy.undo.forget(applied);
      for (const delta of deltas) {
        if (copy.applyDelta(delta, { rowsHeld: true }).status !== "applied") throw new Error("A delta checked to follow on was out of step");
      }
    });
    this.#writes = this.#writes.slice(applied.length);
    return { status: "applied", version: copy.version, tables: [], rows: [], deltas: true, settled: applied.map((id) => ({ id, ok: true })), inPlace: true };
  }

  /** Whether the copy holds the row as a delta carries it (or doesn't hold a removed one). */
  #holds(table: string, id: string, state: RowState): boolean {
    let shape;
    try {
      shape = this.#copy.shape(table);
    } catch {
      return false;
    }
    if (state.removed) return this.#copy.db.selectValue(`SELECT 1 FROM ${quote(table)} WHERE ${shape.match} = ?`, [id]) === undefined;
    if (state.columns.some((column) => !shape.columns.has(column))) return false;
    const held = this.#copy.db.selectArray(`SELECT ${state.columns.map(quote).join(", ")} FROM ${quote(table)} WHERE ${shape.match} = ?`, [id]) as
      | unknown[]
      | undefined;
    return held !== undefined && state.columns.every((_, index) => sameValue(held[index], state.row[index] ?? null));
  }

  #runInto(runner: CopyRunner<Caller> | null, write: CopyWrite<Caller>, tables: Set<string>) {
    const result = this.#run(runner, write);
    if (result.local && "value" in result) for (const table of result.tables) tables.add(table);
  }

  /** One write in a savepoint inside the caller's transaction: kept when it ran, rolled back otherwise. */
  #run(runner: CopyRunner<Caller> | null, write: CopyWrite<Caller>): CopyWriteResult {
    const copy = this.#copy;
    const label = copy.label;
    if (!runner?.instant.includes(write.method)) return { local: false, reason: "no-method" };
    if (label === null) return { local: false, reason: "unavailable" };
    const kind = copy.object.slice(0, copy.object.indexOf("/"));
    const input = {
      objectName: copy.object.slice(kind.length + 1),
      role: label.slice(label.lastIndexOf(":") + 1),
      method: write.method,
      args: write.args,
      caller: write.caller,
      id: write.id,
      now: write.now,
    };
    copy.db.exec("SAVEPOINT instant_write");
    let result: CopyWriteResult;
    try {
      result = copy.undo.record(write.id, () => runner.write(copy.storage(), input));
    } catch {
      result = { local: false, reason: "unavailable" };
    }
    if (result.local && "value" in result) copy.db.exec("RELEASE instant_write");
    else copy.db.exec("ROLLBACK TO instant_write; RELEASE instant_write");
    return result;
  }
}
