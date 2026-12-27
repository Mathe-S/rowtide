import { all, rowIdSql, SyncRefusal, type CompiledScope, type Json, type ScopeRef, type SyncCaller, type TableRule } from "../core/index.js";
import { loggedVersions, syncState } from "./change-log.js";

/**
 * What one caller may hold of one ruled table: the rows their role's
 * condition admits, less `history`, with their role's columns (a masked
 * column as its expression). Of a table sent in parts, those of them that
 * one of the given scopes admits: a scope is joined to the role's condition
 * with AND, so it only narrows. The functions read in one synchronous turn,
 * so what they return is as of the `version` they report. Pass a caller
 * whose role the server derived.
 */

/** One table's rows for a device: SQL column names, then each row's ID and values in that order. */
export type VisibleRows = { table: string; version: number; columns: string[]; ids: string[]; rows: Json[][] };

/**
 * Each visible row's ID with the version of its last write. A row whose
 * last write the log lost, or that is older than `pruned`, reports `pruned`:
 * what a device holds of it from before then can't be trusted. A
 * device keeps a row it holds when that version is at most its replica's,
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

/** The rows of a table in one part (`ScopeInput`): the SQL condition for the scope's arguments, or undefined for none. */
export type PartFilter<Sql, Db> = (args: Json, db: Db) => Sql | undefined;

/** The ruled tables a source reads from, and the scopes when it sends some in parts. */
export type VisibilityRules<Sql, Db> = {
  readonly tables: ReadonlyMap<string, TableRule<Sql, RowFilter<Sql, Db>, unknown, PartFilter<Sql, Db>>>;
  readonly scopes?: ReadonlyMap<string, CompiledScope>;
  /** The tables never sent, with why, for `explainRow`. */
  readonly notSent?: ReadonlyMap<string, string>;
};

/** Which parts to read of a table sent in parts: those of the given scopes (none when left out), or `every` row the role may see. */
export type Parts = readonly ScopeRef[] | "every";
/** Scopes one query asks for: each binds values, and a query takes 100. */
const SCOPES_PER_QUERY = 20;

/** Where visible rows are read: the database, its raw SQL (for the change log), the rules and the SQL builder. */
export type SyncSource<Sql, Db extends { values<T extends unknown[]>(query: Sql): T[] }> = {
  db: Db;
  sql: SqlStorage;
  rules: VisibilityRules<Sql, Db>;
  build: SqlBuilder<Sql>;
};

type AnyDb<Sql> = { values<T extends unknown[]>(query: Sql): T[] };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function ruleOf<Sql, Db>(rules: VisibilityRules<Sql, Db>, table: string) {
  const rule = rules.tables.get(table);
  // A device may name any table; one without a rule is never sent.
  if (!rule) throw new SyncRefusal("invalid_args", { cause: new Error(`No visibility rule for table ${table}`) });
  return rule;
}

