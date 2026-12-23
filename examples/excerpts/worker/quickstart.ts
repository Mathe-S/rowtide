import { all, defineObject, flag, text } from "@rowtide/sync/drizzle";
import { asc, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

/** Compiled for docs/quickstart.md: the notes with one more column. */

const table = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  // #region column
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  // #endregion column
});
const id = text(36);

export const notes = defineObject({
  kind: "notes",
  schema: { notes: table },
  migrations: [
    { tag: "0000_notes", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL)" },
    // #region migration
    { tag: "0001_pinned", sql: "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0" },
    // #endregion migration
  ],
  roles: ["writer"],
  roleOf: () => "writer",
  visibility: { notes: { writer: all } },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(table).orderBy(asc(table.id)).all()),
    // #region method
    pin: mutation({
      instant: true,
      args: { id, pinned: flag },
      run: ({ db }, note) => void db.update(table).set({ pinned: note.pinned }).where(eq(table.id, note.id)).run(),
    }),
    // #endregion method
  }),
});
