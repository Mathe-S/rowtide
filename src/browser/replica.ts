import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import {
  Checksum,
  MAX_SYNC_ROW_IDS,
  scopeKey,
  scopeOf,
  SYNC_PROTOCOL,
  type CheckMessage,
  type Clock,
  type ReplicaMigrations,
  type ReplicaObject,
  type DeltaMessage,
  type FollowedMessage,
  type RowsMessage,
  type SyncMessage,
  type SyncSnapshot as ReplicaSnapshot,
  type SnapshotLine,
  type SnapshotTable,
  type SyncTableChanges,
  type UnfollowedMessage,
  type VisibleMessage,
} from "../core/index.js";
import { clearTable, quote, readShape, TableWriter, userTables, type TableShape } from "./replica-tables.js";
import { RowChanges } from "./row-changes.js";
import { addWriteColumns, installSavedWrites, SavedWrites } from "./saved-writes.js";
import { outsideTransaction, savepoint, transaction, type SqliteCalls } from "./transactions.js";
import { installUndoLog, UndoLog } from "./undo-log.js";
import { deviceStorage, type DeviceSqlStorage } from "./wasm-storage.js";

/**
 * One person's replica of one object:
 * the object's tables, made by its migrations, and a header row in `_replica`.
 * It applies the object's sync messages, each in one transaction that also
 * saves the version a later `sync` resumes from. Messages come from the
 * transport in the order the socket delivered them.
 *
 * Versions:
 * - `version`: what the rows show, the last version received. Reads
 *   compare it with a loader's first result.
 * - `savedVersion`: what the next `sync` sends, saved in `_replica`. It trails
 *   `version`: an object sends a commit's `delta` and then `visible` for
 *   tables depending on what it wrote, and a replica that saved the delta's
 *   version and closed before the `visible` would never be sent it again.
 *   So the saved version is the `from` of the last delta that moved the
 *   version (all of that commit's messages came before it), and it stays
 *   put while rows asked for after a `visible` are still out (`pending`).
 *   After a catch-up past the log, which is `visible` for every table, it
 *   moves on once those rows are here.
 *   Replaying from a trailing version is harmless: deltas carry rows as
 *   they are now, removals of rows not held are ignored.
 * - `shown`: `version`, or null while nothing may read the rows. A snapshot
 *   in pages (`beginSnapshot`) holds rows read at different versions, the
 *   first at `version` and the last at `wholeAt`, until the replica has
 *   caught up to that one.
 */

export type { ReplicaMigrations, ReplicaObject, ReplicaSnapshot, DeltaMessage, RowsMessage, SyncMessage, VisibleMessage };

export type ReplicaHeader = {
  person: string;
  /** `<kind>/<name>`. */
  object: string;
  /** The schema version of the code that built the tables (`syncSchemaVersion`). */
  schemaVersion: string;
  /** The rows' label, `<schema version>:<role>` (`syncReplicaSchema`), or null before the first snapshot. */
  label: string | null;
  /** The saved version; null before the first snapshot. */
  version: number | null;
  /** The object's life the rows are of (`SyncSnapshot.life`), or null when it never said. */
  life: string | null;
  /** The version from which the rows show one state, after a snapshot in pages; null once they do. */
  wholeAt: number | null;
  createdAt: number;
  usedAt: number;
};

export type SnapshotStart = Extract<SnapshotLine, { t: "start" }>;
export type SnapshotEnd = Extract<SnapshotLine, { t: "end" }>;

export type SnapshotResult =
  | { status: "applied"; version: number; tables: string[] }
  /** The snapshot was built for other code: the replica is emptied and needs a reload or a newer object. */
  | { status: "schema-mismatch"; schema: string; expected: string };

export type DeltaResult =
  /** `applied`: the person's mutation IDs the delta contains; `tables`: tables whose rows changed. */
  | { status: "applied"; applied: string[]; version: number; tables: string[] }
  /** Not applied: the delta doesn't start at the replica's version. Send `syncMessage()` again. */
  | { status: "out-of-step"; from: number; expected: number | null };

/** A table whose rows aren't the object's, and how many each holds: never which. */
export type CheckMismatch = { table: string; server: number; replica: number };
export type CheckResult = { version: number; mismatches: CheckMismatch[] };

