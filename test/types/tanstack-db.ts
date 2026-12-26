import { rowsOf } from "@rowtide/sync/drizzle";
import { replicaTables } from "@rowtide/sync/tanstack-db";
import { createCollection } from "@tanstack/db";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** A collection's rows have the table's types, also where everything is written in one call. Compiled by `pnpm check`, never run. */

const items = sqliteTable("items", { id: text("id").primaryKey(), isDone: integer("is_done", { mode: "boolean" }).notNull() });
declare const tables: ReturnType<typeof replicaTables>;

const described = createCollection(tables.collection({ table: rowsOf(items), getKey: (item) => item.id }));
export const isDone: boolean | undefined = described.get("a")?.isDone;
// @ts-expect-error a key is of the type that getKey gives
described.get(1);
// @ts-expect-error there is no such column
described.get("a")?.nothing;

const named = createCollection(tables.collection({ table: "items", getKey: (item: { id: string; is_done: 0 | 1 }) => item.id }));
export const held: 0 | 1 | undefined = named.get("a")?.is_done;
