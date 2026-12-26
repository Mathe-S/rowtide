import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Schema } from "../index.js";

/**
 * Notices a column that the Drizzle schema has and no migration made: every
 * query of its table would fail, here and in the replicas. Answers what to
 * tell the developer, or null. Call it after `migrate`.
 */
export function schemaProblem(sql: SqlStorage, schema: Schema): string | null {
  const missing: string[] = [];
  for (const table of Object.values(schema)) {
    if (!is(table, SQLiteTable)) continue; // A schema may hold relations too.
    const { name, columns } = getTableConfig(table);
    // `table_xinfo` lists generated columns too.
    const there = new Set(
      sql
        .exec<{ name: string }>(`PRAGMA table_xinfo("${name.replaceAll('"', '""')}")`)
        .toArray()
        .map((column) => column.name.toLowerCase()),
    );
    if (!there.size) missing.push(`the table ${name}`);
    else missing.push(...columns.filter((column) => !there.has(column.name.toLowerCase())).map((column) => `${name}.${column.name}`));
  }
  if (!missing.length) return null;
  return `The schema has ${missing.join(", ")}, and no migration makes it. Add one at the end of \`migrations\`, and leave those that ran as they are.`;
}