export type VisibleResult =
  /** `rows`: the `rows` messages to send for rows the replica lacks or holds older. */
  { status: "applied"; version: number; tables: string[]; rows: RowsMessage[] } | { status: "out-of-step"; version: number; expected: number | null };

export type ScopeResult =
  /** `rows`: none, since a part comes with its rows. */
  | { status: "applied"; version: number; tables: string[]; rows: RowsMessage[] }
  | { status: "out-of-step"; version: number; expected: number | null };

/**
 * The replica's own layout, written down in docs/protocol.md: `_replica`,
 * `_scopes`, `_undo`, `_undo_state`, the undo triggers, `_pending` and
 * `_pending_ended` (`saved-writes.ts`). A replica of layout 2 or 3 is
 * upgraded in place when it opens (`upgradeReplica`), with the writes that
 * wait in it. One of a later release (`isLater`), which a tab left open
 * across a deploy meets, is rebuilt with them. One of any other layout is
 * rebuilt.
 *
 * 2: `_copy`, `_undo` and `_undo_state`. 3: saved writes. 4: the header is
 * `_replica`, with `life` and `whole_at`; `_scopes`; a saved write says which
 * schema version and life it was made for, and whether it may have been
 * sent. The last, and the header's `caller`, are columns 0.3.0-alpha.0 didn't
 * have yet: added when missing.
 */
export const REPLICA_FORMAT = 4;
/** Earlier layouts, whose header is `_copy`. */
const UPGRADABLE_FORMATS = [2, 3];

/**
 * The parts of the object's rows the replica holds, for tables the object
 * sends in parts, and when each was last used. A row is written in the
 * transaction that writes the part's rows and deleted in the one that drops
 * them, so the replica never holds half a part, nor rows of none.
 */
const SCOPES_TABLE = "CREATE TABLE _scopes (scope TEXT NOT NULL, args TEXT NOT NULL, used_at INTEGER NOT NULL, PRIMARY KEY (scope, args)) WITHOUT ROWID";

const HEADER_TABLE = `CREATE TABLE _replica (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  person TEXT NOT NULL,
  object TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  label TEXT,
  version INTEGER,
  created_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  life TEXT,
  whole_at INTEGER,
  caller TEXT,
  caller_at INTEGER
)`;

export const objectKey = (object: ReplicaObject) => `${object.kind}/${object.name}`;

/** The schema version in a label (`syncReplicaSchema`: the role, after the last colon, has none). */
export function labelSchemaVersion(label: string): string {
  const at = label.lastIndexOf(":");
  return at < 0 ? label : label.slice(0, at);
}

/** Whether a later release made the file: this one can't use it, and can read its header and the writes that wait in it. */
export const isLater = (db: Database): boolean => Number(db.selectValue("PRAGMA user_version")) > REPLICA_FORMAT;

/** Brings a replica of an earlier layout up to this one, in one transaction; other layouts are left as they are. */
export function upgradeReplica(sqlite3: SqliteCalls, db: Database) {
  const format = Number(db.selectValue("PRAGMA user_version"));
  if (format === REPLICA_FORMAT && !db.selectValue("SELECT 1 FROM pragma_table_info('_replica') WHERE name = 'caller'"))
    return transaction(sqlite3, db, () => {
      db.exec("ALTER TABLE _pending ADD COLUMN sent INTEGER");
      db.exec("ALTER TABLE _replica ADD COLUMN caller TEXT");
      db.exec("ALTER TABLE _replica ADD COLUMN caller_at INTEGER");
    });
  if (!UPGRADABLE_FORMATS.includes(format)) return;
  transaction(sqlite3, db, () => {
    // Not renamed: SQLite then checks every view of the host's, and one of a table that is gone would stop it.
    const kept = "id, person, object, schema_version, label, version, created_at, used_at";
    db.exec(HEADER_TABLE);
    db.exec(`INSERT INTO _replica (${kept}) SELECT ${kept} FROM _copy`);
    db.exec("DROP TABLE _copy");
    db.exec(SCOPES_TABLE);
    installSavedWrites(db);
    // The writes waiting in it ran over tables of its schema version.
    addWriteColumns(db, String(db.selectValue("SELECT schema_version FROM _replica WHERE id = 1")));
    db.exec(`PRAGMA user_version = ${REPLICA_FORMAT}`);
  });
}

