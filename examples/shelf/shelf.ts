import { all, defineObject, integer, Refusal, text } from "@rowtide/sync/drizzle";
import { asc, eq } from "drizzle-orm";
import { integer as integerColumn, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

export const places = sqliteTable("places", { id: textColumn("id").primaryKey(), name: textColumn("name").notNull() });
export const items = sqliteTable("items", {
  id: textColumn("id").primaryKey(),
  placeId: textColumn("place_id").notNull(),
  name: textColumn("name").notNull(),
  amount: integerColumn("amount").notNull(),
});
const id = text(36, /^[a-z0-9-]{8,36}$/);

/** What is where: things, and the places that hold them. The page reads it with TanStack DB (replica.ts), so its only query is one for a page without a replica. */
export const shelf = defineObject({
  kind: "shelf",
  schema: { places, items },
  migrations: [
    {
      tag: "0000_shelf",
      sql: `CREATE TABLE places (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, place_id TEXT NOT NULL, name TEXT NOT NULL, amount INTEGER NOT NULL);`,
    },
  ],
  roles: ["keeper"],
  roleOf: () => "keeper", // Anyone signed in.
  visibility: { places: { keeper: all }, items: { keeper: all } },
  methods: ({ query, mutation }) => ({
    places: query(({ db }) => db.select().from(places).orderBy(asc(places.name)).all()),
    addPlace: mutation({ instant: true, args: { id, name: text(60) }, run: ({ db }, place) => void db.insert(places).values(place).run() }),
    addItem: mutation({
      instant: true,
      args: { id, placeId: id, name: text(60) },
      run({ db }, item) {
        if (!db.select().from(places).where(eq(places.id, item.placeId)).get()) throw new Refusal("not_found", "That place is gone.");
        db.insert(items).values({ ...item, amount: 1 }).run();
      },
    }),
    /** One more or one fewer, and not "now 5": run again over someone else's change, both count. */
    addAmount: mutation({
      instant: true,
      args: { id, by: integer(-1, 1) },
      run({ db }, { id, by }) {
        const item = db.select().from(items).where(eq(items.id, id)).get();
        if (!item) throw new Refusal("not_found", "That thing is gone.");
        if (item.amount + by < 0) throw new Refusal("invalid_args", "There are none left.");
        db.update(items).set({ amount: item.amount + by }).where(eq(items.id, id)).run();
      },
    }),
    /** With everything in it: one transaction over two tables, which the page shows as one change. */
    removePlace: mutation({
      instant: true,
      args: { id },
      run({ db }, { id }) {
        db.delete(items).where(eq(items.placeId, id)).run();
        db.delete(places).where(eq(places.id, id)).run();
      },
    }),
  }),
});
