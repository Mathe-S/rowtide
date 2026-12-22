import { all, rowIdSql, SyncRefusal, type Json, type SyncCaller, type TableRule } from "../core/index.js";
import { loggedVersions, syncState } from "./change-log.js";

/**
 * What one caller may hold of one ruled table: the rows their role's
 * condition admits, less `history`, with their role's columns (a masked
 * column as its expression). Both functions read in one synchronous turn,
 * so what they return is as of the `version` they report. Pass a caller
 * whose role the server derived.
 */

/** One table's rows for a device: SQL column names, then each row's ID and values in that order. */
export type VisibleRows = { table: string; version: number; columns: string[]; ids: string[]; rows: Json[][] };

/**
 * Each visible row's ID with the version of its last write. A row whose
 * last write the log lost, or that is older than `pruned`, reports `pruned`:
 * what a device holds of it from before then can't be trusted. A
 * device keeps a row it holds when that version is at most its copy's,
 * fetches it otherwise, fetches IDs it lacks and drops the IDs not listed.
 */
export type VisibleIds = { table: string; version: number; pruned: number; rows: [id: string, version: number][] };

/** The application's SQL builder: fragments keep their bound values. */
export type SqlBuilder<Sql> = {
  /** A template whose interpolated fragments nest and whose other values are bound. */
  sql(strings: TemplateStringsArray, ...values: unknown[]): Sql;
  /** Trusted SQL text. */
  raw(text: string): Sql;
  join(parts: Sql[], separator: Sql): Sql;
  /** All of the conditions. */
  and(...conditions: Sql[]): Sql | undefined;
};

/** A row filter: the SQL condition for a caller, or undefined for none. */
export type RowFilter<Sql, Db> = (caller: SyncCaller, db: Db) => Sql | undefined;

/** The ruled tables a source reads from. */
export type VisibilityRules<Sql, Db> = { readonly tables: ReadonlyMap<string, TableRule<Sql, RowFilter<Sql, Db>, unknown>> };

/** Where visible rows are read: the database, its raw SQL (for the change log), the rules and the SQL builder. */
export type SyncSource<Sql, Db extends { values<T extends unknown[]>(query: Sql): T[] }> = {
  db: Db;
  sql: SqlStorage;
  rules: VisibilityRules<Sql, Db>;
  build: SqlBuilder<Sql>;
};

type AnyDb<Sql> = { values<T extends unknown[]>(query: Sql): T[] };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function ruleOf<Sql, Db>(rules: VisibilityRules<Sql, Db>, table: string) {
  const rule = rules.tables.get(table);
  // A device may name any table; one without a rule is never sent.
  if (!rule) throw new SyncRefusal("invalid_args", { cause: new Error(`No visibility rule for table ${table}`) });
  return rule;
}

/** The WHERE conditions for the caller, or null when their role may hold none of the table. */
function conditions<Sql, Db>(
  { sql, raw }: SqlBuilder<Sql>,
  rule: TableRule<Sql, RowFilter<Sql, Db>, unknown>,
  caller: SyncCaller,
  db: Db,
): { columns: readonly string[]; masked: ReadonlyMap<string, Sql>; where: Sql[] } | null {
  const role = rule.roles.get(caller.role);
  if (!role) return null;
  const where: Sql[] = [];
  // A scoped role's rows are the caller's, whatever its condition says.
  if (role.scoped) {
    if (!rule.scope) throw new Error(`Role ${caller.role} of ${rule.name} is scoped without a scope column`);
    where.push(sql`${raw(`${quote(rule.name)}.${quote(rule.scope.column)}`)} = ${caller[rule.scope.is]}`);
  }
  if (role.rows !== all) {
    const rows = role.rows(caller, db);
    if (!rows) return null;
    where.push(rows);
  }
  const history = rule.history?.(caller, db);
  if (history) where.push(sql`NOT coalesce((${history}), 0)`);
  return { columns: role.columns, masked: role.masked, where };
}

/** The row ID and `columns` of the rule's rows meeting `where` (and among `ids`), a masked column as its expression. */
function select<Sql>(
  { sql, raw, join, and }: SqlBuilder<Sql>,
  rule: TableRule<Sql, unknown, unknown>,
  columns: readonly string[],
  where: Sql[],
  ids?: readonly string[],
  masked?: ReadonlyMap<string, Sql>,
): Sql {
  const table = quote(rule.name);
  const id = rowIdSql(rule.key, `${table}.`);
  const all = [...where];
  if (ids) all.push(sql`${raw(id)} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
  const list = join([raw(id), ...columns.map((column) => masked?.get(column) ?? raw(`${table}.${quote(column)}`))], raw(", "));
  const order = rule.key.map((column) => `${table}.${quote(column)}`).join(", ");
  const filter = all.length ? sql` WHERE ${and(...all)}` : sql``;
  return sql`SELECT ${list} FROM ${raw(table)}${filter} ORDER BY ${raw(order)}`;
}

function toJson(value: unknown, table: string): Json {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) throw new Error(`Table ${table} holds a blob, which a device copy can't take`);
  return value as Json;
}

/**
 * The caller's visible rows of `table`, all of them or only those among
 * `ids` (for a device's `rows`, or to check written rows against the rule).
 * A role with no entry, or no role, gets no rows. Throws `invalid_args` for
 * a table without a rule.
 */
export function visibleRows<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
  options: { ids?: readonly string[] } = {},
): VisibleRows {
  const rule = ruleOf(rules, table);
  const { version } = syncState(storage);
  const visible = caller ? conditions(build, rule, caller, db) : null;
  if (!visible || options.ids?.length === 0) return { table, version, columns: visible ? [...visible.columns] : [], ids: [], rows: [] };
  const found = db.values<unknown[]>(select(build, rule, visible.columns, visible.where, options.ids, visible.masked));
  return {
    table,
    version,
    columns: [...visible.columns],
    ids: found.map((row) => String(row[0])),
    rows: found.map((row) => row.slice(1).map((value) => toJson(value, table))),
  };
}

/** The caller's visible row IDs of `table` with each row's version (`VisibleIds`). */
export function visibleIds<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
): VisibleIds {
  const rule = ruleOf(rules, table);
  const { version, pruned } = syncState(storage);
  const visible = caller ? conditions(build, rule, caller, db) : null;
  if (!visible) return { table, version, pruned, rows: [] };
  const ids = db.values<[unknown]>(select(build, rule, [], visible.where)).map((row) => String(row[0]));
  const logged = loggedVersions(storage, rule.name);
  return { table, version, pruned, rows: ids.map((id) => [id, Math.max(logged.get(id) ?? pruned, pruned)]) };
}
