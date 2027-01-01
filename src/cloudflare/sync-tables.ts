/** Names the object's life, once. */
export const LIFE_SQL: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS _sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
  "INSERT OR IGNORE INTO _sync_meta (key, value) VALUES ('life', lower(hex(randomblob(16))))",
];

/**
 * The tables the sync runtime keeps in an object's SQLite: the change log
 * (`_changes`), the one-row version (`_sync_version`), mutation receipts
 * (`_mutations`) and the runtime's own notes (`_sync_meta`). An application
 * with its own migrations may create them there instead, in this shape.
 *
 * The first version is the time in milliseconds, and the log counts as
 * pruned through it. An object that was wiped and starts again is then past
 * every version a device can hold from before (fewer than one commit per
 * millisecond), and such a device reconciles by visible IDs instead of
 * taking the new life's changes on top of the old one's rows.
 */
export const SYNC_TABLES_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS _mutations (
  caller TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  at INTEGER NOT NULL,
  version INTEGER,
  PRIMARY KEY (caller, id)
)`,
  "CREATE INDEX IF NOT EXISTS _mutations_by_at ON _mutations (at)",
  `CREATE TABLE IF NOT EXISTS _changes (
  version INTEGER NOT NULL,
  tbl TEXT NOT NULL,
  row_id TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  at INTEGER NOT NULL,
  scope TEXT,
  old_scope TEXT,
  PRIMARY KEY (version, tbl, row_id)
) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS _sync_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  v INTEGER NOT NULL,
  at INTEGER NOT NULL,
  pruned INTEGER NOT NULL
)`,
  "INSERT OR IGNORE INTO _sync_version (id, v, at, pruned) SELECT 1, now, now, now FROM (SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now)",
  ...LIFE_SQL,
];

/**
 * Creates the sync tables where they don't exist. Call it in the object's
 * constructor, after the application's migrations and before
 * `reconcileTriggers`. It never changes a table that exists.
 */
export function createSyncTables(sql: SqlStorage) {
  for (const statement of SYNC_TABLES_SQL) sql.exec(statement);
}

/**
 * The ID of the object's life: made with its sync tables, so an object that
 * was wiped and starts again has another. A replica of another life gets a
 * snapshot, and a write made against one is refused (`writeOfAnotherLife`).
 * An object restored from a backup keeps the life the backup had.
 */
export function objectLife(sql: SqlStorage): string {
  return sql.exec<{ value: string }>("SELECT value FROM _sync_meta WHERE key = 'life'").one().value;
}

/**
 * Whether a write was made over the rows of another life of the object
 * (`life` of a `mut` message; absent from a device that doesn't know it).
 * It was meant for rows that are gone: refuse it with `conflict`, once no
 * receipt answers it.
 */
export function writeOfAnotherLife(sql: SqlStorage, life: unknown): boolean {
  return typeof life === "string" && life !== objectLife(sql);
}

/**
 * Whether the object's storage refuses everything now, as Cloudflare's does
 * past the account's spending limit, while messages on an open socket still
 * arrive. Ask it about a write that failed for a reason that isn't the
 * host's own: if so, nothing is wrong with the write, and any answer would
 * end it on its device. Close the socket instead
 * (`SocketSyncHost.closeTryLater`), and the device sends it again.
 *
 * It asks with a write that changes nothing and needs no room, so the
 * storage of an object that is full isn't one that refuses.
 */
export function storageRefuses(sql: SqlStorage): boolean {
  try {
    sql.exec("UPDATE _sync_version SET v = v");
    return false;
  } catch {
    return true;
  }
}
