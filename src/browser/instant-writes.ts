import { migrationsIn } from "../core/index.js";
import type { ReplicaInboxItem, ReplicaRunner, ReplicaWrite, ReplicaWriteResult, Json, WireError, WriteSettled } from "../core/index.js";
import { bindable, quote } from "./replica-tables.js";
import type { ChangedRows } from "./row-changes.js";
import type { CheckResult, ReplicaSnapshot, SnapshotEnd, SnapshotStart, DeltaMessage, Replica, RowsMessage, SnapshotResult } from "./replica.js";
import { sizeOfWrite, type LateOutcome } from "./saved-writes.js";
import { UndoConflictError } from "./undo-log.js";

/**
 * Instant writes in one replica: the holder's side. The hub keeps the writes
 * waiting for the object (`pending-writes.ts`) and hands each to the holder once; this
 * keeps the same list for the replica, in order, and runs it again whenever the
 * replica's rows move under it.
 *
 * - **A write** runs the object's instant mutation (`ReplicaRunner.write`) in a
 *   savepoint, its changes recorded in the undo log (`undo-log.ts`). It
 *   joins the list only when it ran; a refusal or a write the replica can't run
 *   leaves nothing behind.
 * - **Rebase.** Everything waiting for the replica (deltas, `visible` lists,
 *   the object's refusals and answers) goes into one transaction: undo every
 *   waiting write, apply the messages in order, drop the writes a delta
 *   contains (`applied`), the object refused, or the object answered at a
 *   version the replica has reached, run the rest again with their first IDs
 *   and `now`, commit. Tabs hear of it once, after the commit.
 * - **Confirm in place.** When the messages are only deltas whose `applied`
 *   writes are the oldest waiting ones, in order, the rows they carry equal
 *   the replica's, they carry every row those writes changed, and none a later
 *   write changed, the replica already is the object's state plus the later
 *   writes: those writes' undo entries go, the version moves, and nothing
 *   else changes.
 * - **A write that no longer runs** after a rebase (a delta removed its row)
 *   stays in the list with no effect until the object answers it.
 * - **Undo conflict.** A step that doesn't change exactly one row empties
 *   the replica for a snapshot (`Replica.reset`); the writes stay listed and
 *   run again over the snapshot.
 * - **Saved.** The list is also kept in the replica (`saved-writes.ts`): a
 *   write is saved in the transaction that runs it and removed in the one
 *   that settles it. A link's first opening of a replica takes up what it
 *   saved (`replace` with `adopt`), so writes outlive the browser. A write
 *   the object refused, or one that can't be sent any more, is recorded as
 *   ended until a tab has heard of it.
 * - **Another schema.** A write taken up from a replica of another schema
 *   version is brought over first (`ReplicaRunner.migrateWrite`), under its
 *   first ID, so a write that had run is still answered from its receipt.
 */

export type { ReplicaInboxItem, ReplicaWrite, WriteSettled };

export type DrainResult = {
  /** `out-of-step`: a delta didn't start at the replica's version (send `sync`); `reset`: undo met a row it didn't expect, and the replica was emptied for a snapshot. */
  status: "applied" | "out-of-step" | "reset";
  version: number | null;
  /** Tables whose rows changed, for one `changed` notice. */
  tables: string[];
  /** Which rows of them, when that is known. */
  changedRows?: ChangedRows;
  /** `rows` messages to send for rows a `visible` named and the replica lacks. */
  rows: RowsMessage[];
  /** A delta applied (the replica is current). */
  deltas: boolean;
  /** Writes confirmed or refused: the hub tells the tabs that made them. */
  settled: WriteSettled[];
  /** Confirmed in place: nothing was undone or run again. */
  inPlace: boolean;
  /** How it compared with the object's rows (`check`), when it could. */
  checked?: CheckResult;
  /** Writes of `settled` that ended without being applied, as the replica recorded them: cleared once a tab has heard (`clearEnded`). */
  ended: LateOutcome[];
};

