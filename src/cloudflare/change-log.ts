import { rowIdSql } from "../core/index.js";
import { LIFE_SQL } from "./sync-tables.js";

/** What the change log reads of a compiled rule. */
export type LoggedRules = {
  /**
   * The host's name for what its rules let through now (any text). Change it
   * with every change to a row condition, `scoped`, `scope`, `history` or a
   * mask's expression: every device then drops the rows it may no longer
   * hold and fetches the rest again. Without it such a change reaches a
   * device's row only when that row is next written.
   */
  readonly revision?: string;
  readonly tables: ReadonlyMap<string, { readonly name: string; readonly key: readonly string[]; readonly scope: { readonly column: string } | null }>;
};

/**
 * The change log: `_changes` holds `(version, tbl,
 * row_id, deleted, at)` for every written row of a table with a visibility
 * rule, filled by SQLite triggers in the writing transaction, so foreign-key
 * cascades, set-based writes and raw `sql.exec` writes are logged too.
 *
 * - The version lives in the one-row `_sync_version` (`v`). The tracked
 *   storage raises it once per transaction, before the first write that can
 *   reach a ruled table (`writesRuledTable` then `raiseVersion`); a data
 *   migration that writes ruled tables calls `raiseVersion` itself. Objects
 *   with no rules never raise it and have no triggers.
 * - `_sync_version.at` is when `v` was last raised; the triggers copy it into
 *   each entry, so pruning by age needs no extra write.
 * - `_sync_version.pruned`: every change after this version is still in the
 *   log. A device whose replica is older reconciles by visible IDs instead.
 * - On every start, after migrations, `reconcileTriggers` brings the
 *   triggers in line with the rules: Drizzle's table rebuild drops a table's
 *   triggers silently.
 * - It also turns `recursive_triggers` on, for the object's connection:
 *   without it SQLite runs no delete trigger for a row `INSERT OR REPLACE`
 *   takes away, so the log would miss that row, or who held it before.
 * - `_sync_meta` keeps the object's life (`objectLife`) and the rules' `revision`. At the first start with another
 *   one the version rises by one and the log counts as pruned through it, so
 *   every device reconciles by visible IDs and fetches its rows again.
 *
 * Row IDs: a single-column key as text; a composite key as `json_array` of
 * its parts in key order (`["a",1]`), which no separator can make ambiguous.
 */

/** Time between prune runs while the log holds entries. */
export const PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
/** A run that hit its row limit runs again this soon. */
export const PRUNE_AGAIN_MS = 60_000;
/** Entries a prune run deletes at most (one billed write each), in batches. */
export const PRUNE_ROWS_PER_RUN = 5_000;
const PRUNE_BATCH = 1_000;

const TRIGGER_PREFIX = "_log_";
type Operation = "insert" | "update" | "delete";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

export const triggerName = (table: string, operation: Operation) => `${TRIGGER_PREFIX}${table}_${operation}`;

/**
 * The three triggers of one ruled table. An update that changes the key also
 * logs the old key as deleted. A row written many times in one version costs one
 * entry; what is there at the end decides `deleted`.
 *
 * With a `scope` column, each entry also holds the row's scope at the end of
 * the version (`scope`; a deleted row's last) and, when it differs, at the
 * start (`old_scope`, `''` when the row didn't exist or had none): the
 * people who could have held the row before and after. Same-scope writes
 * write nothing more; a moved row costs no extra entry. Without a scope
 * column both stay NULL.
 *
 * A trigger of the host's that writes the row again may run before these, as
 * SQLite runs triggers in no order it promises (today the one made last goes
 * first). The write inside is then logged ahead of the one that set it off.
 * So an entry's end is read from the row itself, and its start moves back
 * when a write turns out to be the earlier one:
 *
 * - The row isn't as the entry says: this write came after it. The start stays.
 * - It is: this write is logged late. If it led to where the entry starts, the
 *   entry starts where this write did.
 * - The first write logged inside another one doesn't begin where an entry
 *   from before both ends. The one around it, logged late, is no start then:
 *   half a millisecond on `at` says so, which nothing else reads.
 *
 * `nested: false` says that nothing writes the table while one of its own
 * writes runs (`nestedWrites`), so writes are logged in their order and none of
 * that is needed. The triggers are then a fifth as long, which every start of
 * an object reads, and every first write of a table compiles.
 */
