import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

/** A table by its SQL name, with what makes a row of its columns. */
export type RowsOf<Row> = { name: string; row(columns: { [column: string]: unknown }): Row };

/**
 * A Drizzle table for a collection of `@rowtide/sync/tanstack-db`: its rows
 * are those a `select()` gives, with their keys and their values' types
 * (`mode: "boolean"`, `"timestamp"`, `"json"`). A column that a role isn't
 * sent is left out of them.
 */
export function rowsOf<T extends SQLiteTable>(table: T): RowsOf<T["$inferSelect"]> {
  const columns = Object.entries(getTableColumns(table));
  return {
    name: getTableName(table),
    row: (held) =>
      Object.fromEntries(
        columns.flatMap(([key, column]) => {
          const value = held[column.name];
          return value === undefined ? [] : [[key, value === null ? null : column.mapFromDriverValue(value)]];
        }),
      ) as T["$inferSelect"],
  };
}
