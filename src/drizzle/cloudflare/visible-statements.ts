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
 * table named with its schema (`main.tasks`), and a view or a table that the
 * definition's schema hasn't, such as a full-text index.
 */
export type RewriteStatement = (statement: string, bindings: readonly unknown[]) => { statement: string; bindings: readonly unknown[] };

const dialect = new SQLiteSyncDialect();
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function visibleStatements<S extends Schema>(source: SyncSource<SQL, Db<S>>, tables: readonly string[], caller: SyncCaller | null, method: string): RewriteStatement {
  const names = new Map(tables.map((table) => [table.toLowerCase(), table]));
  const ours = (found: ReadonlySet<string>) => [...found].flatMap((name) => names.get(name) ?? []);
  const others = new Set(source.sql.exec<{ name: string }>("SELECT lower(name) AS name FROM sqlite_master WHERE type IN ('table', 'view')").toArray().flatMap(({ name }) => (names.has(name) ? [] : name)));
  const refuse = (what: string) => new Error(`${method} reads ${what}. If it decides itself what to answer, give it \`server: true\``);
  /** By table, its `WITH` and the bindings of that; null for one the caller sees all of. */
  const known = new Map<string, { text: string; bindings: unknown[] } | null>();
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
        part = { text: `${quote(table)} AS NOT MATERIALIZED (WITH ${whole.join(", ")} ${sql})`, bindings: params };
      }
    } finally {
      building = false;
    }
    known.set(table, part);
    return part;
  };
  return (statement, bindings) => {
    if (building) return { statement, bindings };
    const { read, written, qualified } = tablesIn(statement);
    // A query that writes is undone and reported, whatever it read.
    if (written.size) return { statement, bindings };
    if (qualified) throw refuse("a table named with its schema, where `visibility` can't be applied");
    for (const name of read) if (others.has(name)) throw refuse(`${name}, which isn't in the definition's schema and has no rule`);
    const parts = ours(read).flatMap((table) => visible(table) ?? []);
    if (!parts.length) return { statement, bindings };
    const [head = "", recursive = ""] = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*with\s+(recursive\s+)?/i.exec(statement) ?? [];
    const rest = head ? `, ${statement.slice(head.length)}` : ` ${statement}`;
    return { statement: `WITH ${recursive}${parts.map(({ text }) => text).join(", ")}${rest}`, bindings: [...parts.flatMap((part) => part.bindings), ...bindings] };
  };
}