export function triggerStatements(table: string, key: readonly string[], scope: string | null = null, { nested = true }: { nested?: boolean } = {}): Map<string, string> {
  if (!nested) return plainStatements(table, key, scope);
  type Row = "NEW." | "OLD.";
  const scopeOf = (row: Row) => (scope ? `CAST(${row}${quote(scope)} AS TEXT)` : "NULL");
  const sameKey = `${rowIdSql(key, "OLD.")} IS ${rowIdSql(key, "NEW.")}`;
  /** `was`, `is`: whose the row was before this write and is after, `''` for no one's. */
  const merge = (was: string, is: string) => {
    if (!scope) return UNSCOPED_MERGE;
    const later = "(deleted <> excluded.deleted OR (excluded.deleted = 0 AND scope IS NOT excluded.scope))";
    const start = "coalesce(old_scope, scope, '')";
    const open = "typeof(at) = 'integer'";
    const earlier = `(${open} AND NOT ${later} AND ${is} = ${start} AND ${was} <> ${is})`;
    const inside = `(${open} AND NOT ${earlier} AND (${later} OR ${was} <> ${is}) AND ${was} <> CASE WHEN deleted THEN '' ELSE coalesce(scope, '') END)`;
    const begins = `CASE WHEN ${earlier} THEN ${was} ELSE ${start} END`;
    return `ON CONFLICT DO UPDATE SET deleted = excluded.deleted, scope = excluded.scope,
      old_scope = CASE WHEN ${begins} IS excluded.scope THEN NULL ELSE ${begins} END,
      at = CASE WHEN ${inside} THEN at + 0.5 ELSE at END
    WHERE ${later} OR ${earlier} OR ${inside};`;
  };
  const log = (row: Row, was: string, is: string, when = "") => {
    const there = `(SELECT 1 AS here, ${scope ? `CAST(${quote(scope)} AS TEXT)` : "NULL"} AS scope FROM ${quote(table)} WHERE ${key.map((column) => `${quote(column)} IS ${row}${quote(column)}`).join(" AND ")} LIMIT 1)`;
    const now = `CASE WHEN there.here THEN there.scope ELSE ${scopeOf(row)} END`;
    return `INSERT INTO _changes (version, tbl, row_id, deleted, at, scope, old_scope)
    SELECT v, ${literal(table)}, ${rowIdSql(key, row)}, there.here IS NULL, at, ${scope ? now : "NULL"}, ${scope ? `CASE WHEN ${was} IS ${now} THEN NULL ELSE ${was} END` : "NULL"}
    FROM _sync_version LEFT JOIN ${there} AS there ON true WHERE id = 1${when}
    ${merge(was, is)}`;
  };
  const no = "''";
  const [old, now] = [`coalesce(${scopeOf("OLD.")}, '')`, `coalesce(${scopeOf("NEW.")}, '')`];
  const on = (operation: string) => `AFTER ${operation.toUpperCase()} ON ${quote(table)}`;
  return new Map([
    [triggerName(table, "insert"), `CREATE TRIGGER ${quote(triggerName(table, "insert"))} ${on("insert")} BEGIN\n  ${log("NEW.", no, now)}\nEND`],
    [
      triggerName(table, "update"),
      `CREATE TRIGGER ${quote(triggerName(table, "update"))} ${on("update")} BEGIN\n  ${log("NEW.", `CASE WHEN ${sameKey} THEN ${old} ELSE '' END`, now)}\n  ${log("OLD.", old, no, ` AND NOT (${sameKey})`)}\nEND`,
    ],
    [triggerName(table, "delete"), `CREATE TRIGGER ${quote(triggerName(table, "delete"))} ${on("delete")} BEGIN\n  ${log("OLD.", old, no)}\nEND`],
  ]);
}