/** Whether everyone of the role with the same scopes sees the same rows and values: all rows, nothing masked and no history, each of which may ask who it is. */
export function seesWholeTable(rule: TableRule<unknown, unknown, unknown, unknown>, role: string): boolean {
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
  rule: TableRule<Sql, unknown, unknown, unknown>,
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

/** What the caller may hold of a table. `wheres`: the conditions of each query it takes, whose rows together are theirs. */
type Visible<Sql> = { columns: readonly string[]; masked: ReadonlyMap<string, Sql>; wheres: Sql[][] };

/**
 * What each part of a rule asks of a row for the caller, all of which must
 * hold; null for one that asks nothing, and `rows` "none" for a condition
 * that admits no row. Null when their role has no entry.
 */
export function asks<Sql, Db>(
  { sql, raw }: SqlBuilder<Sql>,
  rule: TableRule<Sql, RowFilter<Sql, Db>, unknown, PartFilter<Sql, Db>>,
  caller: SyncCaller,
  db: Db,
): { scoped: Sql | null; rows: Sql | null | "none"; history: Sql | null } | null {
  const role = rule.roles.get(caller.role);
  if (!role) return null;
  let scoped: Sql | null = null;
  // A scoped role's rows are the caller's, whatever its condition says.
  if (role.scoped) {
    if (!rule.scope) throw new Error(`Role ${caller.role} of ${rule.name} is scoped without a scope column`);
    scoped = sql`${raw(`${quote(rule.name)}.${quote(rule.scope.column)}`)} = ${caller[rule.scope.is]}`;
  }
  const rows = role.rows === all ? null : (role.rows(caller, db) ?? "none");
  const history = rule.history?.(caller, db);
  return { scoped, rows, history: history ? sql`NOT coalesce((${history}), 0)` : null };
}

/** The WHERE conditions for the caller, or null when they may hold none of the table: their role has no entry, or no scope has rows of it. */
function conditions<Sql, Db>(
  build: SqlBuilder<Sql>,
  rule: TableRule<Sql, RowFilter<Sql, Db>, unknown, PartFilter<Sql, Db>>,
  caller: SyncCaller,
  db: Db,
  parts: Parts = [],
): Visible<Sql> | null {
  const { sql, raw, join } = build;
  const role = rule.roles.get(caller.role);
  const asked = asks(build, rule, caller, db);
  if (!role || !asked || asked.rows === "none") return null;
  const where = [asked.scoped, asked.rows, asked.history].filter((condition): condition is Sql & {} => condition !== null);
  const visible = { columns: role.columns, masked: role.masked };
  if (!rule.parts || parts === "every") return { ...visible, wheres: [where] };
  const admits: Sql[] = [];
  for (const { scope, args } of parts) {
    const part = rule.parts.get(scope)?.(args, db);
    if (part) admits.push(sql`(${part})`);
  }
  if (admits.length === 0) return null;
  const wheres: Sql[][] = [];
  for (let at = 0; at < admits.length; at += SCOPES_PER_QUERY) wheres.push([...where, sql`(${join(admits.slice(at, at + SCOPES_PER_QUERY), raw(" OR "))})`]);
  return { ...visible, wheres };
}

/** The rows of every query, each once: two scopes may have the same row. */
function read<Sql, Row extends unknown[]>(db: AnyDb<Sql>, visible: Visible<Sql>, query: (where: Sql[]) => Sql): Row[] {
  const [first, ...rest] = visible.wheres.map((where) => db.values<Row>(query(where)));
  if (!rest.length) return first ?? [];
  const rows = new Map<unknown, Row>();
  for (const row of [first!, ...rest].flat()) rows.set(row[0], row);
  return [...rows.values()];
}

/** Whether the row with this ID meets a condition; without one, whether it is there at all. */
export function meets<Sql, Db extends AnyDb<Sql>>({ db, sql: storage, build }: SyncSource<Sql, Db>, rule: { readonly name: string; readonly key: readonly string[] }, id: string, condition?: Sql): boolean {
  const among = keyAmong(storage, rule, [id]);
  return db.values(select(build, rule, [], condition === undefined ? [] : [condition], { among })).length > 0;
}

/** The row ID and `columns` of the rule's rows meeting `where` (and among `ids`), a masked column as its expression. */
function select<Sql>(
  { sql, raw, join, and }: SqlBuilder<Sql>,
  rule: { readonly name: string; readonly key: readonly string[] },
  columns: readonly string[],
  where: Sql[],
  { among, masked, limit }: { among?: Asked | null; masked?: ReadonlyMap<string, Sql>; limit?: number } = {},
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
  return sql`SELECT ${list} FROM ${raw(table)}${filter} ORDER BY ${raw(order)}${limit === undefined ? sql`` : sql` LIMIT ${limit}`}`;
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
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) throw new Error(`Table ${table} holds a blob, which a replica can't take`);
  return value as Json;
}

/**
 * The caller's visible rows of `table`, all of them or only those among
 * `ids` (for a device's `rows`, or to check written rows against the rule),
 * and in these `parts` when it is sent in parts.
 * A role with no entry, or no role, gets no rows. Throws `invalid_args` for
 * a table without a rule.
 */
export function visibleRows<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
  options: { ids?: readonly string[]; parts?: Parts } = {},
): VisibleRows {
  const rule = ruleOf(rules, table);
  const { version } = syncState(storage);
  const visible = caller ? conditions(build, rule, caller, db, options.parts) : null;
  const among = visible && options.ids && keyAmong(storage, rule, options.ids);
  if (!visible || among?.ids.length === 0) return { table, version, columns: visible ? [...visible.columns] : [], ids: [], rows: [] };
  const found = read<Sql, unknown[]>(db, visible, (where) => select(build, rule, visible.columns, where, { among, masked: visible.masked }));
  return { table, version, ...rowsOf(table, visible.columns, found) };
}