/** The replica's header, or null when the database isn't a replica of this layout or of one it upgrades from. */
export function readHeader(db: Database): ReplicaHeader | null {
  const format = Number(db.selectValue("PRAGMA user_version"));
  // A later layout keeps these columns too (docs/protocol.md).
  const now = format >= REPLICA_FORMAT;
  if (!now && !UPGRADABLE_FORMATS.includes(format)) return null;
  const row = db.selectObject(
    `SELECT person, object, schema_version, label, version, created_at, used_at, ${now ? "life, whole_at" : "NULL AS life, NULL AS whole_at"} FROM ${now ? "_replica" : "_copy"} WHERE id = 1`,
  ) as
    | {
        person: string;
        object: string;
        schema_version: string;
        label: string | null;
        version: number | null;
        created_at: number;
        used_at: number;
        life: string | null;
        whole_at: number | null;
      }
    | undefined;
  if (!row) return null;
  return {
    person: row.person,
    object: row.object,
    schemaVersion: row.schema_version,
    label: row.label,
    version: row.version,
    life: row.life,
    wholeAt: row.whole_at,
    createdAt: row.created_at,
    usedAt: row.used_at,
  };
}

/** The comment that marks a migration statement for objects alone. */
export const OBJECT_ONLY = "-- objects only";

