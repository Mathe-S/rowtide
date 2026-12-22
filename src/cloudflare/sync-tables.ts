/**
 * The tables the sync runtime keeps in an object's SQLite: the change log
 * (`_changes`), the one-row version (`_sync_version`) and mutation receipts
 * (`_mutations`). An application with its own migrations may create them
 * there instead, in this shape.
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
];

/**
 * Creates the sync tables where they don't exist. Call it in the object's
 * constructor, after the application's migrations and before
 * `reconcileTriggers`. It never changes a table that exists.
 */
export function createSyncTables(sql: SqlStorage) {
  for (const statement of SYNC_TABLES_SQL) sql.exec(statement);
}
