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

/** Whether everyone of the role sees the same rows and values: all rows, nothing masked and no history, each of which may ask who it is. */
export function seesWholeTable(rule: TableRule<unknown, unknown, unknown>, role: string): boolean {
  const entry = rule.roles.get(role);
  return entry !== undefined && entry.rows === all && !entry.scoped && entry.masked.size === 0 && !rule.history;
}

/** By a role's masks, the tables they read besides the row itself, in lower case; null when that can't be told. */
const maskTables = new WeakMap<object, ReadonlySet<string> | null>();

/**
 * Whether a mask of the role reads one of `tables`, so that a write there may
 * change what is sent of rows that weren't written. SQLite says which tables
 * the masks' own SQL opens; when it can't, the answer is yes.
 */
export function masksRead<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, build: { sql, raw, join } }: SyncSource<Sql, Db>,
  rule: TableRule<Sql, unknown, unknown>,
  role: string,
  tables: readonly string[],
): boolean {
  const masked = rule.roles.get(role)?.masked;
  if (!masked?.size || !tables.length) return false;
  let read = maskTables.get(masked);
  if (read === undefined) {
    try {
      const pages = new Map(storage.exec<{ rootpage: number; tbl_name: string }>("SELECT rootpage, tbl_name FROM sqlite_master WHERE rootpage > 0").toArray().map((row) => [row.rootpage, row.tbl_name.toLowerCase()]));
      const steps = db.values<[addr: number, opcode: string, p1: number, p2: number]>(sql`EXPLAIN SELECT ${join([...masked.values()], raw(", "))} FROM ${raw(quote(rule.name))}`);
      // A table or an index of it, named by the page it starts at.
      const opened = steps.filter(([, opcode]) => opcode === "OpenRead" || opcode === "ReopenIdx").map(([, , , page]) => pages.get(page));
      // The rows themselves are read once: a second time is a mask that looks at others of them.
      const own = opened.indexOf(rule.name.toLowerCase());
      // A virtual table (full-text search) is opened another way, and doesn't say its name.
      if (own < 0 || opened.includes(undefined) || steps.some(([, opcode]) => opcode === "VOpen")) throw new Error("Not a plan this can read");
      read = new Set(opened.filter((_, at) => at !== own) as string[]);
    } catch {
      read = null;
    }
    maskTables.set(masked, read);
  }
  return read === null || tables.some((table) => read!.has(table.toLowerCase()));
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
  among?: Asked | null,
  masked?: ReadonlyMap<string, Sql>,
): Sql {
  const table = quote(rule.name);
  const id = rowIdSql(rule.key, `${table}.`);
  // Each in brackets: a host may write a condition as `a OR b`, and `and` puts none around raw SQL.
  const all = where.map((condition) => sql`(${condition})`);
  if (among) {
    const ids = JSON.stringify(among.ids);
    // The key first, which its index finds: the row ID, an expression over it, would read every row.
    if (among.key) all.push(sql`${raw(among.key)}${ids}))`);
    all.push(sql`${raw(id)} IN (SELECT value FROM json_each(${ids}))`);
  }
  const list = join([raw(id), ...columns.map((column) => masked?.get(column) ?? raw(`${table}.${quote(column)}`))], raw(", "));
  const order = rule.key.map((column) => `${table}.${quote(column)}`).join(", ");
  const filter = all.length ? sql` WHERE ${and(...all)}` : sql``;
  return sql`SELECT ${list} FROM ${raw(table)}${filter} ORDER BY ${raw(order)}`;
}

/** What a rule's column can hold: `plain` when it is an INTEGER or TEXT one, `text` when a number in it becomes text. */
type KeyColumn = { plain: boolean; text: boolean; nullable: boolean };
/** By rule, its columns looked at. */
const keyColumns = new WeakMap<object, Map<string, KeyColumn>>();

