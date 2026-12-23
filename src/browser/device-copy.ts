import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import {
  Checksum,
  MAX_SYNC_ROW_IDS,
  SYNC_PROTOCOL,
  type CheckMessage,
  type Clock,
  type CopyMigrations,
  type CopyObject,
  type DeltaMessage,
  type RowsMessage,
  type SyncMessage,
  type SyncSnapshot as CopySnapshot,
  type SyncTableChanges,
  type VisibleMessage,
} from "../core/index.js";
import { clearTables, quote, readShape, TableWriter, type TableShape } from "./copy-tables.js";
import { addClockOffset, installSavedWrites, SavedWrites } from "./saved-writes.js";
import { savepoint, transaction } from "./transactions.js";
import { installUndoLog, UndoLog } from "./undo-log.js";
import { deviceStorage, type DeviceSqlStorage } from "./wasm-storage.js";

/**
 * One person's copy of one object:
 * the object's tables, made by its migrations, and a header row in `_copy`.
 * It applies the object's sync messages, each in one transaction that also
 * saves the version a later `sync` resumes from. Messages come from the
 * transport in the order the socket delivered them.
 *
 * Versions:
 * - `version`: what the rows show, the last version received. Reads
 *   compare it with a loader's first result.
 * - `savedVersion`: what the next `sync` sends, saved in `_copy`. It trails
 *   `version`: an object sends a commit's `delta` and then `visible` for
 *   tables depending on what it wrote, and a copy that saved the delta's
 *   version and closed before the `visible` would never be sent it again.
 *   So the saved version is the `from` of the last delta that moved the
 *   version (all of that commit's messages came before it), and it stays
 *   put while rows asked for after a `visible` are still out (`pending`).
 *   After a catch-up past the log, which is `visible` for every table, it
 *   moves on once those rows are here.
 *   Replaying from a trailing version is harmless: deltas carry rows as
 *   they are now, removals of rows not held are ignored.
 */

export type { CopyMigrations, CopyObject, CopySnapshot, DeltaMessage, RowsMessage, SyncMessage, VisibleMessage };

export type CopyHeader = {
  person: string;
  /** `<kind>/<name>`. */
  object: string;
  /** The schema version of the code that built the tables (`syncSchemaVersion`). */
  schemaVersion: string;
  /** The rows' label, `<schema version>:<role>` (`syncCopySchema`), or null before the first snapshot. */
  label: string | null;
  /** The saved version; null before the first snapshot. */
  version: number | null;
  createdAt: number;
  usedAt: number;
};

export type SnapshotResult =
  | { status: "applied"; version: number; tables: string[] }
  /** The snapshot was built for other code: the copy is emptied and needs a reload or a newer object. */
  | { status: "schema-mismatch"; schema: string; expected: string };

export type DeltaResult =
  /** `applied`: the person's mutation IDs the delta contains; `tables`: tables whose rows changed. */
  | { status: "applied"; applied: string[]; version: number; tables: string[] }
  /** Not applied: the delta doesn't start at the copy's version. Send `syncMessage()` again. */
  | { status: "out-of-step"; from: number; expected: number | null };

/** A table whose rows aren't the object's, and how many each holds: never which. */
export type CheckMismatch = { table: string; server: number; replica: number };
export type CheckResult = { version: number; mismatches: CheckMismatch[] };

export type VisibleResult =
  /** `rows`: the `rows` messages to send for rows the copy lacks or holds older. */
  { status: "applied"; version: number; tables: string[]; rows: RowsMessage[] } | { status: "out-of-step"; version: number; expected: number | null };

/**
 * The copy's own layout (`_copy`, `_undo`, `_undo_state`, the undo triggers,
 * and since 3 `_pending` and `_pending_ended`, `saved-writes.ts`). A copy of
 * layout 2 is upgraded in place when it opens (`upgradeCopy`). One of a later
 * release (`isLater`), which a page meets after a rollback, or a tab left open
 * across a deploy, is rebuilt with the writes that wait in it. One of any
 * other layout is rebuilt. A column that code of the same layout can do
 * without (`_pending.clock_offset`) is added without a new number.
 */