/** A row's second write in a version, in a table without a scope. */
const UNSCOPED_MERGE = "ON CONFLICT DO UPDATE SET deleted = excluded.deleted WHERE deleted <> excluded.deleted;";

/** The triggers where every write is logged in its order. */
function plainStatements(table: string, key: readonly string[], scope: string | null): Map<string, string> {
  const scopeOf = (prefix: "NEW." | "OLD.") => (scope ? `CAST(${prefix}${quote(scope)} AS TEXT)` : "NULL");
  const sameKey = `${rowIdSql(key, "OLD.")} IS ${rowIdSql(key, "NEW.")}`;
  // On a second write in the version, the start scope stays the first write's.
  const start = "coalesce(old_scope, scope, '')";
  const merge = scope
    ? `ON CONFLICT DO UPDATE SET deleted = excluded.deleted, scope = excluded.scope,
      old_scope = CASE WHEN ${start} IS excluded.scope THEN NULL ELSE ${start} END
    WHERE deleted <> excluded.deleted OR scope IS NOT excluded.scope;`
    : UNSCOPED_MERGE;
  const log = (prefix: "NEW." | "OLD.", deleted: 0 | 1, oldScope: string, when = "") =>
    `INSERT INTO _changes (version, tbl, row_id, deleted, at, scope, old_scope) SELECT v, ${literal(table)}, ${rowIdSql(key, prefix)}, ${deleted}, at, ${scopeOf(prefix)}, ${oldScope} FROM _sync_version WHERE id = 1${when}
    ${merge}`;
  const created = scope ? "''" : "NULL";
  const movedFrom = scope
    ? `CASE WHEN NOT (${sameKey}) THEN '' WHEN ${scopeOf("OLD.")} IS NOT ${scopeOf("NEW.")} THEN coalesce(${scopeOf("OLD.")}, '') END`
    : "NULL";
  const on = (operation: string) => `AFTER ${operation.toUpperCase()} ON ${quote(table)}`;
  return new Map([
    [triggerName(table, "insert"), `CREATE TRIGGER ${quote(triggerName(table, "insert"))} ${on("insert")} BEGIN\n  ${log("NEW.", 0, created)}\nEND`],
    [
      triggerName(table, "update"),
      `CREATE TRIGGER ${quote(triggerName(table, "update"))} ${on("update")} BEGIN\n  ${log("NEW.", 0, movedFrom)}\n  ${log("OLD.", 1, "NULL", ` AND NOT (${sameKey})`)}\nEND`,
    ],
    [triggerName(table, "delete"), `CREATE TRIGGER ${quote(triggerName(table, "delete"))} ${on("delete")} BEGIN\n  ${log("OLD.", 1, "NULL")}\nEND`],
  ]);
}

/** Raises the version for a transaction that will write ruled tables; returns the new version. */
export function raiseVersion(sql: SqlStorage, now: number): number {
  return sql.exec<{ v: number }>("UPDATE _sync_version SET v = v + 1, at = ? WHERE id = 1 RETURNING v", now).one().v;
}

const RESTORED_VERSIONS = 1_000_000;
/** Late 2023, before any object of this package was restored. */
const RESTORED_SINCE = 1_700_000_000_000;

/**
 * After a restore from a backup: the version jumps past every one a
 * device can hold from the time that was undone, and the log is dropped as
 * if pruned, so a device reconciles by visible IDs, each at the new version,
 * and fetches every row again. It jumps from the time in ms, where a new object's
 * versions start, or from the backup's version when an earlier restore put
 * that ahead of the clock. The jump itself grows by ten a millisecond, so a
 * second restore of the same backup goes past all that followed the first.
 * The margin is for an object that counted faster than the clock, as one may
 * in its first moments.
 */