const rowsOf = (table: string, columns: readonly string[], found: unknown[][]) => ({
  columns: [...columns],
  ids: found.map((row) => String(row[0])),
  rows: found.map((row) => row.slice(1).map((value) => toJson(value, table))),
});

/**
 * The next `limit` of the caller's visible rows by key, after the row whose
 * key is `after` (null from the start), for a snapshot in pages. `next` is
 * the last one's key, or null when no row can follow. A table sent in parts
 * has none: a device asks for each part (`follow`).
 */
export function visiblePage<Sql, Db extends AnyDb<Sql>>(
  { db, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller,
  table: string,
  after: readonly unknown[] | null,
  limit: number,
): Omit<VisibleRows, "version"> & { next: unknown[] | null } {
  const rule = ruleOf(rules, table);
  const visible = conditions(build, rule, caller, db);
  if (!visible) return { table, columns: [], ids: [], rows: [], next: null };
  const [base = []] = visible.wheres;
  const where = after ? [...base, following(build, rule, after)] : base;
  const found = db.values<unknown[]>(select(build, rule, visible.columns, where, { masked: visible.masked, limit }));
  // The key's columns come first, as themselves.
  const last = found.length === limit ? found.at(-1)!.slice(1, 1 + rule.key.length) : null;
  return { table, ...rowsOf(table, visible.columns, found), next: last };
}

/** Rows whose key sorts after `last`. */
function following<Sql>({ sql, raw, join }: SqlBuilder<Sql>, rule: { name: string; key: readonly string[] }, last: readonly unknown[]): Sql {
  const columns = rule.key.map((column) => `${quote(rule.name)}.${quote(column)}`);
  if (!last.includes(null)) return sql`(${raw(columns.join(", "))}) > (${join(last.map((value) => sql`${value}`), raw(", "))})`;
  // Comparing with a null says nothing, though nulls sort first (a composite key may hold them).
  const steps = columns.map((column, at) => {
    const same = columns.slice(0, at).map((earlier, index) => sql`${raw(earlier)} IS ${last[index]} AND `);
    return sql`(${join(same, raw(""))}${raw(column)} ${last[at] === null ? raw("IS NOT NULL") : sql`> ${last[at]}`})`;
  });
  return sql`(${join(steps, raw(" OR "))})`;
}

/**
 * The caller's visible row IDs of `table` with each row's version
 * (`VisibleIds`). `among`: only of the rows whose `column` holds one of
 * `ids`, for a device that has everything written up to now; their versions
 * are 0. `again`: what the device holds of these rows may be old though they
 * weren't written (`masksRead`). Their version is then past the object's own,
 * which has every device ask for them.
 */
export function visibleIds<Sql, Db extends AnyDb<Sql>>(
  { db, sql: storage, rules, build }: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
  { among, parts, again }: { among?: { column: string; ids: readonly string[] }; parts?: Parts; again?: boolean } = {},
): VisibleIds {
  const rule = ruleOf(rules, table);
  const { version, pruned } = syncState(storage);
  const visible = caller ? conditions(build, rule, caller, db, parts) : null;
  if (!visible) return { table, version, pruned, rows: [] };
  if (among) {
    const { sql, raw } = build;
    const column = `${quote(rule.name)}.${quote(among.column)}`;
    const ids = JSON.stringify(among.ids);
    const named = [sql`CAST(${raw(column)} AS TEXT) IN (SELECT value FROM json_each(${ids}))`];
    if (keyColumn(storage, rule, among.column).plain) named.unshift(sql`${raw(column)} IN (SELECT value FROM json_each(${ids}))`);
    return { table, version, pruned, rows: read<Sql, [unknown]>(db, visible, (where) => select(build, rule, [], [...named, ...where])).map((row) => [String(row[0]), again ? version + 1 : 0]) };
  }
  const ids = idsOf(build, rule, db, visible);
  if (again) return { table, version, pruned, rows: ids.map((id) => [id, version + 1]) };
  const logged = loggedVersions(storage, rule.name);
  return { table, version, pruned, rows: ids.map((id) => [id, Math.max(logged.get(id) ?? pruned, pruned)]) };
}

const idsOf = <Sql>(build: SqlBuilder<Sql>, rule: { name: string; key: readonly string[] }, db: AnyDb<Sql>, visible: Visible<Sql>): string[] =>
  read<Sql, [unknown]>(db, visible, (where) => select(build, rule, [], where)).map((row) => String(row[0]));

/** The IDs of the caller's visible rows of `table` in these parts and in none of `but`: what a device drops with them. */
export function idsOnlyIn<Sql, Db extends AnyDb<Sql>>({ db, rules, build }: SyncSource<Sql, Db>, caller: SyncCaller, table: string, parts: Parts, but: Parts): string[] {
  const rule = ruleOf(rules, table);
  const ids = (of: Parts) => {
    const visible = conditions(build, rule, caller, db, of);
    return visible ? idsOf(build, rule, db, visible) : [];
  };
  const found = ids(parts);
  if (!found.length) return found;
  const kept = new Set(ids(but));
  return found.filter((id) => !kept.has(id));
}

/** By rule, the table's columns, each with the SQL of what a role that isn't sent it reads: what a replica has there. */
const allColumns = new WeakMap<object, { name: string; empty: string }[]>();

function columnsOf(storage: SqlStorage, rule: { name: string }): { name: string; empty: string }[] {
  let columns = allColumns.get(rule);
  if (!columns) {
    columns = storage
      .exec<{ name: string; type: string; required: number; otherwise: string | null }>('SELECT name, type, "notnull" AS required, dflt_value AS otherwise FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid', rule.name)
      .toArray()
      .map(({ name, type, required, otherwise }) => ({
        name,
        empty: otherwise !== null ? `(${otherwise})` : !required ? "NULL" : /INT/i.test(type) ? "0" : /CHAR|CLOB|TEXT/i.test(type) ? "''" : !type || /BLOB/i.test(type) ? "x''" : "0",
      }));
    allColumns.set(rule, columns);
  }
  return columns;
}

/**
 * A table as the caller may see it, for a query that the server answers in a
 * replica's place: a SELECT of their role's rows with every column, a masked
 * one as its expression and one that isn't sent empty. Parts don't narrow
 * it, and `history` rows are in it: what a replica lacks of those is why
 * such a query comes here. No row for a role without an entry, or no role.
 * Null when it is the table as it stands. Throws for a table without a rule.
 */
export function visibleTable<Sql, Db extends AnyDb<Sql>>({ db, sql: storage, rules, build }: SyncSource<Sql, Db>, caller: SyncCaller | null, table: string): Sql | null {
  const { sql, raw, join, and } = build;
  const rule = ruleOf(rules, table);
  const role = caller ? rule.roles.get(caller.role) : undefined;
  const asked = caller && asks(build, rule, caller, db);
  const columns = columnsOf(storage, rule);
  // By name in lower case, as SQLite compares them: the migration may write one otherwise than the schema.
  const sent = new Set(role?.columns.map((column) => column.toLowerCase()));
  const masks = new Map([...(role?.masked ?? [])].map(([column, expression]) => [column.toLowerCase(), expression]));
  const name = quote(rule.name);
  const conditions = !asked || asked.rows === "none" ? [raw("0")] : [asked.scoped, asked.rows].filter((condition): condition is Sql & {} => condition !== null);
  if (!conditions.length && !masks.size && columns.every((column) => sent.has(column.name.toLowerCase()))) return null;
  const list = columns.map((column) => {
    const masked = masks.get(column.name.toLowerCase());
    return sql`${masked === undefined ? raw(sent.has(column.name.toLowerCase()) ? `${name}.${quote(column.name)}` : column.empty) : sql`(${masked})`} AS ${raw(quote(column.name))}`;
  });
  const where = conditions.length ? sql` WHERE ${and(...conditions.map((condition) => sql`(${condition})`))}` : sql``;
  return sql`SELECT ${join(list, raw(", "))} FROM main.${raw(name)} AS ${raw(name)}${where}`;
}
