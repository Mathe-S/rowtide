import { all, defineObject, notSent, oneOf, Refusal, text } from "@rowtide/sync/drizzle";
import { asc, count, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

/** The demo's project board: cards in three columns, for anyone with the board's link. */

export const COLUMNS = ["todo", "doing", "done"] as const;
export const MAX_CARDS = 40;
export const MAX_TITLE = 60;

export const cards = sqliteTable("cards", {
  id: textColumn("id").primaryKey(),
  title: textColumn("title").notNull(),
  column: textColumn("column", { enum: COLUMNS }).notNull(),
  author: textColumn("author").notNull(),
  createdAt: integer("created_at").notNull(),
});
/** How many writes the board has had, for the server's limit (worker.ts). */
export const usage = sqliteTable("usage", { id: integer("id").primaryKey(), writes: integer("writes").notNull() });

const id = text(36, /^[a-z0-9-]{8,36}$/);
const title = text(MAX_TITLE);
const column = oneOf(...COLUMNS);

export const board = defineObject({
  kind: "board",
  schema: { cards, usage },
  migrations: [
    {
      tag: "0000_board",
      sql: `CREATE TABLE cards (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, "column" TEXT NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE usage (id INTEGER PRIMARY KEY NOT NULL, writes INTEGER NOT NULL)`,
    },
  ],
  roles: ["member"],
  // Whoever has the link. The Worker lets no one reach a board it didn't make.
  roleOf: () => "member",
  visibility: { cards: { member: all }, usage: notSent("the server's own count") },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(cards).orderBy(asc(cards.createdAt), asc(cards.id)).all()),
    add: mutation({
      instant: true,
      args: { id, title, column },
      run({ db, caller, now }, card) {
        if (db.select({ held: count() }).from(cards).get()!.held >= MAX_CARDS) throw new Refusal("conflict", `A board holds ${MAX_CARDS} cards. Remove one first.`);
        db.insert(cards).values({ ...card, author: caller.userId, createdAt: now }).run();
      },
    }),
    change: mutation({
      instant: true,
      args: { id, title, column },
      run({ db }, { id, title, column }) {
        if (!db.update(cards).set({ title, column }).where(eq(cards.id, id)).returning().get()) throw new Refusal("not_found", "Someone removed that card.");
      },
    }),
    remove: mutation({ instant: true, args: { id }, run: ({ db }, { id }) => void db.delete(cards).where(eq(cards.id, id)).run() }),
  }),
});