export type ReplaceOptions<Caller> = {
  /**
   * `true`, a link's first opening of the replica: the writes the replica saved
   * keep their order, whatever that of the given ones (tabs send them again to a
   * hub that restarted, each its own), and go before those it lacks. `false`: the given list is the whole truth,
   * and saved writes it lacks are dropped. Left out (a hub from before
   * saved writes): the given ones run, and what else the replica saved stays
   * there untouched for a hub that knows of it.
   */
  adopt?: boolean;
  /** Saved writes made before this time, on the device's own clock, are too old to send: dropped and recorded as ended. */
  oldest?: number;
  /** Saved writes larger than this (`sizeOfWrite`) can't be sent: dropped and recorded as ended. */
  maxBytes?: number;
  /** Writes that went out while no replica could save that: they may have run, whatever the saved list says. */
  sent?: readonly string[];
  /** The session's caller: writes taken up from the replica run as it rather than as the caller saved with them. */
  caller?: Caller | null;
  now?: number;
};

export type ReplaceResult<Caller> = {
  /** The tables it changed. */
  tables: string[];
  /** The list as it is now, in order. */
  writes: ReplicaWrite<Caller>[];
  /** Every ended write the replica holds. */
  ended: LateOutcome[];
};

type RowState = { removed: true } | { removed: false; columns: string[]; row: Json[] };

/**
 * The writes a replica saved, with the given ones that it lacks. Each of those goes after every one given before it,
 * which it may build on, and no further ahead of the others than the ones given after it ask for.
 */
function withOthers<Write extends { id: string }>(saved: readonly Write[], given: readonly Write[]): Write[] {
  const places = new Map(saved.map(({ id }, place) => [id, place]));
  /** What goes right ahead of each saved write, and at the end. */
  const ahead: Write[][] = Array.from({ length: saved.length + 1 }, () => []);
  let after = 0;
  given.forEach((write, index) => {
    const place = places.get(write.id);
    if (place !== undefined) return void (after = Math.max(after, place + 1));
    let next = saved.length;
    for (const { id } of given.slice(index + 1)) {
      const later = places.get(id) ?? -1;
      if (later >= after && later < next) next = later;
    }
    ahead[next]!.push(write);
  });
  return ahead.flatMap((writes, place) => [...writes, ...saved.slice(place, place + 1)]);
}

/** A held value and a delta's: SQLite's integers past 2^53 come back as BigInt. */
const sameValue = (held: unknown, sent: Json) => {
  const value = bindable(sent);
  return typeof held === "bigint" ? Number(held) === value : held === value;
};

export class ReplicaWrites<Caller> {
  readonly #replica: Replica;
  #writes: ReplicaWrite<Caller>[] = [];

  constructor(replica: Replica) {
    this.#replica = replica;
  }

  /** The writes waiting for the object, in the order they were made. */
  get ids(): string[] {
    return this.#writes.map((write) => write.id);
  }