export function restartVersions(sql: SqlStorage, now: number) {
  sql.exec("DELETE FROM _changes");
  const jump = RESTORED_VERSIONS + 10 * Math.max(0, now - RESTORED_SINCE);
  sql.exec("UPDATE _sync_version SET v = max(v, ?1) + ?2, pruned = max(v, ?1) + ?2, at = ?1 WHERE id = 1", now, jump);
}

/** The object's current version and the version through which the log may have been pruned. */
export function syncState(sql: SqlStorage): { version: number; pruned: number } {
  const row = sql.exec<{ v: number; pruned: number }>("SELECT v, pruned FROM _sync_version WHERE id = 1").one();
  return { version: row.v, pruned: row.pruned };
}

/** Whether the log holds every change after `fromVersion`, so deltas can catch a replica up from there. */
export function logReaches(sql: SqlStorage, fromVersion: number): boolean {
  const { version, pruned } = syncState(sql);
  return fromVersion >= pruned && fromVersion <= version;
}

/** How many rows changed after `fromVersion` up to `toVersion`, each counted once however often it was written. */
export function countChangedRows(sql: SqlStorage, fromVersion: number, toVersion: number): number {
  return sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM (SELECT DISTINCT tbl, row_id FROM _changes WHERE version > ? AND version <= ?)", fromVersion, toVersion)
    .one().n;
}

/** The log's size, for a host's own metrics. It reads every entry. */
export function logSize(sql: SqlStorage): { entries: number; oldest: number | null } {
  return sql.exec<{ entries: number; oldest: number | null }>("SELECT count(*) AS entries, min(at) AS oldest FROM _changes").one();
}

export type ChangedRows = { written: string[]; deleted: string[] };

/**
 * Rows changed after `fromVersion` up to `toVersion` (default: now), per
 * table, by each row's last entry: `written` rows exist now, `deleted` rows
 * don't. Check `logReaches` first; entries before `pruned` may be gone.
 */
export function changedRows(sql: SqlStorage, fromVersion: number, toVersion = syncState(sql).version): Map<string, ChangedRows> {
  const last = new Map<string, Map<string, boolean>>();
  const entries = sql.exec<{ tbl: string; row_id: string; deleted: number }>(
    "SELECT tbl, row_id, deleted FROM _changes WHERE version > ? AND version <= ? ORDER BY version",
    fromVersion,
    toVersion,
  );
  for (const entry of entries) {
    const rows = last.get(entry.tbl) ?? new Map<string, boolean>();
    rows.set(entry.row_id, entry.deleted === 1);
    last.set(entry.tbl, rows);
  }
  const changed = new Map<string, ChangedRows>();
  for (const [table, rows] of last) {
    const written: string[] = [];
    const deleted: string[] = [];
    for (const [id, gone] of rows) (gone ? deleted : written).push(id);
    changed.set(table, { written, deleted });
  }
  return changed;
}

/**
 * An ID as `changedScopes` holds it. A scope column may compare without case
 * or trailing spaces (`COLLATE NOCASE`, `RTRIM`), so a row of `Ann` is sent to
 * `ann` too, who must hear that it left. Every column is taken so: at worst a
 * person hears the ID of a row of someone whose ID differs only in that.
 */