export class ReplicaMigrationError extends Error {
  constructor(
    readonly tag: string,
    cause: unknown,
  ) {
    super(`Migration ${tag} failed on a replica: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "ReplicaMigrationError";
  }
}

/**
 * Builds a replica in an empty database, in one transaction: the object's
 * migrations make its tables, then the undo log with a trigger set per table
 * (`undo-log.ts`), then the header. Migrations run only here: a replica built
 * by other code is built again, never migrated.
 *
 * `carry` puts in the writes that waited in a file it takes the place of.
 *
 * A statement marked `OBJECT_ONLY` writes to a table only objects have (a
 * job in `_jobs`, say) and is left out here.
 */
export function createReplica(sqlite3: SqliteCalls, db: Database, header: NewReplicaHeader, migrations: ReplicaMigrations, carry: () => void) {
  transaction(sqlite3, db, () => {
    buildReplica(db, header, migrations);
    carry();
  });
}

type NewReplicaHeader = Omit<ReplicaHeader, "label" | "version" | "life" | "wholeAt" | "usedAt">;

/**
 * Builds a replica in place of one that other code made, in its own file and
 * one transaction: the writes that wait in the old one (`carry` puts them
 * into the new) exist nowhere else, so there is no moment without them.
 */
export function rebuildReplica(sqlite3: SqliteCalls, db: Database, header: NewReplicaHeader, migrations: ReplicaMigrations, carry: () => void) {
  transaction(sqlite3, db, () => {
    const named = (type: string) =>
      // Virtual tables first: those they keep their data in go with them.
      db.selectValues("SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY sql LIKE 'CREATE VIRTUAL%' DESC", [type]) as string[];
    for (const view of named("view")) db.exec(`DROP VIEW ${quote(view)}`);
    for (const table of named("table")) db.exec(`DROP TABLE IF EXISTS ${quote(table)}`);
    buildReplica(db, header, migrations);
    carry();
  });
}

function buildReplica(db: Database, header: NewReplicaHeader, migrations: ReplicaMigrations) {
    for (const entry of migrations.journal.entries) {
      const text = migrations.migrations[`m${String(entry.idx).padStart(4, "0")}`];
      if (text === undefined) throw new ReplicaMigrationError(entry.tag, new Error("missing from the bundle"));
      try {
        for (const statement of text.split("--> statement-breakpoint")) {
          if (statement.trim() && !statement.includes(OBJECT_ONLY)) db.exec(statement);
        }
      } catch (error) {
        throw new ReplicaMigrationError(entry.tag, error);
      }
    }
    installUndoLog(db, (table) => readShape(db, table));
    installSavedWrites(db);
    db.exec(HEADER_TABLE);
    db.exec(SCOPES_TABLE);
    db.exec({
      sql: "INSERT INTO _replica (id, person, object, schema_version, label, version, created_at, used_at) VALUES (1, ?, ?, ?, NULL, NULL, ?, ?)",
      bind: [header.person, header.object, header.schemaVersion, header.createdAt, header.createdAt],
    });
    db.exec(`PRAGMA user_version = ${REPLICA_FORMAT}`);
}

export type ReplicaOptions = {
  path: string;
  header: ReplicaHeader;
  now: Clock;
  /** Called once when the replica closes (the store forgets it and closes the file). */
  onClose: (replica: Replica) => void;
};

export class ReplicaClosedError extends Error {
  constructor() {
    super("The replica is closed");
    this.name = "ReplicaClosedError";
  }
}

export class Replica {
  readonly db: Database;
  readonly path: string;
  readonly person: string;
  readonly object: string;
  readonly schemaVersion: string;
  readonly createdAt: number;
  readonly #sqlite3: Sqlite3Static;
  /** What tells watched queries which rows changed. */
  readonly rowChanges: RowChanges;
  readonly #now: Clock;
  readonly #onClose: (replica: Replica) => void;
  #label: string | null;
  #saved: number | null;
  /** The last version received: what the rows show. */
  #stream: number | null;
  /** Every message of every commit up to this version has been applied. */
  #proven: number | null;
  #life: string | null;
  #wholeAt: number | null;
  /** A table's list that comes in parts, up to the last one received. */
  #listing: Listing | null = null;
  /** A scope that comes or goes in several messages, up to the last one received. */
  #moving: Moving | null = null;
  /** The keys of `_scopes`, read once. */
  #scopes: ReadonlySet<string> | null = null;
  /** A snapshot's pages are coming: what it is of. */
  #paging: { schema: string; version: number; life: string } | null = null;
  /** A `visible` that moved the version without deltas (a catch-up past the log): held rows are current only as of `from`. */
  #jump: { from: number; to: number } | null = null;
  /** Row IDs asked for with `rows` and not answered yet, per table. */
  #pending = new Map<string, Set<string>>();
  #shapes = new Map<string, TableShape>();
  #storage: DeviceSqlStorage | null = null;
  #undo: UndoLog | null = null;
  #savedWrites: SavedWrites | null = null;
  #closed = false;

  constructor(sqlite3: Sqlite3Static, db: Database, options: ReplicaOptions) {
    const { header } = options;
    this.#sqlite3 = sqlite3;
    this.rowChanges = new RowChanges(sqlite3, db);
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
    this.#life = header.life;
    this.#wholeAt = header.wholeAt;
  }

  /** The rows' label (`<schema version>:<role>`), or null before the first snapshot. */
  get label(): string | null {
    return this.#label;
  }

  /** The last version received. */
  get version(): number | null {
    return this.#stream;
  }

  /** The version the rows show, or null while they show none: before the first snapshot, and after one in pages until the replica has caught up. */
  get shown(): number | null {
    return this.#wholeAt === null ? this.#stream : null;
  }

  /** The object's life the rows are of, or null when it never said. */
  get life(): string | null {
    return this.#life;
  }

  /** A list or a scope has come in part: nothing but the rest of it may follow. */
  get listing(): boolean {
    return this.#listing !== null || this.#moving !== null;
  }

  /** The parts it holds of the tables the object sends in parts (`scopeKey`). */
  get scopes(): ReadonlySet<string> {
    this.#assertOpen();
    this.#scopes ??= new Set((this.db.selectArrays("SELECT scope, args FROM _scopes ORDER BY scope, args") as [string, string][]).map(([scope, args]) => scopeKey({ scope, args: JSON.parse(args) })));
    return this.#scopes;
  }

  /** It is in use now: from here on it is kept for as long as one that no one uses. */
  touch() {
    this.#assertOpen();
    this.db.exec({ sql: "UPDATE _replica SET used_at = ? WHERE id = 1", bind: [this.#now()] });
  }

  /** When the last link that used it closed, or null while one may use it. A store that needs room for another closes such a replica first. */
  leftAt: number | null = null;

  /** These parts are in use now. */
  touchScopes(keys: Iterable<string>, at: number = this.#now()) {
    this.#assertOpen();
    for (const key of keys) if (this.scopes.has(key)) this.db.exec({ sql: "UPDATE _scopes SET used_at = ? WHERE scope = ? AND args = ?", bind: [at, ...scopeRow(key)] });
  }

  /** The parts it holds and when each was last used, the longest ago first. */
  scopesByUse(): { key: string; usedAt: number }[] {
    this.#assertOpen();
    const rows = this.db.selectArrays("SELECT scope, args, used_at FROM _scopes ORDER BY used_at, scope, args") as [string, string, number][];
    return rows.map(([scope, args, usedAt]) => ({ key: scopeKey({ scope, args: JSON.parse(args) }), usedAt }));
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
    this.#undo ??= new UndoLog(this.#sqlite3, this.db, (table) => this.shape(table));
    return this.#undo;
  }

  /** The waiting writes as the replica saves them (`saved-writes.ts`). */
  get savedWrites(): SavedWrites {
    this.#assertOpen();
    this.#savedWrites ??= new SavedWrites(this.db);
    return this.#savedWrites;
  }

  /** Who a token last named, on the device's clock: the replica goes on as them while none can be had (`HubApp.offlineMs`). */
  rememberCaller(caller: unknown, at: number) {
    this.#assertOpen();
    this.db.exec({ sql: "UPDATE _replica SET caller = ?, caller_at = ? WHERE id = 1", bind: [JSON.stringify(caller), at] });
  }

  lastCaller<Caller>(): { caller: Caller; at: number } | null {
    this.#assertOpen();
    const row = this.db.selectArray("SELECT caller, caller_at FROM _replica WHERE id = 1") as [string | null, number | null] | undefined;
    if (!row || row[0] === null || row[1] === null) return null;
    try {
      return { caller: JSON.parse(row[0]) as Caller, at: Number(row[1]) };
    } catch {
      return null;
    }
  }

  /**
   * Runs `run` in one transaction, for a rebase (undo, deltas,
   * writes run again, then one commit). If it throws, the transaction rolls
   * back and so does what the replica remembers about versions and asked rows.
   */
  inTransaction<T>(run: () => T): T {
    this.#assertOpen();
    const saved = {
      label: this.#label,
      saved: this.#saved,
      stream: this.#stream,
      proven: this.#proven,
      life: this.#life,
      wholeAt: this.#wholeAt,
      listing: this.#listing,
      moving: this.#moving,
      scopes: this.#scopes,
      paging: this.#paging,
      jump: this.#jump,
      pending: new Map([...this.#pending].map(([table, ids]) => [table, new Set(ids)])),
    };
    try {
      return transaction(this.#sqlite3, this.db, run);
    } catch (error) {
      this.#label = saved.label;
      this.#saved = saved.saved;
      this.#stream = saved.stream;
      this.#proven = saved.proven;
      this.#life = saved.life;
      this.#wholeAt = saved.wholeAt;
      this.#listing = saved.listing;
      this.#moving = saved.moving;
      this.#scopes = saved.scopes;
      this.#paging = saved.paging;
      this.#jump = saved.jump;
      this.#pending = saved.pending;
      throw error;
    }
  }

  /** Whether the transaction it was in is still open: SQLite ends one by itself when the disk fails. */
  get inOpenTransaction(): boolean {
    this.#assertOpen();
    return !outsideTransaction(this.#sqlite3, this.db);
  }

  /** The database as the object's storage, for Drizzle's `durable-sqlite` driver. */
  storage(): DeviceSqlStorage {
    this.#assertOpen();
    this.#storage ??= deviceStorage(this.#sqlite3, this.db);
    return this.#storage;
  }

  /** Goes back to the saved version, and forgets the rows asked for on an earlier socket: the next catch-up asks again. */
  toSaved() {
    this.#assertOpen();
    this.#pending.clear();
    this.#jump = null;
    this.#listing = null;
    this.#moving = null;
    this.#stream = this.#saved;
    this.#proven = this.#saved;
  }

  /**
   * The `sync` to send on a new socket or after `out-of-step`: the label and
   * saved version (`toSaved`), or no version before the first snapshot.
   */
  syncMessage(): SyncMessage {
    this.toSaved();
    const scopes = [...this.scopes].map(scopeOf);
    return {
      t: "sync",
      protocol: SYNC_PROTOCOL,
      schema: this.#label ?? this.schemaVersion,
      version: this.#label === null ? null : this.#saved,
      life: this.#life,
      ...(scopes.length ? { scopes } : {}),
    };
  }

  /**
   * A snapshot fetched over HTTP after the object's `snapshot` message: every
   * listed table's rows are replaced, and the label and version saved. A
   * label other than the replica's first empties every table; one for another
   * schema empties the replica and isn't applied.
   */
  applySnapshot(snapshot: ReplicaSnapshot): SnapshotResult {
    this.#assertOpen();
    const schema = labelSchemaVersion(snapshot.schema);
    if (schema !== this.schemaVersion) {
      this.reset();
      return { status: "schema-mismatch", schema: snapshot.schema, expected: this.schemaVersion };
    }
    // Before it was emptied it may have shown rows of any table, also of one that has none now.
    const changed = new Set(this.#label === null ? userTables(this.db) : []);
    this.#write(() => {
      // Without a label it may hold pages of a snapshot for another role that was cut off.
      if (this.#label !== snapshot.schema) {
        for (const table of userTables(this.db)) if (clearTable(this.db, table)) changed.add(table);
      }
      for (const incoming of snapshot.tables) {
        const writer = new TableWriter(this.#sqlite3, this.db, this.#shape(incoming.table));
        try {
          if (clearTable(this.db, incoming.table)) changed.add(incoming.table);
          if (writer.upsert(incoming)) changed.add(incoming.table);
        } finally {
          writer.finish();
        }
      }
      this.#saveHeader(snapshot.schema, snapshot.version, { life: snapshot.life ?? null, wholeAt: null });
      // A snapshot has no rows of a table sent in parts.
      this.db.exec("DELETE FROM _scopes");
    });
    this.#scopes = null;
    this.#take(snapshot.schema, snapshot.version);
    return { status: "applied", version: snapshot.version, tables: [...changed] };
  }

  /**
   * The first line of a snapshot in pages: every table is emptied, with the
   * undo log, and the label and version forgotten, so that one cut off
   * halfway starts again. Then `addPage` for each page and `endSnapshot`.
   * Returns null, or the mismatch when the snapshot was built for other code.
   */
  beginSnapshot({ schema, version, life }: SnapshotStart): Extract<SnapshotResult, { status: "schema-mismatch" }> | null {
    this.reset();
    if (labelSchemaVersion(schema) !== this.schemaVersion) return { status: "schema-mismatch", schema, expected: this.schemaVersion };
    this.#paging = { schema, version, life };
    return null;
  }

  /** One page of a snapshot's rows. */
  addPage(rows: SnapshotTable) {
    this.#assertOpen();
    if (!this.#paging) throw new Error("A page of a snapshot that didn't start");
    this.#write(() => {
      const writer = new TableWriter(this.#sqlite3, this.db, this.#shape(rows.table));
      try {
        writer.upsert(rows);
      } finally {
        writer.finish();
      }
    });
  }

  /** The last page has come, read at `version`: the replica holds the rows from the snapshot's version on, and shows them once it has caught up to this one. */
  endSnapshot({ version: last }: SnapshotEnd) {
    this.#assertOpen();
    if (!this.#paging) throw new Error("The end of a snapshot that didn't start");
    const { schema, version, life } = this.#paging;
    this.#write(() => this.#saveHeader(schema, version, { life, wholeAt: last > version ? last : null }));
    this.#take(schema, version);
  }

  /** The replica is as the snapshot has it. */
  #take(label: string, version: number) {
    this.#label = label;
    this.#saved = this.#stream = this.#proven = version;
    this.#pending.clear();
    this.#jump = null;
    this.#listing = null;
    this.#moving = null;
    this.#paging = null;
  }

  /**
   * A `delta`: removals (of rows held; others are ignored), then upserts,
   * per table. It applies when it starts at the replica's version; a delta with
   * `from` equal to `to` (the rest of a split change, or a `rows` answer)
   * applies whatever the version. `rowsHeld`: the replica already holds every
   * row as the delta carries it (an instant write confirmed in place),
   * so only the version moves.
   */
  applyDelta(delta: DeltaMessage, { rowsHeld = false }: { rowsHeld?: boolean } = {}): DeltaResult {
    this.#assertOpen();
    const moves = delta.from !== delta.to;
    // Nothing comes between a list's parts.
    if (this.#stream === null || this.listing || (moves && delta.from !== this.#stream)) return { status: "out-of-step", from: delta.from, expected: this.#stream };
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
      // A replica from before the object had a life hears which one it is of.
      const life = this.#life ?? delta.life ?? null;
      const jumping = !moves && this.#jump !== null && !landed;
      this.#saveHeader(this.#label, saved, { life, wholeAt: settled && !jumping ? this.#wholeFrom(delta.to) : this.#wholeAt });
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
   * rows the replica lacks or holds older than listed are asked for. A row
   * asked for before and not here yet stays asked for: a commit in between
   * makes the version look newer than the row held. The saved version stays
   * put until every asked row has come.
   *
   * A list in parts is applied with its last one. One `among` some parents
   * says nothing of rows that name another, and comes after the deltas up to
   * its version.
   */
  applyVisible(visible: VisibleMessage): VisibleResult {
    this.#assertOpen();
    const { among } = visible;
    const rows = this.#wholeList(visible);
    if (this.#stream === null || !rows || this.#moving || (among ? visible.version !== this.#stream : visible.version < this.#stream)) {
      this.#listing = null;
      this.#moving = null;
      return { status: "out-of-step", version: visible.version, expected: this.#stream };
    }
    if (rows === "more") return { status: "applied", version: this.#stream, tables: [], rows: [] };
    const shape = this.#shape(visible.table);
    if (among && !shape.columns.has(among.column)) throw new Error(`A list of "${visible.table}" by a column it lacks`);
    // After a jump, rows held from before it are only known current as of where it started.
    const jump = visible.version > this.#stream ? { from: this.#jump?.from ?? this.#stream, to: visible.version } : this.#jump;
    const current = jump?.from ?? this.#stream;
    const listed = new Map(rows);
    const asked = this.#pending.get(visible.table) ?? new Set<string>();
    const changed: string[] = [];
    let need: string[] = [];
    /** Asked for before, and not what this list is about. */
    let still: string[] = [];
    let saved = this.#saved;
    this.#write(() => {
      const writer = new TableWriter(this.#sqlite3, this.db, shape);
      if (writer.keepOnly([...listed.keys()], among)) changed.push(visible.table);
      const held = writer.heldIds();
      need = [...listed].filter(([id, version]) => !held.has(id) || version > current || asked.has(id)).map(([id]) => id);
      still = among ? [...asked].filter((id) => !listed.has(id)) : [];
      const others = [...this.#pending].some(([table, ids]) => table !== visible.table && ids.size > 0);
      const settled = !others && need.length === 0 && still.length === 0;
      saved = settled ? this.#proven : this.#saved;
      this.#saveHeader(this.#label, saved, { wholeAt: settled && !jump ? this.#wholeFrom(visible.version) : this.#wholeAt });
    });
    const ask = need.filter((id) => !asked.has(id));
    if (need.length || still.length) this.#pending.set(visible.table, new Set([...need, ...still]));
    else this.#pending.delete(visible.table);
    this.#stream = visible.version;
    this.#jump = jump;
    this.#saved = saved;
    const requests: RowsMessage[] = [];
    for (let start = 0; start < ask.length; start += MAX_SYNC_ROW_IDS)
      requests.push({ t: "rows", table: visible.table, ids: ask.slice(start, start + MAX_SYNC_ROW_IDS) });
    return { status: "applied", version: visible.version, tables: changed, rows: requests };
  }

  /** The rows of the whole list a message completes, `more` when parts are still to come, or null when it isn't the part that follows. */
  #wholeList({ table, version, rows, part }: VisibleMessage): VisibleMessage["rows"] | "more" | null {
    const before = this.#listing;
    if (!part) return before ? null : rows;
    const [at, of] = part;
    if (at === 1 ? before !== null : !before || before.table !== table || before.version !== version || before.of !== of || before.at !== at - 1) return null;
    const listed = before ? [...before.rows, ...rows] : rows;
    this.#listing = at < of ? { table, version, at, of, rows: listed } : null;
    return at < of ? "more" : listed;
  }

  /**
   * A `followed` or `unfollowed`: a part of the object's rows comes, or some
   * go, at the replica's version. In one transaction with `_scopes`, once
   * the last message of it is here: until then it says and does nothing, and
   * a replica that closes before holds what it held.
   */
  applyScope(message: FollowedMessage | UnfollowedMessage): ScopeResult {
    this.#assertOpen();
    const [at, of] = message.part ?? [1, 1];
    const before = this.#moving;
    const keys = (message.t === "followed" ? [message] : message.scopes).map(scopeKey);
    const about = `${message.t} ${keys.join("\n")}`;
    const follows = at === 1 ? before === null : before !== null && before.about === about && before.of === of && before.at === at - 1;
    if (this.#stream === null || message.version !== this.#stream || this.#listing || !follows) {
      this.#listing = null;
      this.#moving = null;
      return { status: "out-of-step", version: message.version, expected: this.#stream };
    }
    const tables = [...(before?.tables ?? []), ...message.tables];
    if (at < of) {
      this.#moving = { about, at, of, tables };
      return { status: "applied", version: this.#stream, tables: [], rows: [] };
    }
    const changed = new Set<string>();
    this.#write(() => {
      for (const change of tables) this.#applyChange(change, changed, new Map(), false);
      for (const key of keys) {
        const bind = scopeRow(key);
        if (message.t === "unfollowed") this.db.exec({ sql: "DELETE FROM _scopes WHERE scope = ? AND args = ?", bind });
        else this.db.exec({ sql: "INSERT OR REPLACE INTO _scopes (scope, args, used_at) VALUES (?, ?, ?)", bind: [...bind, this.#now()] });
      }
    });
    this.#moving = null;
    this.#scopes = null;
    return { status: "applied", version: this.#stream, tables: [...changed], rows: [] };
  }

  /** `wholeAt` once the replica has reached `version` with no row on its way. */
  #wholeFrom(version: number): number | null {
    return this.#wholeAt !== null && version >= this.#wholeAt ? null : this.#wholeAt;
  }

  /** Whether every row it asked for has come: only then do the rows show one version. */
  get whole(): boolean {
    return this.shown !== null && this.#pending.size === 0 && this.#jump === null && !this.listing;
  }

  /**
   * Compares the rows with what the object says they are at its version, with
   * no write of the replica's own among them (`ReplicaWrites` undoes those first).
   * Null when the replica isn't whole at that version.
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

  /** Applies one of the object's messages. */
  receive(message: DeltaMessage | VisibleMessage | FollowedMessage | UnfollowedMessage): DeltaResult | VisibleResult | ScopeResult {
    if (message.t === "delta") return this.applyDelta(message);
    return message.t === "visible" ? this.applyVisible(message) : this.applyScope(message);
  }

  /** Empties every table and the undo log, and forgets the label and version: the next `sync` asks for a snapshot. The saved writes stay: they run again over it. */
  reset() {
    this.#assertOpen();
    this.rowChanges.emptied();
    this.#write(() => {
      this.undo.clear();
      for (const table of userTables(this.db)) clearTable(this.db, table);
      this.#saveHeader(null, null, { life: null, wholeAt: null });
      this.db.exec("DELETE FROM _scopes");
    });
    this.#scopes = null;
    this.#label = null;
    this.#saved = this.#stream = this.#proven = null;
    this.#pending.clear();
    this.#jump = null;
    this.#listing = null;
    this.#moving = null;
    this.#paging = null;
  }

  /** Closes the replica; the store closes its file. Further calls throw `ReplicaClosedError`. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose(this);
  }

  // ---- Internals ------------------------------------------------------------

  #assertOpen() {
    if (this.#closed) throw new ReplicaClosedError();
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
   * writes). The replica's version fields change after it is
   * released; `inTransaction` puts them back if the whole rolls back.
   */
  #write(run: () => void) {
    const [life, wholeAt] = [this.#life, this.#wholeAt];
    this.rowChanges.moved();
    try {
      savepoint(this.#sqlite3, this.db, run);
    } catch (error) {
      this.#life = life;
      this.#wholeAt = wholeAt;
      throw error;
    }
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

  /** Inside `#write`. `life` and `wholeAt` are put back by it when that rolls back. */
  #saveHeader(label: string | null, version: number | null, { life = this.#life, wholeAt = this.#wholeAt }: { life?: string | null; wholeAt?: number | null } = {}) {
    this.db.exec({
      sql: "UPDATE _replica SET label = ?, version = ?, used_at = ?, life = ?, whole_at = ? WHERE id = 1",
      bind: [label, version, this.#now(), life, wholeAt],
    });
    this.#life = life;
    this.#wholeAt = wholeAt;
  }
}

/** A scope's key as `_scopes` has it. */
function scopeRow(key: string): [scope: string, args: string] {
  const { scope, args } = scopeOf(key);
  return [scope, JSON.stringify(args)];
}

/** `about`: which scopes come or go. */
type Moving = { about: string; at: number; of: number; tables: SyncTableChanges[] };
type Listing = { table: string; version: number; at: number; of: number; rows: VisibleMessage["rows"] };
