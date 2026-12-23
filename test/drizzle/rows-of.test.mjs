import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { expect, it } from "vitest";
import { rowsOf } from "../../src/drizzle/index.ts";

const things = sqliteTable("all_things", {
  id: text("id").primaryKey(),
  isDone: integer("is_done", { mode: "boolean" }).notNull(),
  madeAt: integer("made_at", { mode: "timestamp_ms" }),
  tags: text("tags", { mode: "json" }),
});

it("reads a row as a select gives it: its keys, its types, and null as null", () => {
  const { name, row } = rowsOf(things);
  expect(name).toBe("all_things");
  expect(row({ id: "a", is_done: 1, made_at: 5, tags: '["x"]' })).toEqual({ id: "a", isDone: true, madeAt: new Date(5), tags: ["x"] });
  expect(row({ id: "a", is_done: 0, made_at: null, tags: null })).toEqual({ id: "a", isDone: false, madeAt: null, tags: null });
});

it("leaves out a column that the role isn't sent", () => {
  expect(Object.keys(rowsOf(things).row({ id: "a", is_done: 1 }))).toEqual(["id", "isDone"]);
});