  /**
   * Runs a new write in the replica, in its own transaction. `keep`: list it
   * even if it doesn't run here (a write the hub already sent, handed over
   * from a restarted hub), so later rebases try it again. The list has it
   * with the schema version and life of the replica (`listed`).
   */
  write(runner: ReplicaRunner<Caller> | null, given: ReplicaWrite<Caller>, { keep = false }: { keep?: boolean } = {}): ReplicaWriteResult & { changedRows?: ChangedRows } {
    const { schemaVersion, life } = this.#replica;
    // One handed over was made earlier: its life is the one it says.
    const write = { schemaVersion, ...(life === null || keep ? {} : { life }), ...given };
    if (this.#writes.some((listed) => listed.id === write.id)) return { local: false, reason: "unavailable" };
    let listed = false;
    const result = this.#replica.rowChanges.record(() =>
      this.#replica.inTransaction(() => {
        const ran = this.#run(runner, write);
        listed = keep || (ran.local && "value" in ran);
        if (listed) {
          this.#replica.savedWrites.add(write);
          // It may have been open for long over an object that never changes, and goes with its writes once unused.
          this.#replica.touch();
        }
        return ran;
      }),
    );
    if (listed) this.#writes.push(write);
    return result;
  }

  /**
   * Replaces the list when a holder opens the replica: undoes every entry the
   * log holds, leftovers of a worker that died included, then runs the
   * writes in order. With `adopt`, the writes the replica saved come first,
   * but for those that can't be sent any more, and those given that were made
   * for another schema version are brought over as they are. Throws when `migrateWrite`
   * does: nothing has changed then, and the writes wait for code that can.
   */
  replace(runner: ReplicaRunner<Caller> | null, writes: readonly ReplicaWrite<Caller>[], options: ReplaceOptions<Caller> = {}): ReplaceResult<Caller> {
    const replica = this.#replica;
    const { adopt, oldest, maxBytes, sent, caller, now = Date.now() } = options;
    const over: LateOutcome[] = [];
    let list = [...writes];
    if (adopt) {
      const taken: ReplicaWrite<Caller>[] = [];
      const saved = replica.savedWrites.all<Caller>();
      const listed = new Map(saved.map((write) => [write.id, write]));
      // A tab that sends its write again doesn't say how its clock was corrected or what it was made for, nor, before a token came, as whom; the saved one does.
      // One it recorded as refused is over, though a tab that hadn't heard sent it to a hub that restarted.
      const refused = new Set(replica.savedWrites.ended().filter(({ outcome }) => outcome === "refused").map(({ id }) => id));
      // One it saved as sent may have run: the given list can be from before that.
      const known = writes
        .filter(({ id }) => !refused.has(id))
        .map((write) => ({ ...listed.get(write.id), ...write, ...(listed.get(write.id)?.sent ? { sent: true } : {}), caller: write.caller ?? listed.get(write.id)?.caller ?? null }));
      const others = new Map(known.filter((write) => write.schemaVersion !== undefined && write.schemaVersion !== replica.schemaVersion).map((write) => [write.id, write]));
      const given = new Map(known.filter((write) => !others.has(write.id)).map((write) => [write.id, write]));
      // One of those that it saved is taken as saved, but it may have gone out since, or been answered.
      const taking = saved.map((write) => {
        const now = others.get(write.id);
        others.delete(write.id);
        return now ? { ...write, sent: now.sent, ...(now.answeredAt === undefined ? {} : { answeredAt: now.answeredAt }) } : write;
      });
      for (const write of [...taking, ...others.values()]) {
        const again = given.get(write.id);
        if (again) {
          taken.push(again);
          continue;
        }
        const end = (outcome: "refused" | "expired", error?: WireError) =>
          over.push({
            id: write.id,
            method: write.method,
            madeAt: write.now,
            endedAt: now,
            // One an earlier visit may have sent may have run.
            outcome: write.sent === false && !sent?.includes(write.id) ? outcome : "unknown",
            ...(error ? { error } : {}),
          });
        // `now` is the object's time: the device may be days from it, and `oldest` is the device's.
        if (oldest !== undefined && write.now - (write.clockOffset ?? 0) < oldest) {
          end("expired");
          continue;
        }
        const moved = this.#migrated(runner, write);
        if (!moved) end("refused", { code: "too_old_schema" });
        else if (maxBytes !== undefined && sizeOfWrite(moved) > maxBytes) end("refused", { code: "too_large" });
        else taken.push(caller ? { ...moved, caller } : moved);
      }
      // Those of another version have their place among the given ones too.
      list = withOthers(taken, known.filter(({ id }) => !over.some((end) => end.id === id)));
    }
    let ended: LateOutcome[] = [];
    // Read before the commit too: a read that failed after it would say that nothing changed.
    const save = () => {
      if (adopt === undefined) for (const write of list) replica.savedWrites.add(write);
      else replica.savedWrites.replace(list);
      for (const outcome of over) replica.savedWrites.end(outcome);
      ended = replica.savedWrites.ended();
    };
    const tables = new Set<string>();
    replica.rowChanges.moved();
    try {
      replica.inTransaction(() => {
        for (const table of replica.undo.undoAll()) tables.add(table);
        save();
        this.#runAll(runner, list, tables);
      });
    } catch (error) {
      if (!(error instanceof UndoConflictError)) throw error;
      replica.reset();
      replica.inTransaction(save);
    }
    this.#writes = list;
    return { tables: [...tables], writes: list, ended };
  }

  /** A write as this code's methods take it, or null when it can't be brought over. */
  #migrated(runner: ReplicaRunner<Caller> | null, write: ReplicaWrite<Caller>): ReplicaWrite<Caller> | null {
    const { schemaVersion } = this.#replica;
    if (write.schemaVersion === undefined || write.schemaVersion === schemaVersion || !runner?.migrateWrite) return write;
    const from = { schemaVersion: write.schemaVersion, migrations: migrationsIn(write.schemaVersion) };
    const moved = runner.migrateWrite({ id: write.id, method: write.method, args: write.args, madeAt: write.now }, from);
    return moved && { ...write, method: moved.method, args: moved.args, schemaVersion };
  }

  /** The hub is about to send these: whoever takes them up later knows they may have run. */
  markSent(ids: readonly string[]) {
    const sent = new Set(ids);
    this.#replica.savedWrites.markSent(ids);
    this.#writes = this.#writes.map((write) => (sent.has(write.id) ? { ...write, sent: true } : write));
  }

  /** Takes writes off the list (their tabs were told they ended): undone, removed from the saved list, and the rest run again. Returns the tables it changed. */
  forget(runner: ReplicaRunner<Caller> | null, ids: readonly string[]): string[] {
    const gone = new Set(ids);
    return this.replace(
      runner,
      this.#writes.filter((write) => !gone.has(write.id)),
      { adopt: false },
    ).tables;
  }

  /** Writes listed before any token said who the person is are this caller's: they run now. Returns the tables it changed. */
  madeBy(runner: ReplicaRunner<Caller> | null, caller: Caller): string[] {
    if (this.#writes.every((write) => write.caller)) return [];
    return this.replace(
      runner,
      this.#writes.map((write) => (write.caller ? write : { ...write, caller })),
      { adopt: false },
    ).tables;
  }

  /** Every message waiting for the replica, in one transaction. */
  drain(runner: ReplicaRunner<Caller> | null, items: readonly ReplicaInboxItem[]): DrainResult {
    return this.#replica.rowChanges.record(() => this.#confirmInPlace(items) ?? this.#rebase(runner, items));
  }

  /**
   * A snapshot: its tables replace the replica's, so the log is emptied rather
   * than undone, and the waiting writes run again over it, in one
   * transaction. The tables the log named are reported as changed too.
   */
  applySnapshot(runner: ReplicaRunner<Caller> | null, snapshot: ReplicaSnapshot): SnapshotResult {
    return this.#replica.inTransaction(() => {
      const undone = this.#replica.undo.tables();
      this.#replica.undo.clear();
      const result = this.#replica.applySnapshot(snapshot);
      if (result.status !== "applied") return result;
      const tables = new Set([...result.tables, ...undone]);
      this.#runAll(runner, this.#writes, tables);
      return { ...result, tables: [...tables] };
    });
  }

  /** The parts the waiting writes need: without them, they wouldn't show. */
  needs(runner: ReplicaRunner<Caller> | null): Set<string> {
    const needed = new Set<string>();
    for (const { method, args } of this.#writes) {
      try {
        for (const key of runner?.needs?.(method, args) ?? []) needed.add(key);
      } catch {
        // It doesn't run here either.
      }
    }
    return needed;
  }

  /** A write as the list has it. */
  listed(id: string): ReplicaWrite<Caller> | undefined {
    return this.#writes.find((write) => write.id === id);
  }

  /** The first line of a snapshot in pages (`Replica.beginSnapshot`). The waiting writes stay listed. */
  beginSnapshot(start: SnapshotStart): SnapshotResult | null {
    return this.#replica.inTransaction(() => this.#replica.beginSnapshot(start));
  }

  /** The last line: the waiting writes run over the rows, as after a whole snapshot. */
  endSnapshot(runner: ReplicaRunner<Caller> | null, end: SnapshotEnd) {
    this.#replica.inTransaction(() => {
      this.#replica.endSnapshot(end);
      this.#runAll(runner, this.#writes, new Set());
    });
  }

  // ---- Internals ------------------------------------------------------------

  #rebase(runner: ReplicaRunner<Caller> | null, items: readonly ReplicaInboxItem[]): DrainResult {
    const replica = this.#replica;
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
      replica.inTransaction(() => {
        for (const table of replica.undo.undoAll()) tables.add(table);
        for (const item of items) {
          if (item.t === "refused") {
            settled.set(item.id, { id: item.id, ok: false, error: item.error });
          } else if (item.t === "answered") {
            // Without a version, the delta carrying the write came before its answer on the socket.
            answered.set(item.id, item.version ?? replica.version ?? Number.MAX_SAFE_INTEGER);
          } else if (item.t === "check") {
            if (!outOfStep) checked = replica.check(item);
          } else {
            const result = outOfStep ? null : replica.receive(item);
            if (result === null || result.status === "out-of-step") {
              outOfStep = true;
              // It says no less that these ran: they show until the replica has their version, and then end.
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
          if (!settled.has(write.id) && at !== undefined && replica.version !== null && replica.version >= at) settled.set(write.id, { id: write.id, ok: true });
          if (settled.has(write.id)) continue;
          remaining.push(at === undefined ? write : { ...write, answeredAt: at });
        }
        ended = this.#saveSettled(settled.values());
        this.#runAll(runner, remaining, tables);
      });
    } catch (error) {
      if (!(error instanceof UndoConflictError)) throw error;
      // The replica can't be trusted: emptied for a snapshot. The object's word on writes still stands.
      replica.reset();
      for (const item of items) {
        if (item.t === "refused") settled.set(item.id, { id: item.id, ok: false, error: item.error });
        else if (item.t === "delta") for (const id of item.applied) settled.set(id, { id, ok: true });
        // Any snapshot is read after the answer, so it holds the write.
        else if (item.t === "answered") answered.set(item.id, item.version ?? 0);
      }
      ended = replica.inTransaction(() => this.#saveSettled(settled.values()));
      this.#writes = this.#writes
        .filter((write) => !settled.has(write.id))
        .map((write) => (answered.has(write.id) ? { ...write, answeredAt: answered.get(write.id) } : write));
      return { status: "reset", version: null, tables: [], rows: [], deltas: false, settled: [...settled.values()], inPlace: false, ended };
    }
    this.#writes = remaining;
    return {
      status: outOfStep ? "out-of-step" : "applied",
      version: replica.shown,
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
    const saved = this.#replica.savedWrites;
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

  /** Whether the replica's rows already hold the write: the object answered it at a version the replica has reached (the next drain confirms it). */
  #contains(write: ReplicaWrite<Caller>): boolean {
    const version = this.#replica.version;
    return write.answeredAt !== undefined && version !== null && version >= write.answeredAt;
  }

  /** The fast path, or null when the messages need a rebase. */
  #confirmInPlace(items: readonly ReplicaInboxItem[]): DrainResult | null {
    const replica = this.#replica;
    if (items.length === 0 || replica.version === null || replica.listing || this.#writes.length === 0) return null;
    const deltas: DeltaMessage[] = [];
    for (const item of items) if (item.t === "delta") deltas.push(item);
    if (deltas.length === 0) return null;
    const listed = new Set(this.ids);
    const applied = deltas.flatMap((delta) => delta.applied).filter((id) => listed.has(id));
    const confirmed = new Set(applied);
    // Answers to the writes these deltas confirm add nothing; anything else needs the rebase.
    if (items.some((item) => item.t !== "delta" && !(item.t === "answered" && (confirmed.has(item.id) || !listed.has(item.id))))) return null;
    if (applied.length === 0 || applied.some((id, index) => this.#writes[index]?.id !== id)) return null;
    // The deltas must follow on from the replica's version.
    let version = replica.version;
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
    const later = replica.undo.touched(this.#writes.slice(applied.length).map((write) => write.id));
    for (const [key, { table, id, state }] of carried) {
      if (later.has(key) || !this.#holds(table, id, state)) return null;
    }
    for (const key of replica.undo.touched(applied)) if (!carried.has(key)) return null;
    replica.inTransaction(() => {
      replica.savedWrites.remove(applied);
      replica.undo.forget(applied);
      for (const delta of deltas) {
        if (replica.applyDelta(delta, { rowsHeld: true }).status !== "applied") throw new Error("A delta checked to follow on was out of step");
      }
    });
    this.#writes = this.#writes.slice(applied.length);
    return { status: "applied", version: replica.shown, tables: [], rows: [], deltas: true, settled: applied.map((id) => ({ id, ok: true })), inPlace: true, ended: [] };
  }

  /** Whether the replica holds the row as a delta carries it (or doesn't hold a removed one). */
  #holds(table: string, id: string, state: RowState): boolean {
    let shape;
    try {
      shape = this.#replica.shape(table);
    } catch {
      return false;
    }
    if (state.removed) return this.#replica.db.selectValue(`SELECT 1 FROM ${quote(table)} WHERE ${shape.match} = ?`, [id]) === undefined;
    if (state.columns.some((column) => !shape.columns.has(column) && !shape.generated.has(column))) return false;
    const held = this.#replica.db.selectArray(`SELECT ${state.columns.map(quote).join(", ")} FROM ${quote(table)} WHERE ${shape.match} = ?`, [id]) as
      | unknown[]
      | undefined;
    return held !== undefined && state.columns.every((_, index) => sameValue(held[index], state.row[index] ?? null));
  }

  /** Runs waiting writes over the rows, in order, but for those the rows already hold. */
  #runAll(runner: ReplicaRunner<Caller> | null, writes: readonly ReplicaWrite<Caller>[], tables: Set<string>) {
    if (writes.length === 0) return;
    this.#replica.undo.withHostRules(() => {
      for (const write of writes) {
        if (this.#contains(write)) continue;
        const result = this.#run(runner, write);
        if (result.local && "value" in result) for (const table of result.tables) tables.add(table);
      }
    });
  }

  /** One write in a savepoint inside the caller's transaction: kept when it ran, rolled back otherwise. */
  #run(runner: ReplicaRunner<Caller> | null, write: ReplicaWrite<Caller>): ReplicaWriteResult {
    const replica = this.#replica;
    const label = replica.label;
    if (!runner?.instant.includes(write.method)) return { local: false, reason: "no-method" };
    if (label === null) return { local: false, reason: "unavailable" };
    const kind = replica.object.slice(0, replica.object.indexOf("/"));
    const input = {
      objectName: replica.object.slice(kind.length + 1),
      role: label.slice(label.lastIndexOf(":") + 1),
      method: write.method,
      args: write.args,
      caller: write.caller,
      id: write.id,
      now: write.now,
      scopes: replica.scopes,
    };
    replica.db.exec("SAVEPOINT instant_write");
    let result: ReplicaWriteResult;
    let failure: unknown = new Error("SQLite ended the transaction as a write ran in it");
    try {
      result = replica.undo.record(write.id, () => runner.write(replica.storage(), input));
    } catch (error) {
      failure = error;
      result = { local: false, reason: "unavailable" };
    }
    // The disk failed. What the caller did before is taken back too, so this isn't about one write.
    if (!replica.inOpenTransaction) throw failure;
    if (result.local && "value" in result) replica.db.exec("RELEASE instant_write");
    else replica.db.exec("ROLLBACK TO instant_write; RELEASE instant_write");
    return result;
  }
}
