import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { quote, rowIdSql, userTables, type TableShape } from "./copy-tables.js";

/**
 * The undo log of instant writes in a copy: how to take back each write still waiting for the
 * object, kept in the copy itself and written in the write's own
 * transaction, so a worker that dies with writes waiting leaves a copy that
 * knows them.
 *
 * - `_undo (seq, write_id, tbl, op, pk, old)`: one entry per row a write
 *   changed. `op` is `i` (inserted: undo deletes it), `u` (updated: undo
 *   puts `old` back) or `d` (deleted: undo inserts `old`); `pk` is the row's
 *   ID as sync messages name it (`rowIdSql`; for an update, its ID after the
 *   write); `old` is the row before, as `json_object`.
 * - `_undo_state`: one row naming the write being recorded, or none. The
 *   triggers record only while it names one, so applying snapshots and
 *   deltas records nothing.
 * - The host's own triggers and CHECKs work in that time alone too
 *   (`setHostRules`).
 * - Triggers: `AFTER INSERT/UPDATE/DELETE` on every table of the copy, made
 *   with its tables (`installUndoLog`, from `createCopy`). A write to a table
 *   without a rule for the copy's role is refused by the device code
 *   (`unruled`) and rolled back, so logging every table costs nothing more.
 *   Copies are built again rather than migrated, so the triggers never
 *   meet another schema.
 * - Undo runs newest first, and each step must change exactly one row;
 *   otherwise `UndoConflictError`, and the copy is emptied for a snapshot.
 *
 * Not covered: rows that hold a BLOB (`old` is JSON, which has none, and the
 * object can't send one either) and tables with more columns than SQLite's
 * function argument limit. A write that changes or deletes such a row fails
 * in the copy and goes to the object as a confirmed write; one that inserts
 * it runs, since undoing that needs no old row.
 */

/** Undo met a row that isn't as its write left it: the copy can't be trusted and is emptied for a snapshot. */
export class UndoConflictError extends Error {
  constructor(
    readonly table: string,
    readonly op: string,
  ) {
    super(`Undoing a write found a row in "${table}" that wasn't as the write left it (${op})`);
    this.name = "UndoConflictError";
  }
}

const RECORDING = "EXISTS (SELECT 1 FROM _undo_state)";

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const jsonPath = (column: string) => literal(`$."${column}"`);

const hasPrimaryKey = (db: Database, table: string) => Number(db.selectValue("SELECT count(*) FROM pragma_table_info(?) WHERE pk > 0", [table])) > 0;

/** Creates the undo log and its triggers on every table of a copy being built that has a primary key. */
export function installUndoLog(db: Database, shapeOf: (table: string) => TableShape) {
  const tables = userTables(db);
  db.exec(
    "CREATE TABLE _undo (seq INTEGER PRIMARY KEY AUTOINCREMENT, write_id TEXT NOT NULL, tbl TEXT NOT NULL, op TEXT NOT NULL CHECK (op IN ('i', 'u', 'd')), pk TEXT NOT NULL, old TEXT)",
  );
  db.exec("CREATE TABLE _undo_state (id INTEGER PRIMARY KEY CHECK (id = 1), write_id TEXT NOT NULL)");
  for (const table of tables) {
    // Tables without primary keys have no visibility rule. A write that
    // touches one cannot be applied locally and is rolled back.
    if (!hasPrimaryKey(db, table)) continue;
    const shape = shapeOf(table);
    const columns = [...shape.columns.keys()];
    const json = (ref: string) => `json_object(${columns.map((column) => `${literal(column)}, ${ref}.${quote(column)}`).join(", ")})`;
    // Said outright: `json_object` refuses most BLOBs, but reads one that happens to be valid JSONB as the JSON it encodes.
    const noBlobs = `SELECT RAISE(ABORT, 'a row that holds a BLOB can''t be undone') WHERE 'blob' IN (${columns.map((column) => `typeof(OLD.${quote(column)})`).join(", ")});`;
    const log = (op: string, pk: string, old: string) =>
      `INSERT INTO _undo (write_id, tbl, op, pk, old) SELECT write_id, ${literal(table)}, '${op}', ${pk}, ${old} FROM _undo_state;`;
    const trigger = (op: string, event: string, body: string) =>
      db.exec(`CREATE TRIGGER ${quote(`_undo_${table}_${op}`)} AFTER ${event} ON ${quote(table)} WHEN ${RECORDING} BEGIN ${body} END`);
    trigger("i", "INSERT", log("i", rowIdSql(shape.key, "NEW"), "NULL"));
    trigger("u", "UPDATE", noBlobs + log("u", rowIdSql(shape.key, "NEW"), json("OLD")));
    trigger("d", "DELETE", noBlobs + log("d", rowIdSql(shape.key, "OLD"), json("OLD")));
  }
}

/**
 * Turns the triggers and CHECKs of the host's migrations on or off. In a
 * copy they are on only while a write runs there. The object's rows have
 * been through both: a trigger run again over them, or over rows that are
 * put back, would change what the object sent. And a CHECK may refuse a row
 * for a column its role isn't sent, which holds a filler.
 */
