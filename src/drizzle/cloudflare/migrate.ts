import type { ReplicaMigrations } from "../../core/index.js";
import { tablesIn } from "../index.js";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * What a dropped table can take with it: per table with a foreign key that
 * acts (`ON DELETE CASCADE`, `SET NULL`, `SET DEFAULT`), its rows, and those
 * whose key is set. SQLite deletes a table's rows before it drops it, and a
 * Durable Object can't turn foreign keys off, so drizzle-kit's way of
 * changing a table (copy it, drop it, rename the copy) empties the tables
 * that point at it, without an error.
 */
function rowsAtStake(sql: SqlStorage): Map<string, { table: string; count: number }> {
  const counts = new Map<string, { table: string; count: number }>();
  const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray();
  for (const { name } of tables) {
    const keys = sql.exec<{ from: string; on_delete: string }>(`PRAGMA foreign_key_list(${quoted(name)})`).toArray();
    const acting = keys.filter(({ on_delete }) => /^(cascade|set)/i.test(on_delete));
    if (!acting.length) continue;
    const count = (what: string, where: string) =>
      counts.set(what, { table: name, count: sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${quoted(name)}${where}`).one().n });
    count(`rows of ${name}`, "");
    for (const { from } of acting) count(`values of ${name}.${from}`, ` WHERE ${quoted(from)} IS NOT NULL`);
  }
  return counts;
}

/**
 * Applies the migrations that haven't run, in order, each once, and answers
 * their tags. Run it inside a transaction: when one fails, none has run.
 *
 * One that drops a table and with it rows of another fails, unless it
 * deletes or updates that other table itself.
 */
export function migrate(sql: SqlStorage, { journal, migrations }: ReplicaMigrations): string[] {
  sql.exec("CREATE TABLE IF NOT EXISTS _migrations (tag TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  const done = new Set(
    sql
      .exec<{ tag: string }>("SELECT tag FROM _migrations")
      .toArray()
      .map((row) => row.tag),
  );
  const ran: string[] = [];
  for (const entry of journal.entries) {
    if (done.has(entry.tag)) continue;
    const text = migrations[`m${String(entry.idx).padStart(4, "0")}`];
    if (text === undefined) throw new Error(`Migration ${entry.tag} has no SQL`);
    const statements = text.split("--> statement-breakpoint").filter((statement) => statement.trim());
    const before = /\bdrop\s+table\b/i.test(text) ? rowsAtStake(sql) : null;
    try {
      for (const statement of statements) sql.exec(statement);
    } catch (error) {
      throw new Error(`Migration ${entry.tag} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (before?.size) {
      const after = rowsAtStake(sql);
      const meant = new Set(statements.flatMap((statement) => [...tablesIn(statement).written]));
      for (const [what, { table, count }] of before) {
        const left = after.get(what)?.count;
        if (left === undefined || left >= count || meant.has(table.toLowerCase())) continue;
        throw new Error(
          `Migration ${entry.tag} would lose ${count - left} ${what}: it drops a table that ${table} points at, and the foreign key's ON DELETE runs. ` +
            `Durable Objects can't turn foreign keys off. In the same migration, first rebuild ${table} without that key, and give the key back after the drop.`,
        );
      }
    }
    sql.exec("INSERT INTO _migrations (tag, at) VALUES (?, ?)", entry.tag, Date.now());
    ran.push(entry.tag);
  }
  return ran;
}
