import type { CopyInboxItem, CopyRunner, CopyWrite, CopyWriteResult, Json, WriteSettled } from "../core/index.js";
import { bindable, quote } from "./copy-tables.js";
import type { CheckResult, CopySnapshot, DeltaMessage, DeviceCopy, RowsMessage, SnapshotResult } from "./device-copy.js";
import { sizeOfWrite, type LateOutcome } from "./saved-writes.js";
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
 * - **Saved.** The list is also kept in the copy (`saved-writes.ts`): a
 *   write is saved in the transaction that runs it and removed in the one
 *   that settles it. A link's first opening of a copy takes up what it
 *   saved (`replace` with `adopt`), so writes outlive the browser. A write
 *   the object refused, or one too old or too large to send, is recorded as ended until
 *   a tab has heard of it.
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
  /** How it compared with the object's rows (`check`), when it could. */
  checked?: CheckResult;
  /** Writes of `settled` that ended without being applied, as the copy recorded them: cleared once a tab has heard (`clearEnded`). */
  ended: LateOutcome[];
};

export type ReplaceOptions<Caller> = {
  /**
   * `true`, a link's first opening of the copy: the writes the copy saved
   * go before the given ones. `false`: the given list is the whole truth,
   * and saved writes it lacks are dropped. Left out (a hub from before
   * saved writes): the given ones run, and what else the copy saved stays
   * there untouched for a hub that knows of it.
   */
  adopt?: boolean;
  /** Saved writes made before this time, on the device's own clock, are too old to send: dropped and recorded as `expired`. */
  oldest?: number;
  /** Saved writes larger than this (`sizeOfWrite`) can't be sent: dropped and recorded as `too-large`. */
  maxBytes?: number;
  /** The session's caller: writes taken up from the copy run as it rather than as the caller saved with them. */
  caller?: Caller | null;
  now?: number;
};