export const COPY_FORMAT = 3;
/** The layout before saved writes: the same tables without them. */
const UPGRADABLE_FORMAT = 2;

const HEADER_TABLE = `CREATE TABLE _copy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  person TEXT NOT NULL,
  object TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  label TEXT,
  version INTEGER,
  created_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL
)`;

export const objectKey = (object: CopyObject) => `${object.kind}/${object.name}`;

/** The schema version in a label (`syncCopySchema`: the role, after the last colon, has none). */
export function labelSchemaVersion(label: string): string {
  const at = label.lastIndexOf(":");
  return at < 0 ? label : label.slice(0, at);
}

/** Whether a later release made the file: this one can't use it, and can read its header and the writes that wait in it. */
export const isLater = (db: Database): boolean => Number(db.selectValue("PRAGMA user_version")) > COPY_FORMAT;

/** Brings a copy of the layout before saved writes up to this one, in one transaction, and adds what this layout gained since; other layouts are left as they are. */
export function upgradeCopy(db: Database) {
  const format = Number(db.selectValue("PRAGMA user_version"));
  if (format === COPY_FORMAT) return addClockOffset(db);
  if (format !== UPGRADABLE_FORMAT) return;
  transaction(db, () => {
    installSavedWrites(db);
    db.exec(`PRAGMA user_version = ${COPY_FORMAT}`);
  });
}

/** The copy's header, or null when the database isn't a copy of this layout, of the one it upgrades from or of a later one. */
export function readHeader(db: Database): CopyHeader | null {
  const format = Number(db.selectValue("PRAGMA user_version"));
  if (format < UPGRADABLE_FORMAT) return null;
  // Layout 4 (0.3) has these columns in `_replica`, and later ones keep them there.
  const table = format > COPY_FORMAT && db.selectValue("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_replica'") ? "_replica" : "_copy";
  const row = db.selectObject(`SELECT person, object, schema_version, label, version, created_at, used_at FROM ${table} WHERE id = 1`) as
    | { person: string; object: string; schema_version: string; label: string | null; version: number | null; created_at: number; used_at: number }
    | undefined;
  if (!row) return null;
  return {
    person: row.person,
    object: row.object,
    schemaVersion: row.schema_version,
    label: row.label,
    version: row.version,
    createdAt: row.created_at,
    usedAt: row.used_at,
  };
}

/** The comment that marks a migration statement for objects alone. */
export const OBJECT_ONLY = "-- objects only";