function keyColumn(storage: SqlStorage, rule: { name: string }, name: string): KeyColumn {
  let known = keyColumns.get(rule);
  if (!known) keyColumns.set(rule, (known = new Map()));
  let column = known.get(name);
  if (!column) {
    const [{ type, required } = { type: "", required: 0 }] = storage
      .exec<{ type: string; required: number }>('SELECT type, "notnull" AS required FROM pragma_table_info(?) WHERE name = ?', rule.name, name)
      .toArray();
    column = { plain: /INT|CHAR|CLOB|TEXT/i.test(type), text: !/INT/i.test(type) && /CHAR|CLOB|TEXT/i.test(type), nullable: !required };
    known.set(name, column);
  }
  return column;
}

/** Row IDs to read the rows of, and the start of a condition on the key's own columns for them, up to their JSON, or null when only the row ID can tell. */
type Asked = { ids: readonly string[]; key: string | null };

/** Of these IDs, which a device may have made up, those that can be a row's: one that can't be costs no reading, and doesn't keep the others from the key's index. */
function keyAmong(storage: SqlStorage, rule: { name: string; key: readonly string[] }, ids: readonly string[]): Asked {
  const { name, key } = rule;
  const columns = key.map((column) => keyColumn(storage, rule, column));
  const names = key.map((column) => `${quote(name)}.${quote(column)}`);
  // SQLite compares such a column with an ID given as text by the column's own values, so its index is used.
  if (key.length === 1) return { ids, key: columns[0]!.plain ? `${names[0]} IN (SELECT value FROM json_each(` : null };
  let sure = key.length;
  const possible = ids.filter((id) => {
    const parts = keyParts(id);
    if (parts?.length !== key.length) return false;
    if (!parts.every((part, at) => typeof part === "string" || (typeof part === "number" && !columns[at]!.text) || (part === null && columns[at]!.nullable))) return false;
    // Null equals nothing, and a fraction may not survive its JSON: the key is looked up by the columns before one.
    const unsure = parts.findIndex((part) => typeof part !== "string" && !Number.isSafeInteger(part));
    if (unsure !== -1) sure = Math.min(sure, unsure);
    return true;
  });
  const first = names.slice(0, sure);
  return { ids: possible, key: sure ? `(${first.join(", ")}) IN (SELECT ${first.map((_, at) => `json_extract(value, '$[${at}]')`).join(", ")} FROM json_each(` : null };
}

function keyParts(id: string): unknown[] | null {
  try {
    const parts: unknown = JSON.parse(id);
    return Array.isArray(parts) ? parts : null;
  } catch {
    return null;
  }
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
  const among = visible && options.ids && keyAmong(storage, rule, options.ids);
  if (!visible || among?.ids.length === 0) return { table, version, columns: visible ? [...visible.columns] : [], ids: [], rows: [] };
  const found = db.values<unknown[]>(select(build, rule, visible.columns, visible.where, among, visible.masked));
  return {
    table,
    version,
    columns: [...visible.columns],
    ids: found.map((row) => String(row[0])),
    rows: found.map((row) => row.slice(1).map((value) => toJson(value, table))),
  };
}

/**
 * The caller's visible row IDs of `table` with each row's version
 * (`VisibleIds`). `again`: what the device holds of these rows may be old
 * though they weren't written (`masksRead`). Their version is then past the
 * object's own, which has every device ask for them.
 */
export function visibleIds<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
  { again }: { again?: boolean } = {},
): VisibleIds {
  const rule = ruleOf(rules, table);
  const { version, pruned } = syncState(storage);
  const visible = caller ? conditions(build, rule, caller, db) : null;
  if (!visible) return { table, version, pruned, rows: [] };
  const ids = db.values<[unknown]>(select(build, rule, [], visible.where)).map((row) => String(row[0]));
  if (again) return { table, version, pruned, rows: ids.map((id) => [id, version + 1]) };
  const logged = loggedVersions(storage, rule.name);
  return { table, version, pruned, rows: ids.map((id) => [id, Math.max(logged.get(id) ?? pruned, pruned)]) };
}
