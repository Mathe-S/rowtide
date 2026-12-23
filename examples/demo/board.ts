import { all, defineObject, integer as whole, notSent, oneOf, optional, Refusal, text, type Db } from "@rowtide/sync/drizzle";
import { asc, count, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { between, COLUMNS, MAX_CARDS, MAX_TITLE, PRIORITIES, type Column } from "./parts";

/** The demo's project board: cards in three columns, for anyone with the board's link. */

export const cards = sqliteTable("cards", {
  id: textColumn("id").primaryKey(),
  title: textColumn("title").notNull(),
  column: textColumn("column", { enum: COLUMNS }).notNull(),
  author: textColumn("author").notNull(),
  createdAt: integer("created_at").notNull(),
  priority: integer("priority").notNull().default(0),
  /** Where it stands in its column (`between`). */
  place: textColumn("place").notNull().default(""),
});
/** How many writes the board has had, for the server's limit (worker.ts). */
export const usage = sqliteTable("usage", { id: integer("id").primaryKey(), writes: integer("writes").notNull() });

const schema = { cards, usage };
const id = text(36, /^[a-z0-9-]{8,36}$/);
const title = text(MAX_TITLE);
const column = oneOf(...COLUMNS);
/** The card it goes before, or the end of the column. */
const before = text(36, /^(end|[a-z0-9-]{8,36})$/);
const priority = whole(0, PRIORITIES.length - 1);

/**
 * The place in a column before another card, or at its end. A page says
 * "before this card" and not a place it worked out: the write runs again on
 * the server and after others' changes, and then finds the place there.
 */
function placeIn(db: Db<typeof schema>, column: Column, before: string | undefined, moving: string): string {
  const others = db
    .select({ id: cards.id, place: cards.place })
    .from(cards)
    .where(eq(cards.column, column))
    .orderBy(asc(cards.place), asc(cards.id))
    .all()
    .filter((card) => card.id !== moving);
  const found = others.findIndex((card) => card.id === before);
  const at = found === -1 ? others.length : found;
  return between(others[at - 1]?.place ?? "", others[at]?.place ?? null);
}

export const board = defineObject({
  kind: "board",
  schema,
  migrations: [
    {
      tag: "0000_board",
      sql: `CREATE TABLE cards (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, "column" TEXT NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE usage (id INTEGER PRIMARY KEY NOT NULL, writes INTEGER NOT NULL)`,
    },
    {
      tag: "0001_place_and_priority",
      sql: `ALTER TABLE cards ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE cards ADD COLUMN place TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE cards SET place = (
  SELECT char(98 + count(*) / 24) || char(98 + count(*) % 24) FROM cards AS earlier
  WHERE (earlier.created_at, earlier.id) < (cards.created_at, cards.id)
)`,
    },
  ],
  roles: ["member"],
  // Whoever has the link. The Worker lets no one reach a board it didn't make.
  roleOf: () => "member",
  visibility: { cards: { member: all }, usage: notSent("the server's own count") },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(cards).orderBy(asc(cards.place), asc(cards.id)).all()),
    add: mutation({
      instant: true,
      args: { id, title, column, priority: optional(priority), before: optional(before) },
      run({ db, caller, now }, { before, priority = 0, ...card }) {
        if (db.select({ held: count() }).from(cards).get()!.held >= MAX_CARDS) throw new Refusal("conflict", `A board holds ${MAX_CARDS} cards. Remove one first.`);
        db.insert(cards)
          .values({ ...card, priority, place: placeIn(db, card.column, before, card.id), author: caller.userId, createdAt: now })
          .run();
      },
    }),
    /** Changes what it is given. A card with a new column goes to its end, or before the card that is named. */
    change: mutation({
      instant: true,
      args: { id, title: optional(title), priority: optional(priority), column: optional(column), before: optional(before) },
      run({ db }, { id, before, ...changed }) {
        const card = db.select().from(cards).where(eq(cards.id, id)).get();
        if (!card) throw new Refusal("not_found", "Someone removed that card.");
        const to = changed.column ?? card.column;
        const moves = before !== undefined || to !== card.column;
        const values = moves ? { ...changed, place: placeIn(db, to, before, id) } : changed;
        if (Object.keys(values).length) db.update(cards).set(values).where(eq(cards.id, id)).run();
      },
    }),
    remove: mutation({ instant: true, args: { id }, run: ({ db }, { id }) => void db.delete(cards).where(eq(cards.id, id)).run() }),
  }),
});
