import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { visibleTable, type SyncSource } from "../../cloudflare/index.js";
import type { SyncCaller } from "../../core/index.js";
import { tablesIn, type Db, type Schema } from "../index.js";

/**
 * Makes a query that the server answers read what the caller's replica would
 * hold. Each statement gets a `WITH` in front, which gives a table's name to
 * a SELECT of the rows and columns the caller's role may see (`visibleTable`):
 *
 * ```sql
 * WITH "tasks" AS NOT MATERIALIZED (
 *   WITH "tasks" AS NOT MATERIALIZED (SELECT * FROM main."tasks"), "assignments" AS NOT MATERIALIZED (SELECT * FROM main."assignments")
 *   SELECT … FROM main."tasks" AS "tasks" WHERE "tasks"."id" IN (SELECT "task_id" FROM "assignments" …)
 * ) select "id" from "tasks"
 * ```
 *
 * A rule is asked of the object's own rows, not of what the caller sees of
 * them: so inside, the names are the tables' again. `NOT MATERIALIZED` lets
 * SQLite look rows up by an index as without it.
 *
 * What this can't narrow, it refuses, so that nobody is answered too much: a
 * table named with its schema (`main.tasks`), a view or a table that the
 * definition's schema hasn't, such as a full-text index, several statements
 * in one text, and one that writes.
 *
 * The tables are found in the statement's text, which SQLite may read
 * otherwise. So SQLite is asked too, the first time a text comes: with a
 * stand-in without rows for each narrowed table, the statement may open no
 * table but those the caller sees all of. A virtual table is known by its
 * name alone.
 */
export type RewriteStatement = (statement: string, bindings: readonly unknown[]) => { statement: string; bindings: readonly unknown[] };

/** An object's statements that SQLite was asked about, by the tables narrowed in them. */
export type AskedStatements = Map<string, Set<string>>;

const dialect = new SQLiteSyncDialect();
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** A statement's own `WITH`: spaces and comments may stand before and after each word. */
const WITH = /^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*with(?![\w$\u{80}-\u{10FFFF}])(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(recursive(?![\w$\u{80}-\u{10FFFF}]))?/iu;

/** The statement with these in front of its own `WITH`, if it has one. */
function fronted(statement: string, parts: readonly string[]): string {
  if (!parts.length) return statement;
  const [head = "", recursive] = WITH.exec(statement) ?? [];
  return `WITH ${recursive ? "RECURSIVE " : ""}${parts.join(", ")}${head ? "," : ""} ${statement.slice(head.length)}`;
}

export function visibleStatements<S extends Schema>(source: SyncSource<SQL, Db<S>>, tables: readonly string[], caller: SyncCaller | null, method: string, asked: AskedStatements): RewriteStatement {
  const names = new Map(tables.map((table) => [table.toLowerCase(), table]));
  const ours = (found: ReadonlySet<string>) => [...found].flatMap((name) => names.get(name) ?? []);
  const refuse = (what: string) => new Error(`${method} reads ${what}. If it decides itself what to answer, give it \`server: true\``);
  /** By table, its `WITH` and the bindings of that; null for one the caller sees all of. */
  const known = new Map<string, { table: string; text: string; bindings: unknown[] } | null>();
  /** While a rule builds its condition: nothing it reads for that is narrowed. */
  let building = false;
  const visible = (table: string) => {
    let part = known.get(table);
    if (part !== undefined) return part;
    if (!source.rules.tables.has(table)) throw refuse(`${table}, which no one is sent`);
    building = true;
    try {
      const select = visibleTable(source, caller, table);
      if (!select) part = null;
      else {
        const { sql, params } = dialect.sqlToQuery(select);
        const whole = ours(tablesIn(sql).read).map((name) => `${quote(name)} AS NOT MATERIALIZED (SELECT * FROM main.${quote(name)})`);
        part = { table, text: `${quote(table)} AS NOT MATERIALIZED (WITH ${whole.join(", ")} ${sql})`, bindings: params };
      }
    } finally {
      building = false;
    }
    known.set(table, part);
    return part;
  };
  const askSqlite = (statement: string, bindings: readonly unknown[], read: ReadonlySet<string>, narrowed: readonly string[]) => {
    const { sql } = source;
    const roots = new Map([[1, "sqlite_master"]]);
    for (const { type, name, table, root } of sql.exec<{ type: string; name: string; table: string; root: number }>("SELECT type, name, tbl_name AS \"table\", rootpage AS root FROM sqlite_master")) {
      if (root) roots.set(root, table.toLowerCase());
      if ((type === "table" || type === "view") && read.has(name.toLowerCase()) && !names.has(name.toLowerCase()))
        throw refuse(`${name}, which isn't in the definition's schema and has no rule`);
    }
    const whole = new Set([...read].filter((name) => names.has(name) && !narrowed.includes(names.get(name)!)));
    const empty = narrowed.map((table) => {
      const columns = sql.exec<{ name: string; type: string }>("SELECT name, type FROM pragma_table_xinfo(?) WHERE hidden <> 1", table).toArray();
      // Of the same types, as SQLite may plan a comparison by them.
      return `${quote(table)} AS (SELECT ${columns.map(({ name, type }) => `${type ? `CAST(value AS ${quote(type)})` : "value"} AS ${quote(name)}`).join(", ")} FROM json_each('[]'))`;
    });
    for (const { opcode, p2, p3 } of sql.exec<{ opcode: string; p2: number; p3: number }>(`EXPLAIN ${fronted(statement, empty)}`, ...bindings)) {
      if (!/^(?:OpenRead|OpenWrite|ReopenIdx)$/.test(opcode)) continue;
      // `p2` is where the table or its index begins, `p3` the database: 0 is `main`.
      const table = p3 === 0 ? roots.get(p2) : undefined;
      if (table === undefined || !whole.has(table)) throw refuse(`${names.get(table ?? "") ?? table ?? "a table"} in a way that \`visibility\` can't be applied to`);
    }
  };
  return (statement, bindings) => {
    if (building) return { statement, bindings };
    const { read, written, qualified, several } = tablesIn(statement);
    if (written.size) throw new Error(`${method} is a query, but it writes ${[...written].map((name) => names.get(name) ?? name).join(", ")}: make it a mutation`);
    if (several) throw refuse("with several statements in one text, where `visibility` can't be applied");
    if (qualified) throw refuse("a table named with its schema, where `visibility` can't be applied");
    const parts = ours(read).flatMap((table) => visible(table) ?? []);
    const narrowed = parts.map(({ table }) => table);
    const texts = asked.get(narrowed.join()) ?? new Set();
    if (!texts.has(statement)) {
      askSqlite(statement, bindings, read, narrowed);
      if (texts.size < 1_000) asked.set(narrowed.join(), texts.add(statement));
    }
    return { statement: fronted(statement, parts.map(({ text }) => text)), bindings: [...parts.flatMap((part) => part.bindings), ...bindings] };
  };
}