export type ReplaceResult<Caller> = {
  /** The tables it changed. */
  tables: string[];
  /** The list as it is now, in order. */
  writes: CopyWrite<Caller>[];
  /** Every ended write the copy holds. */
  ended: LateOutcome[];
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
    let listed = false;
    const result = this.#copy.inTransaction(() => {
      const ran = this.#run(runner, write);
      listed = keep || (ran.local && "value" in ran);
      if (listed) this.#copy.savedWrites.add(write);
      return ran;
    });
    if (listed) this.#writes.push(write);
    return result;
  }

  /**
   * Replaces the list when a holder opens the copy: undoes every entry the
   * log holds, leftovers of a worker that died included, then runs the
   * writes in order. With `adopt`, the writes the copy saved come first,
   * but for those too old or too large to send.
   */
  replace(runner: CopyRunner<Caller> | null, writes: readonly CopyWrite<Caller>[], options: ReplaceOptions<Caller> = {}): ReplaceResult<Caller> {
    const copy = this.#copy;
    const { adopt, oldest, maxBytes, caller, now = Date.now() } = options;
    const expired: CopyWrite<Caller>[] = [];
    const tooLarge: CopyWrite<Caller>[] = [];
    let list = [...writes];
    if (adopt) {
      const given = new Set(writes.map((write) => write.id));
      const taken: CopyWrite<Caller>[] = [];
      const offsets = new Map<string, number | undefined>();
      for (const write of copy.savedWrites.all<Caller>()) {
        offsets.set(write.id, write.clockOffset);
        if (given.has(write.id)) continue;
        // `now` is the object's time: the device may be days from it, and `oldest` is the device's.
        if (oldest !== undefined && write.now - (write.clockOffset ?? 0) < oldest) expired.push(write);
        else if (maxBytes !== undefined && sizeOfWrite(write) > maxBytes) tooLarge.push(write);
        else taken.push(caller ? { ...write, caller } : write);
      }
      // A tab that sends its write again doesn't say how its clock was corrected; the saved one does.
      const known = writes.map((write) => {
        const clockOffset = write.clockOffset ?? offsets.get(write.id);
        return clockOffset === undefined ? write : { ...write, clockOffset };
      });
      list = [...taken, ...known];
    }
    const save = () => {
      if (adopt === undefined) for (const write of list) copy.savedWrites.add(write);
      else copy.savedWrites.replace(list);
      const end = (write: CopyWrite<Caller>, outcome: "expired" | "too-large") =>
        copy.savedWrites.end({ id: write.id, method: write.method, madeAt: write.now, endedAt: now, outcome });
      for (const write of expired) end(write, "expired");
      for (const write of tooLarge) end(write, "too-large");
    };
    const tables = new Set<string>();
    try {
      copy.inTransaction(() => {
        for (const table of copy.undo.undoAll()) tables.add(table);
        save();
        this.#runAll(runner, list, tables);
      });
    } catch (error) {
      if (!(error instanceof UndoConflictError)) throw error;
      copy.reset();
      copy.inTransaction(save);
    }
    this.#writes = list;
    return { tables: [...tables], writes: list, ended: copy.savedWrites.ended() };
  }

  /** Takes writes off the list (their tabs were told they ended): undone, removed from the saved list, and the rest run again. Returns the tables it changed. */
  forget(runner: CopyRunner<Caller> | null, ids: readonly string[]): string[] {
    const gone = new Set(ids);
    return this.replace(
      runner,
      this.#writes.filter((write) => !gone.has(write.id)),
      { adopt: false },
    ).tables;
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
      this.#runAll(runner, this.#writes, tables);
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
    let ended: LateOutcome[] = [];
    let checked: CheckResult | null = null;
    try {
      copy.inTransaction(() => {
        for (const table of copy.undo.undoAll()) tables.add(table);
        for (const item of items) {
          if (item.t === "refused") {
            settled.set(item.id, { id: item.id, ok: false, error: item.error });
          } else if (item.t === "answered") {
            // Without a version, the delta carrying the write came before its answer on the socket.
            answered.set(item.id, item.version ?? copy.version ?? Number.MAX_SAFE_INTEGER);
          } else if (item.t === "check") {
            if (!outOfStep) checked = copy.check(item);
          } else {
            const result = outOfStep ? null : copy.receive(item);
            if (result === null || result.status === "out-of-step") {
              outOfStep = true;
              // It says no less that these ran: they show until the copy has their version, and then end.
              if (item.t === "delta") for (const id of item.applied) answered.set(id, item.to);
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
        ended = this.#saveSettled(settled.values());
        this.#runAll(runner, remaining, tables);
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
      ended = copy.inTransaction(() => this.#saveSettled(settled.values()));
      this.#writes = this.#writes
        .filter((write) => !settled.has(write.id))
        .map((write) => (answered.has(write.id) ? { ...write, answeredAt: answered.get(write.id) } : write));
      return { status: "reset", version: null, tables: [], rows: [], deltas: false, settled: [...settled.values()], inPlace: false, ended };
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
      ...(checked ? { checked } : {}),
      ended,
    };
  }

  /** Inside a transaction: takes settled writes off the saved list and records the listed ones the object refused. */
  #saveSettled(settled: Iterable<WriteSettled>): LateOutcome[] {
    const saved = this.#copy.savedWrites;
    const ended: LateOutcome[] = [];
    const ids: string[] = [];
    const endedAt = Date.now();
    for (const outcome of settled) {
      ids.push(outcome.id);
      if (outcome.ok) continue;
      const write = this.#writes.find((listed) => listed.id === outcome.id);
      if (!write) continue;
      const late: LateOutcome = { id: write.id, method: write.method, madeAt: write.now, endedAt, outcome: "refused", error: outcome.error };
      saved.end(late);
      ended.push(late);
    }
    saved.remove(ids);
    return ended;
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
      copy.savedWrites.remove(applied);
      copy.undo.forget(applied);
      for (const delta of deltas) {
        if (copy.applyDelta(delta, { rowsHeld: true }).status !== "applied") throw new Error("A delta checked to follow on was out of step");
      }
    });
    this.#writes = this.#writes.slice(applied.length);
    return { status: "applied", version: copy.version, tables: [], rows: [], deltas: true, settled: applied.map((id) => ({ id, ok: true })), inPlace: true, ended: [] };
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
    if (state.columns.some((column) => !shape.columns.has(column) && !shape.generated.has(column))) return false;
    const held = this.#copy.db.selectArray(`SELECT ${state.columns.map(quote).join(", ")} FROM ${quote(table)} WHERE ${shape.match} = ?`, [id]) as
      | unknown[]
      | undefined;
    return held !== undefined && state.columns.every((_, index) => sameValue(held[index], state.row[index] ?? null));
  }

  /** Runs waiting writes over the rows, in order, but for those the rows already hold. */
  #runAll(runner: CopyRunner<Caller> | null, writes: readonly CopyWrite<Caller>[], tables: Set<string>) {
    if (writes.length === 0) return;
    this.#copy.undo.withHostRules(() => {
      for (const write of writes) {
        if (this.#contains(write)) continue;
        const result = this.#run(runner, write);
        if (result.local && "value" in result) for (const table of result.tables) tables.add(table);
      }
    });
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
    let failure: unknown = new Error("SQLite ended the transaction as a write ran in it");
    try {
      result = copy.undo.record(write.id, () => runner.write(copy.storage(), input));
    } catch (error) {
      failure = error;
      result = { local: false, reason: "unavailable" };
    }
    // The disk failed. What the caller did before is taken back too, so this isn't about one write.
    if (!copy.inOpenTransaction) throw failure;
    if (result.local && "value" in result) copy.db.exec("RELEASE instant_write");
    else copy.db.exec("ROLLBACK TO instant_write; RELEASE instant_write");
    return result;
  }
}
