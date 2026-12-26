import { all, defineObject, Refusal, text } from "@rowtide/sync/drizzle";
import { and, asc, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

const table = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  author: textColumn("author").notNull(),
  body: textColumn("body").notNull(),
  createdAt: integer("created_at").notNull(),
});
const id = text(36, /^[a-z0-9-]{8,36}$/);
const body = text(500);

/** A board of notes. The Durable Object and the browser both load this file: a write runs the same method in each. */
export const notes = defineObject({
  kind: "notes",
  schema: { notes: table },
  migrations: [{ tag: "0000_notes", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL)" }],
  roles: ["writer"],
  roleOf: () => "writer", // Anyone signed in.
  visibility: { notes: { writer: all } },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(table).orderBy(asc(table.createdAt), asc(table.id)).all()),
    add: mutation({
      instant: true,
      args: { id, body },
      run: ({ db, caller, now }, note) => void db.insert(table).values({ ...note, author: caller.userId, createdAt: now }).run(),
    }),
    edit: mutation({
      instant: true,
      args: { id, body },
      run({ db }, note) {
        if (!db.update(table).set({ body: note.body }).where(eq(table.id, note.id)).returning().get()) throw new Refusal("not_found", "That note is gone.");
      },
    }),
    remove: mutation({
      instant: true,
      args: { id },
      run({ db, caller }, note) {
        const mine = and(eq(table.id, note.id), eq(table.author, caller.userId));
        if (!db.delete(table).where(mine).returning().get()) throw new Refusal("forbidden", "Only its author removes a note.");
      },
    }),
  }),
});