export function setHostRules({ capi }: Pick<Sqlite3Static, "capi">, db: Database, on: boolean) {
  db.checkRc(capi.sqlite3_db_config(db.pointer!, capi.SQLITE_DBCONFIG_ENABLE_TRIGGER, on ? 1 : 0, 0));
  db.checkRc(capi.sqlite3_exec(db.pointer!, `PRAGMA ignore_check_constraints = ${on ? "OFF" : "ON"}`, 0, 0, 0));
}

/** A copy's undo log; the copy owns the transaction around each call. */
export class UndoLog {
  readonly #db: Database;
  readonly #shapeOf: (table: string) => TableShape;
  readonly #sqlite3: Pick<Sqlite3Static, "capi"> | undefined;
  /** Whether they are on. */
  #hostRules = false;

  /** `sqlite3`: to turn the host's rules on for a write. Without it they are left as they are. */
  constructor(db: Database, shapeOf: (table: string) => TableShape, sqlite3?: Pick<Sqlite3Static, "capi">) {
    this.#db = db;
    this.#shapeOf = shapeOf;
    this.#sqlite3 = sqlite3;
  }

  /** Runs `run` with the host's triggers and CHECKs on. Around several writes, they are turned on and off once: each time, SQLite prepares its statements again. */
  withHostRules<T>(run: () => T): T {
    if (this.#hostRules || !this.#sqlite3) return run();
    this.#hostRules = true;
    try {
      setHostRules(this.#sqlite3, this.#db, true);
      return run();
    } finally {
      this.#hostRules = false;
      setHostRules(this.#sqlite3, this.#db, false);
    }
  }

  /** Runs `write` with its changes recorded under `writeId`, by the host's rules. */
  record<T>(writeId: string, write: () => T): T {
    this.#db.exec({ sql: "INSERT OR REPLACE INTO _undo_state (id, write_id) VALUES (1, ?)", bind: [writeId] });
    try {
      return this.withHostRules(write);
    } finally {
      this.#db.exec("DELETE FROM _undo_state");
    }
  }

  /** IDs of the writes with entries, oldest first: the writes whose effects the copy shows. */
  writes(): string[] {
    return this.#db.selectValues("SELECT write_id FROM _undo GROUP BY write_id ORDER BY min(seq)") as string[];
  }

  /** The tables entries name. */
  tables(): string[] {
    return this.#db.selectValues("SELECT DISTINCT tbl FROM _undo ORDER BY tbl") as string[];
  }

  /**
   * Undoes every entry, newest first, and empties the log. Returns the
   * tables it changed. Throws `UndoConflictError` when a step doesn't change
   * exactly one row; the caller's transaction then rolls back.
   */
  undoAll(): string[] {
    const entries = this.#db.selectArrays("SELECT tbl, op, pk, old FROM _undo ORDER BY seq DESC") as [string, string, string, string | null][];
    const tables = new Set<string>();
    for (const [table, op, pk, old] of entries) {
      let changed: number;
      try {
        this.#db.exec({ sql: this.#undoSql(table, op), bind: op === "i" ? [pk] : [pk, old] });
        changed = this.#db.changes();
      } catch (error) {
        // No memory, a failed disk or a full one: that says nothing about the row.
        if ([7, 10, 13].includes(((error as { resultCode?: number }).resultCode ?? 0) & 0xff)) throw error;
        // A reinserted row that clashes with one there now.
        changed = 0;
      }
      if (changed !== 1) throw new UndoConflictError(table, op);
      tables.add(table);
    }
    this.clear();
    return [...tables];
  }

  /** The rows (`table\nid`) these writes changed. */
  touched(writeIds: readonly string[]): Set<string> {
    if (writeIds.length === 0) return new Set();
    const rows = this.#db.selectArrays("SELECT DISTINCT tbl, pk FROM _undo WHERE write_id IN (SELECT value FROM json_each(?))", [JSON.stringify(writeIds)]) as [
      string,
      string,
    ][];
    return new Set(rows.map(([table, pk]) => `${table}\n${pk}`));
  }

  /** Drops these writes' entries without undoing them (confirmed in place). */
  forget(writeIds: readonly string[]) {
    if (writeIds.length) this.#db.exec({ sql: "DELETE FROM _undo WHERE write_id IN (SELECT value FROM json_each(?))", bind: [JSON.stringify(writeIds)] });
  }

  /** Empties the log without undoing (the copy's rows are being replaced). */
  clear() {
    this.#db.exec("DELETE FROM _undo");
    this.#db.exec("DELETE FROM _undo_state");
  }

  #undoSql(table: string, op: string): string {
    const shape = this.#shapeOf(table);
    const columns = [...shape.columns.keys()];
    const value = (column: string) => `json_extract(?2, ${jsonPath(column)})`;
    switch (op) {
      case "i":
        return `DELETE FROM ${quote(table)} WHERE ${shape.match} = ?1`;
      case "u":
        return `UPDATE ${quote(table)} SET ${columns.map((column) => `${quote(column)} = ${value(column)}`).join(", ")} WHERE ${shape.match} = ?1`;
      case "d":
        return `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(value).join(", ")})`;
      default:
        throw new UndoConflictError(table, op);
    }
  }
}
