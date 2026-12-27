import { all, defineObject, flag, integer as whole, text } from "@rowtide/sync/drizzle";
import { asc, eq } from "drizzle-orm";
import { index, integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

/** What `pnpm bench:browser` measures: a list of items whose first 50 are on the page. */

const items = sqliteTable(
  "items",
  { id: textColumn("id").primaryKey(), title: textColumn("title").notNull(), done: integer("done", { mode: "boolean" }).notNull(), rank: integer("rank").notNull() },
  (table) => [index("items_by_rank").on(table.rank)],
);
const WORDS = "amber birch cedar delta ember fjord grain harbor island jetty kelp lagoon meadow north ocean pebble quay reef shore tide".split(" ");
const titleOf = (n: number) => [3, 7, 11, 13, 17].map((step) => WORDS[(n * step + (n >> 4)) % WORDS.length]).join(" ");

export const bench = defineObject({
  kind: "bench",
  schema: { items },
  migrations: [
    {
      tag: "0000_items",
      sql: `CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL, rank INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX items_by_rank ON items (rank)`,
    },
  ],
  roles: ["person"],
  roleOf: () => "person",
  visibility: { items: { person: all } },
  methods: ({ query, mutation }) => ({
    first: query(({ db }) => db.select().from(items).orderBy(asc(items.rank)).limit(50).all()),
    one: query({ args: { id: text(40) }, run: ({ db }, { id }) => db.select().from(items).where(eq(items.id, id)).get() ?? null }),
    fill: mutation({
      args: { from: whole(0, 1_000_000), count: whole(1, 1_000) },
      run({ db }, { from, count }) {
        for (let n = from; n < from + count; n++) db.insert(items).values({ id: `item-${n}`, title: titleOf(n), done: false, rank: n * 10 }).run();
      },
    }),
    tick: mutation({ instant: true, args: { id: text(40), done: flag }, run: ({ db }, { id, done }) => void db.update(items).set({ done }).where(eq(items.id, id)).run() }),
    rename: mutation({ instant: true, args: { id: text(40), title: text(200) }, run: ({ db }, { id, title }) => void db.update(items).set({ title }).where(eq(items.id, id)).run() }),
  }),
});