export const personKey = (id: string) => id.replace(/ +$/, "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Who could have held each row changed after `fromVersion` up to
 * `toVersion`, per table and row: the row's scope at the start of each of
 * its versions, and at the end of each it outlived. A row created and
 * deleted, or moved through someone, within one version names no one for
 * it. Rows of tables without a scope are left out. Look someone up by their `personKey`.
 */
export function changedScopes(sql: SqlStorage, fromVersion: number, toVersion: number): Map<string, Map<string, Set<string>>> {
  const scopes = new Map<string, Map<string, Set<string>>>();
  const entries = sql.exec<{ tbl: string; row_id: string; deleted: number; scope: string | null; old_scope: string | null }>(
    "SELECT tbl, row_id, deleted, scope, old_scope FROM _changes WHERE version > ? AND version <= ? AND (scope IS NOT NULL OR old_scope IS NOT NULL)",
    fromVersion,
    toVersion,
  );
  for (const entry of entries) {
    const rows = scopes.get(entry.tbl) ?? new Map<string, Set<string>>();
    const people = rows.get(entry.row_id) ?? new Set<string>();
    const start = entry.old_scope ?? entry.scope;
    if (start) people.add(personKey(start));
    if (entry.deleted === 0 && entry.scope) people.add(personKey(entry.scope));
    rows.set(entry.row_id, people);
    scopes.set(entry.tbl, rows);
  }
  return scopes;
}

/** Each logged row's latest version in `table`. */
export function loggedVersions(sql: SqlStorage, table: string): Map<string, number> {
  const rows = sql.exec<{ row_id: string; v: number }>("SELECT row_id, max(version) AS v FROM _changes WHERE tbl = ? GROUP BY row_id", table);
  return new Map([...rows].map((row) => [row.row_id, row.v]));
}

/**
 * Brings the triggers in line with the rules: creates missing ones, replaces
 * ones whose SQL differs (a changed key, or a newer trigger shape) and drops
 * those of tables that lost their rule. Reading `sqlite_master` writes
 * nothing when every trigger is in place. It turns `recursive_triggers` on
 * and compares the rules' `revision` (above): call it on every start.
 */
export function reconcileTriggers(storage: DurableObjectStorage, rules: LoggedRules | undefined): { created: string[]; dropped: string[] } {
  const { sql } = storage;
  if (rules?.tables.size) sql.exec("PRAGMA recursive_triggers = ON");
  const changed = reconcileTriggerNames(storage, rules);
  // For a host whose own migrations made the sync tables, from before an object had a life.
  if (rules?.tables.size) for (const statement of LIFE_SQL) sql.exec(statement);
  reconcileRevision(storage, rules?.revision, Date.now());
  return changed;
}

/** Has every device reconcile once when the rules' revision isn't the one the object last ran. Rules without one forget the last: after a rollback, the same revision is a change again. */
function reconcileRevision(storage: DurableObjectStorage, revision: string | undefined, now: number) {
  const { sql } = storage;
  if (revision === undefined) {
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sync_meta'").toArray().length) sql.exec("DELETE FROM _sync_meta WHERE key = 'rules'");
    return;
  }
  sql.exec("CREATE TABLE IF NOT EXISTS _sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
  const last = sql.exec<{ value: string }>("SELECT value FROM _sync_meta WHERE key = 'rules'").toArray()[0];
  if (last?.value === revision) return;
  storage.transactionSync(() => {
    sql.exec("INSERT INTO _sync_meta (key, value) VALUES ('rules', ?) ON CONFLICT DO UPDATE SET value = excluded.value", revision);
    sql.exec("UPDATE _sync_version SET v = v + 1, pruned = v + 1, at = ? WHERE id = 1", now);
  });
}

function reconcileTriggerNames(storage: DurableObjectStorage, rules: LoggedRules | undefined): { created: string[]; dropped: string[] } {
  const { sql } = storage;
  const wanted = new Map<string, string>();
  const nested = rules?.tables.size ? nestedWrites(sql) : () => false;
  for (const rule of rules?.tables.values() ?? []) {
    const key = sql
      .exec<{ name: string }>("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", rule.name)
      .toArray()
      .map((row) => row.name);
    if (key.length === 0) throw new Error(`Ruled table ${rule.name} doesn't exist or has no primary key`);
    if (key.join("\n") !== rule.key.join("\n"))
      throw new Error(`Ruled table ${rule.name} has key (${key.join(", ")}) in SQLite but (${rule.key.join(", ")}) in its schema`);
    for (const [name, statement] of triggerStatements(rule.name, rule.key, rule.scope?.column ?? null, { nested: nested(rule.name) })) wanted.set(name, statement);
  }
  const present = sql
    .exec<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, ?) = ?",
      TRIGGER_PREFIX.length,
      TRIGGER_PREFIX,
    )
    .toArray();
  const created: string[] = [];
  const dropped: string[] = [];
  const presentSql = new Map(present.map((row) => [row.name, row.sql]));
  const toDrop = present.filter((row) => wanted.get(row.name) !== row.sql).map((row) => row.name);
  const toCreate = [...wanted].filter(([name, statement]) => presentSql.get(name) !== statement);
  if (toDrop.length === 0 && toCreate.length === 0) return { created, dropped };
  storage.transactionSync(() => {
    for (const name of toDrop) {
      sql.exec(`DROP TRIGGER IF EXISTS ${quote(name)}`);
      if (!wanted.has(name)) dropped.push(name);
    }
    for (const [name, statement] of toCreate) {
      sql.exec(statement);
      created.push(name);
    }
  });
  return { created, dropped };
}