export class CopyMigrationError extends Error {
  constructor(
    readonly tag: string,
    cause: unknown,
  ) {
    super(`Migration ${tag} failed on a device copy: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "CopyMigrationError";
  }
}

/**
 * Builds a copy in an empty database, in one transaction: the object's
 * migrations make its tables, then the undo log with a trigger set per table
 * (`undo-log.ts`), then the header. Migrations run only on an empty
 * database: a copy built by other code is replaced, never migrated.
 *
 * `carry` puts in the writes that waited in a file it takes the place of.
 *
 * A statement marked `OBJECT_ONLY` writes to a table only objects have (a
 * job in `_jobs`, say) and is left out here.
 */
export function createCopy(db: Database, header: NewCopyHeader, migrations: CopyMigrations, carry?: () => void) {
  transaction(db, () => {
    buildCopy(db, header, migrations);
    carry?.();
  });
}

type NewCopyHeader = Omit<CopyHeader, "label" | "version" | "usedAt">;

/**
 * Builds a copy in place of one that other code made, in its own file and
 * one transaction: the writes that wait in the old one (`carry` puts them
 * into the new) exist nowhere else, so there is no moment without them.
 */
export function rebuildCopy(db: Database, header: NewCopyHeader, migrations: CopyMigrations, carry: () => void) {
  transaction(db, () => {
    const named = (type: string) =>
      // Virtual tables first: those they keep their data in go with them.
      db.selectValues("SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY sql LIKE 'CREATE VIRTUAL%' DESC", [type]) as string[];
    for (const view of named("view")) db.exec(`DROP VIEW ${quote(view)}`);
    for (const table of named("table")) db.exec(`DROP TABLE IF EXISTS ${quote(table)}`);
    buildCopy(db, header, migrations);
    carry();
  });
}

function buildCopy(db: Database, header: NewCopyHeader, migrations: CopyMigrations) {
  for (const entry of migrations.journal.entries) {
    const text = migrations.migrations[`m${String(entry.idx).padStart(4, "0")}`];
    if (text === undefined) throw new CopyMigrationError(entry.tag, new Error("missing from the bundle"));
    try {
      for (const statement of text.split("--> statement-breakpoint")) {
        if (statement.trim() && !statement.includes(OBJECT_ONLY)) db.exec(statement);
      }
    } catch (error) {
      throw new CopyMigrationError(entry.tag, error);
    }
  }
  installUndoLog(db, (table) => readShape(db, table));
  installSavedWrites(db);
  db.exec(HEADER_TABLE);
  db.exec({
    sql: "INSERT INTO _copy (id, person, object, schema_version, label, version, created_at, used_at) VALUES (1, ?, ?, ?, NULL, NULL, ?, ?)",
    bind: [header.person, header.object, header.schemaVersion, header.createdAt, header.createdAt],
  });
  db.exec(`PRAGMA user_version = ${COPY_FORMAT}`);
}

export type DeviceCopyOptions = {
  path: string;
  header: CopyHeader;
  now: Clock;
  /** Called once when the copy closes (the store forgets it and closes the file). */
  onClose: (copy: DeviceCopy) => void;
};

export class CopyClosedError extends Error {
  constructor() {
    super("The device copy is closed");
    this.name = "CopyClosedError";
  }
}

export class DeviceCopy {
  readonly db: Database;
  readonly path: string;
  readonly person: string;
  readonly object: string;
  readonly schemaVersion: string;
  readonly createdAt: number;
  readonly #sqlite3: Sqlite3Static;
  readonly #now: Clock;
  readonly #onClose: (copy: DeviceCopy) => void;
  #label: string | null;
  #saved: number | null;
  /** The last version received: what the rows show. */
  #stream: number | null;
  /** Every message of every commit up to this version has been applied. */
  #proven: number | null;
  /** A `visible` that moved the version without deltas (a catch-up past the log): held rows are current only as of `from`. */
  #jump: { from: number; to: number } | null = null;
  /** Row IDs asked for with `rows` and not answered yet, per table. */
  #pending = new Map<string, Set<string>>();
  #shapes = new Map<string, TableShape>();
  #storage: DeviceSqlStorage | null = null;
  #undo: UndoLog | null = null;
  #savedWrites: SavedWrites | null = null;
  #closed = false;

  constructor(sqlite3: Sqlite3Static, db: Database, options: DeviceCopyOptions) {
    const { header } = options;
    this.#sqlite3 = sqlite3;
    this.db = db;
    this.path = options.path;
    this.person = header.person;
    this.object = header.object;
    this.schemaVersion = header.schemaVersion;
    this.createdAt = header.createdAt;
    this.#now = options.now;
    this.#onClose = options.onClose;
    this.#label = header.label;
    this.#saved = header.version;
    this.#stream = header.version;
    this.#proven = header.version;
  }

  /** The rows' label (`<schema version>:<role>`), or null before the first snapshot. */
  get label(): string | null {
    return this.#label;
  }

  /** The version the rows show. */
  get version(): number | null {
    return this.#stream;
  }

  /** The version saved for the next `sync`. */
  get savedVersion(): number | null {
    return this.#saved;
  }

  /** Row IDs asked for with `rows` and not yet answered. */
  get pending(): number {
    let count = 0;
    for (const ids of this.#pending.values()) count += ids.size;
    return count;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The undo log of instant writes waiting for the object (`undo-log.ts`). */
  get undo(): UndoLog {
    this.#assertOpen();
    this.#undo ??= new UndoLog(this.db, (table) => this.shape(table), this.#sqlite3);
    return this.#undo;
  }

  /** The waiting writes as the copy saves them (`saved-writes.ts`). */
  get savedWrites(): SavedWrites {
    this.#assertOpen();
    this.#savedWrites ??= new SavedWrites(this.db);
    return this.#savedWrites;
  }

  /**
   * Runs `run` in one transaction, for a rebase (undo, deltas,
   * writes run again, then one commit). If it throws, the transaction rolls
   * back and so does what the copy remembers about versions and asked rows.
   */
  inTransaction<T>(run: () => T): T {
    this.#assertOpen();
    const saved = {
      label: this.#label,
      saved: this.#saved,
      stream: this.#stream,
      proven: this.#proven,
      jump: this.#jump,
      pending: new Map([...this.#pending].map(([table, ids]) => [table, new Set(ids)])),
    };
    try {
      return transaction(this.db, run);
    } catch (error) {
      this.#label = saved.label;
      this.#saved = saved.saved;
      this.#stream = saved.stream;
      this.#proven = saved.proven;
      this.#jump = saved.jump;
      this.#pending = saved.pending;
      throw error;
    }
  }

  /** Whether the transaction it was in is still open: SQLite ends one by itself when the disk fails. */
  get inOpenTransaction(): boolean {
    this.#assertOpen();
    return this.#sqlite3.capi.sqlite3_get_autocommit(this.db.pointer!) === 0;
  }

  /** The database as the object's storage, for Drizzle's `durable-sqlite` driver. */
  storage(): DeviceSqlStorage {
    this.#assertOpen();
    this.#storage ??= deviceStorage(this.#sqlite3, this.db);
    return this.#storage;
  }

  /**
   * The `sync` to send on a new socket or after `out-of-step`: the label and
   * saved version, or no version before the first snapshot. Forgets rows
   * asked for on an earlier socket; the catch-up asks again.
   */
  syncMessage(): SyncMessage {
    this.#assertOpen();
    this.#pending.clear();
    this.#jump = null;
    this.#stream = this.#saved;
    this.#proven = this.#saved;
    return { t: "sync", protocol: SYNC_PROTOCOL, schema: this.#label ?? this.schemaVersion, version: this.#label === null ? null : this.#saved };
  }

  /**
   * A snapshot fetched over HTTP after the object's `snapshot` message: every
   * listed table's rows are replaced, and the label and version saved. A
   * label for another role first empties every table; one for another
   * schema empties the copy and isn't applied.
   */
  applySnapshot(snapshot: CopySnapshot): SnapshotResult {
    this.#assertOpen();
    const schema = labelSchemaVersion(snapshot.schema);
    if (schema !== this.schemaVersion) {
      this.reset();
      return { status: "schema-mismatch", schema: snapshot.schema, expected: this.schemaVersion };
    }
    const changed = new Set<string>();
    this.#write(() => {
      if (this.#label !== null && this.#label !== snapshot.schema) for (const table of clearTables(this.db)) changed.add(table);
      for (const incoming of snapshot.tables) {
        const writer = new TableWriter(this.#sqlite3, this.db, this.#shape(incoming.table));
        try {
          if (writer.clear()) changed.add(incoming.table);
          if (writer.upsert(incoming)) changed.add(incoming.table);
        } finally {
          writer.finish();
        }
      }
      this.#saveHeader(snapshot.schema, snapshot.version);
    });
    this.#label = snapshot.schema;
    this.#saved = this.#stream = this.#proven = snapshot.version;
    this.#pending.clear();
    this.#jump = null;
    return { status: "applied", version: snapshot.version, tables: [...changed] };
  }

  /**
   * A `delta`: removals (of rows held; others are ignored), then upserts,
   * per table. It applies when it starts at the copy's version; a delta with
   * `from` equal to `to` (the rest of a split change, or a `rows` answer)
   * applies whatever the version. `rowsHeld`: the copy already holds every
   * row as the delta carries it (an instant write confirmed in place),
   * so only the version moves.
   */
  applyDelta(delta: DeltaMessage, { rowsHeld = false }: { rowsHeld?: boolean } = {}): DeltaResult {
    this.#assertOpen();
    const moves = delta.from !== delta.to;
    if (this.#stream === null || (moves && delta.from !== this.#stream)) return { status: "out-of-step", from: delta.from, expected: this.#stream };
    const changed = new Set<string>();
    const answered = new Map<string, string[]>();
    let proven = moves ? Math.max(this.#proven ?? delta.from, delta.from) : this.#proven;
    let saved = this.#saved;
    let landed = false;
    this.#write(() => {
      for (const change of delta.tables) this.#applyChange(change, changed, answered, rowsHeld);
      const settled = this.#settled(answered);
      // After a jump, the object sends the list of every table in one go, then the rows asked for: with none left out, the catch-up is whole.
      landed = !moves && settled && this.#jump?.to === delta.to;
      if (landed) proven = delta.to;
      saved = settled ? proven : this.#saved;
      this.#saveHeader(this.#label, saved);
    });
    if (moves) {
      this.#stream = delta.to;
      this.#jump = null;
    }
    if (landed) this.#jump = null;
    this.#proven = proven;
    this.#saved = saved;
    this.#forgetPending(answered);
    return { status: "applied", applied: delta.applied, version: this.#stream, tables: [...changed] };
  }

  /**
   * A `visible`: held rows of the table that aren't listed are dropped, and
   * rows the copy lacks or holds older than listed are asked for. A row
   * asked for before and not here yet stays asked for: a commit in between
   * makes the version look newer than the row held. The saved version stays
   * put until every asked row has come.
   */
  applyVisible(visible: VisibleMessage): VisibleResult {
    this.#assertOpen();
    if (this.#stream === null || visible.version < this.#stream) return { status: "out-of-step", version: visible.version, expected: this.#stream };
    const shape = this.#shape(visible.table);
    // After a jump, rows held from before it are only known current as of where it started.
    const jump = visible.version > this.#stream ? { from: this.#jump?.from ?? this.#stream, to: visible.version } : this.#jump;
    const current = jump?.from ?? this.#stream;
    const listed = new Map(visible.rows);
    const asked = this.#pending.get(visible.table) ?? new Set<string>();
    const changed: string[] = [];
    let need: string[] = [];
    let saved = this.#saved;
    this.#write(() => {
      const writer = new TableWriter(this.#sqlite3, this.db, shape);
      if (writer.keepOnly([...listed.keys()])) changed.push(visible.table);
      const held = writer.heldIds();
      need = [...listed].filter(([id, version]) => !held.has(id) || version > current || asked.has(id)).map(([id]) => id);
      const others = [...this.#pending].some(([table, ids]) => table !== visible.table && ids.size > 0);
      saved = !others && need.length === 0 ? this.#proven : this.#saved;
      this.#saveHeader(this.#label, saved);
    });
    const ask = need.filter((id) => !asked.has(id));
    if (need.length) this.#pending.set(visible.table, new Set(need));
    else this.#pending.delete(visible.table);
    this.#stream = visible.version;
    this.#jump = jump;
    this.#saved = saved;
    const rows: RowsMessage[] = [];
    for (let start = 0; start < ask.length; start += MAX_SYNC_ROW_IDS)
      rows.push({ t: "rows", table: visible.table, ids: ask.slice(start, start + MAX_SYNC_ROW_IDS) });
    return { status: "applied", version: visible.version, tables: changed, rows };
  }

  /** Whether every row it asked for has come: only then do the rows show one version. */
  get whole(): boolean {
    return this.#stream !== null && this.#pending.size === 0 && this.#jump === null;
  }

  /**
   * Compares the rows with what the object says they are at its version, with
   * no write of the copy's own among them (`CopyWrites` undoes those first).
   * Null when the copy isn't whole at that version.
   */
  check(message: CheckMessage): CheckResult | null {
    this.#assertOpen();
    if (!this.whole || message.version !== this.#stream) return null;
    const mismatches: CheckMismatch[] = [];
    for (const { table, columns, count, hash } of message.tables) {
      const { rowId } = this.#shape(table);
      const sum = new Checksum();
      this.db.exec({
        sql: `SELECT ${[rowId, ...columns.map(quote)].join(", ")} FROM ${quote(table)}`,
        rowMode: "array",
        callback: ([id, ...values]) => sum.add(String(id), values),
      });
      if (sum.value.count !== count || sum.value.hash !== hash) mismatches.push({ table, server: count, replica: sum.value.count });
    }
    return { version: message.version, mismatches };
  }

  /** Applies a `delta` or `visible`. */
  receive(message: DeltaMessage | VisibleMessage): DeltaResult | VisibleResult {
    return message.t === "delta" ? this.applyDelta(message) : this.applyVisible(message);
  }

  /** Empties every table and the undo log, and forgets the label and version: the next `sync` asks for a snapshot. The saved writes stay: they run again over it. */
  reset() {
    this.#assertOpen();
    this.#write(() => {
      this.undo.clear();
      clearTables(this.db);
      this.#saveHeader(null, null);
    });
    this.#label = null;
    this.#saved = this.#stream = this.#proven = null;
    this.#pending.clear();
    this.#jump = null;
  }

  /** Closes the copy; the store closes its file. Further calls throw `CopyClosedError`. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose(this);
  }

  // ---- Internals ------------------------------------------------------------

  #assertOpen() {
    if (this.#closed) throw new CopyClosedError();
  }

  /** A table's columns and key (`pragma_table_info`), read once. */
  shape(table: string): TableShape {
    return this.#shape(table);
  }

  #shape(table: string): TableShape {
    let shape = this.#shapes.get(table);
    if (!shape) {
      shape = readShape(this.db, table);
      this.#shapes.set(table, shape);
    }
    return shape;
  }

  /**
   * One transaction, or a savepoint inside one the caller opened
   * (`inTransaction`: a rebase applies deltas between undoing and redoing
   * writes). The copy's version fields change after it is
   * released; `inTransaction` puts them back if the whole rolls back.
   */
  #write(run: () => void) {
    savepoint(this.db, run);
  }

  #applyChange(change: SyncTableChanges, changed: Set<string>, answered: Map<string, string[]>, rowsHeld: boolean) {
    if (!rowsHeld) {
      const writer = new TableWriter(this.#sqlite3, this.db, this.#shape(change.table));
      try {
        if (writer.remove(change.remove) > 0) changed.add(change.table);
        if (writer.upsert(change.upsert) > 0) changed.add(change.table);
      } finally {
        writer.finish();
      }
    }
    answered.set(change.table, [...(answered.get(change.table) ?? []), ...change.upsert.ids, ...change.remove]);
  }

  /** Whether no asked row is still out once these IDs have come. */
  #settled(answered: Map<string, string[]>): boolean {
    for (const [table, ids] of this.#pending) {
      const came = new Set(answered.get(table) ?? []);
      for (const id of ids) if (!came.has(id)) return false;
    }
    return true;
  }

  #forgetPending(answered: Map<string, string[]>) {
    for (const [table, ids] of answered) {
      const asked = this.#pending.get(table);
      if (!asked) continue;
      for (const id of ids) asked.delete(id);
      if (asked.size === 0) this.#pending.delete(table);
    }
  }

  #saveHeader(label: string | null, version: number | null) {
    this.db.exec({ sql: "UPDATE _copy SET label = ?, version = ?, used_at = ? WHERE id = 1", bind: [label, version, this.#now()] });
  }
}
