import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineObject, notSent, text, visibility } from "../../src/drizzle/index.ts";

/**
 * An object whose roles see different rows of it, for what a query answers
 * (visible-queries.workers.mjs). No `dependsOn` is written, and a rule reads
 * tables of which its role is sent nothing. The migration writes one column
 * in another case than the schema, which is the same to SQLite.
 *
 * | Table   | lead      | member                          | guest                |
 * |---------|-----------|---------------------------------|----------------------|
 * | folders | every row | open ones                       | nothing              |
 * | pages   | every row | in open folders; not `secret`…  | those granted them   |
 * | grants  | every row | nothing                         | their own            |
 * | log     | never sent                                                       |
 */
const folders = sqliteTable("folders", { id: textColumn("id").primaryKey(), open: integer("open", { mode: "boolean" }).notNull() });
const pages = sqliteTable("pages", {
  id: textColumn("id").primaryKey(),
  folderId: textColumn("folder_id").notNull(),
  title: textColumn("title").notNull(),
  secret: textColumn("secret"),
  rank: integer("rank").notNull(),
  kind: textColumn("kind").notNull().default("plain"),
});
const grants = sqliteTable("grants", { pageId: textColumn("page_id").notNull(), userId: textColumn("user_id").notNull() }, (table) => [primaryKey({ columns: [table.pageId, table.userId] })]);
const log = sqliteTable("log", { id: textColumn("id").primaryKey() });

export const seen = defineObject({
  kind: "seen",
  schema: { folders, pages, grants, log },
  migrations: [
    {
      tag: "0000_seen",
      sql: `CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, open INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE pages (id TEXT PRIMARY KEY NOT NULL, folder_id TEXT NOT NULL, title TEXT NOT NULL, secret TEXT, rank INTEGER NOT NULL, Kind TEXT NOT NULL DEFAULT 'plain');
--> statement-breakpoint
CREATE INDEX pages_by_folder ON pages (folder_id);
--> statement-breakpoint
CREATE TABLE grants (page_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (page_id, user_id));
--> statement-breakpoint
CREATE TABLE log (id TEXT PRIMARY KEY NOT NULL)`,
    },
  ],
  roles: ["lead", "member", "guest"],
  roleOf: ({ caller }) => /^(lead|member|guest)/.exec(caller.userId)?.[1] ?? null,
  visibility: {
    folders: { lead: all, member: () => eq(folders.open, true) },
    pages: {
      lead: all,
      member: {
        rows: (_caller, db) => inArray(pages.folderId, db.select({ id: folders.id }).from(folders).where(eq(folders.open, true))),
        columns: ["id", "folderId", "title"],
        masked: { title: sql`upper(${pages.title})` },
      },
      guest: (caller, db) => inArray(pages.id, db.select({ id: grants.pageId }).from(grants).where(eq(grants.userId, caller.userId))),
    },
    grants: visibility(grants, { roles: { lead: { rows: all }, guest: { rows: all, scoped: true } }, scope: { column: grants.userId, is: "userId" } }),
    log: notSent("the server's own"),
  },
  methods: ({ query, mutation }) => ({
    pages: query(({ db }) => db.select().from(pages).orderBy(asc(pages.id)).all()),
    page: query({ args: { id: text(10) }, run: ({ db }, { id }) => db.select().from(pages).where(eq(pages.id, id)).get() ?? null }),
    joined: query(({ db }) => db.select({ page: pages.id, folder: folders.id, granted: grants.userId }).from(pages).leftJoin(folders, eq(folders.id, pages.folderId)).leftJoin(grants, eq(grants.pageId, pages.id)).orderBy(asc(pages.id), asc(grants.userId)).all()),
    counted: query(({ db }) => {
      const some = db.$with("some").as(db.select({ id: pages.id }).from(pages).where(and(eq(pages.kind, "plain"), sql`${pages.title} <> ${"no page"}`)));
      return db.with(some).select({ n: count() }).from(some).get();
    }),
    ladder: query(({ db }) => db.all(sql`WITH RECURSIVE step(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM step WHERE n < 3) SELECT n, (SELECT count(*) FROM pages) AS seen, (SELECT count(*) FROM Grants) AS granted FROM step`)),
    related: query(({ db }) => db.query.pages.findMany({ columns: { id: true, title: true }, where: eq(pages.kind, "plain"), orderBy: asc(pages.id) }).sync()),
    // Any statement, as a method may write it by hand.
    kinds: query(({ db }) => db.selectDistinct({ one: sql`1` }).from(grants).all()),
    raw: query({ args: { text: text(20_000) }, run: ({ db }, given) => db.all(sql.raw(given.text)) }),
    // Only the server answers these.
    everyPage: query({ server: true, only: ["lead", "member"], run: ({ db }) => db.select({ n: count() }).from(pages).get().n }),
    logged: query({ server: true, only: "lead", run: ({ db }) => db.select().from(log).all() }),
    forgotten: query(({ db }) => db.select().from(log).all()),
    lobby: query({ anyone: true, run: ({ db }) => db.select().from(folders).all() }),
    open: mutation({ instant: true, only: "lead", args: { id: text(10) }, run: ({ db }, { id }) => void db.update(folders).set({ open: true }).where(eq(folders.id, id)).run() }),
    // A mutation reads every row, whoever calls it.
    countForAll: mutation(({ db }) => db.select({ n: count() }).from(pages).get().n),
  }),
});