/** What a trigger's text writes: the names after the words that write, however they are quoted. */
const TRIGGER_WRITE = /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s*("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[^\s"'`[(;]+)/gi;
const COMMENT = /("(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\])|--[^\n]*|\/\*[\s\S]*?\*\//g;

function writtenBy(trigger: string): string[] {
  const text = trigger.replace(COMMENT, (_all, quoted?: string) => quoted ?? " ");
  return [...text.matchAll(TRIGGER_WRITE)].map(([, name = ""]) => (/^["'`]/.test(name) ? name.slice(1, -1).replaceAll(name[0]! + name[0]!, name[0]!) : name.startsWith("[") ? name.slice(1, -1) : name));
}

/** By a table in lower case, those whose writes write it: through a trigger of the host's, or a foreign key that acts. */
function tableWriters(sql: SqlStorage): Map<string, Set<string>> {
  // The runtime's own tables (`_cf_KV`, `_cf_METADATA`, made by the alarm and KV APIs) refuse pragmas with SQLITE_AUTH.
  const own = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'";
  const known = new Map([...sql.exec<{ name: string }>(own)].map(({ name }) => [name.toLowerCase(), name]));
  const writersOf = new Map<string, Set<string>>();
  const writes = (writer: string, written: string) => {
    const writers = writersOf.get(written.toLowerCase()) ?? new Set<string>();
    writersOf.set(written.toLowerCase(), writers.add(known.get(writer.toLowerCase()) ?? writer));
  };
  const keys = sql.exec<{ child: string; parent: string }>(
    `WITH tables AS MATERIALIZED (${own})
    SELECT DISTINCT tables.name AS child, keys."table" AS parent FROM tables, pragma_foreign_key_list(tables.name) AS keys
    WHERE upper(keys.on_update) IN ('CASCADE', 'SET NULL', 'SET DEFAULT') OR upper(keys.on_delete) IN ('CASCADE', 'SET NULL', 'SET DEFAULT')`,
  );
  for (const { child, parent } of keys) writes(parent, child);
  const triggers = sql.exec<{ tbl_name: string; sql: string }>("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, ?) <> ?", TRIGGER_PREFIX.length, TRIGGER_PREFIX);
  for (const trigger of triggers) for (const table of writtenBy(trigger.sql)) writes(trigger.tbl_name, table);
  return writersOf;
}

/** Whether a write of a table can set off another write of it, before its own triggers have all run. */
function nestedWrites(sql: SqlStorage): (table: string) => boolean {
  const writersOf = tableWriters(sql);
  return (table) => {
    const own = table.toLowerCase();
    const seen = new Set<string>();
    const queue = [own];
    while (queue.length) {
      for (const writer of writersOf.get(queue.pop()!) ?? []) {
        const name = writer.toLowerCase();
        if (name === own) return true;
        if (!seen.has(name)) queue.push(name);
        seen.add(name);
      }
    }
    return false;
  };
}

/**
 * Tables whose writes can write a ruled table: the ruled tables, those that a
 * trigger on them has write one, and, through foreign keys with `CASCADE`,
 * `SET NULL` or `SET DEFAULT`, their parents, transitively. Names are as the
 * database has them, and compared without case, as SQLite does.
 */
export function tablesReachingRules(sql: SqlStorage, ruled: Iterable<string>): Set<string> {
  const reaching = new Set(ruled);
  if (reaching.size === 0) return reaching;
  const writersOf = tableWriters(sql);
  const queue = [...reaching];
  while (queue.length) {
    for (const writer of writersOf.get(queue.pop()!.toLowerCase()) ?? []) {
      if (reaching.has(writer)) continue;
      reaching.add(writer);
      queue.push(writer);
    }
  }
  return reaching;
}

/** A statement that may write without a leading verb a statement reader sees (`WITH … INSERT`). */
const UNREAD_WRITE = /^\s*with\b[\s\S]*\b(?:insert|update|delete|replace)\b/i;

/**
 * Whether a statement can write a ruled table, so the version must rise
 * before it runs. `write` is the table the statement writes when the host
 * could read it, `reaching` the result of `tablesReachingRules`.
 */
export function writesRuledTable(reaching: ReadonlySet<string>, write: string | null, statement: string): boolean {
  if (!write) return UNREAD_WRITE.test(statement);
  return reaching.has(write) || [...reaching].some((table) => table.toLowerCase() === write.toLowerCase());
}

/** When the next prune should run after one bounded run, or null when the log is empty. */
export function nextPruneDelay(sql: SqlStorage, now: number, windowMs: number, more: boolean): number | null {
  const oldest = sql.exec<{ at: number }>("SELECT at FROM _changes ORDER BY version LIMIT 1").toArray()[0];
  if (!more && !oldest) return null;
  return more ? PRUNE_AGAIN_MS : Math.max(PRUNE_INTERVAL_MS, oldest!.at + windowMs - now);
}

/**
 * Deletes entries older than the window, oldest first, at most `maxRows`.
 * `pruned` moves first, in the same transaction, so a device never trusts a
 * log that no longer reaches. Each batch reads at most `PRUNE_BATCH` entries.
 */
export function pruneChanges(storage: DurableObjectStorage, now: number, windowMs: number, maxRows = PRUNE_ROWS_PER_RUN): { deleted: number; more: boolean } {
  const { sql } = storage;
  const cutoff = now - windowMs;
  let deleted = 0;
  while (deleted < maxRows) {
    const limit = Math.min(PRUNE_BATCH, maxRows - deleted);
    const batch = sql
      .exec<{ version: number; tbl: string; row_id: string; at: number }>(
        "SELECT version, tbl, row_id, at FROM _changes ORDER BY version, tbl, row_id LIMIT ?",
        limit,
      )
      .toArray();
    // Versions rise with time, so the old entries are a prefix.
    let old = 0;
    for (const row of batch) {
      if (row.at >= cutoff) break;
      old++;
    }
    const last = batch[old - 1];
    if (!last) return { deleted, more: false };
    storage.transactionSync(() => {
      sql.exec("UPDATE _sync_version SET pruned = max(pruned, ?) WHERE id = 1", last.version);
      sql.exec("DELETE FROM _changes WHERE (version, tbl, row_id) <= (?, ?, ?)", last.version, last.tbl, last.row_id);
    });
    deleted += old;
    if (old < batch.length || batch.length < limit) return { deleted, more: false };
  }
  return { deleted, more: true };
}
