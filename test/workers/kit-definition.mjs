import { asc, eq } from "drizzle-orm";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineObject, notSent, Refusal, text } from "../../src/drizzle/index.ts";

/** An object made with `defineObject`, for the kit's own tests: two roles, a private column, and methods that check their arguments. */

const items = sqliteTable("items", { id: textColumn("id").primaryKey(), title: textColumn("title").notNull(), secret: textColumn("secret") });
const audit = sqliteTable("audit", { id: textColumn("id").primaryKey() });

/** `visible`: which titles a guest sees, for a rule that changes. `rule`: another rule for the items, made of the tables. */
export const kitObject = ({ visible = "public", rulesRevision, columns = ["id", "title"], rule } = {}) =>
  defineObject({
    kind: "kit",
    schema: { items, audit },
    migrations: [
      { tag: "0000_items", sql: "CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, secret TEXT)" },
      { tag: "0001_audit", sql: "CREATE TABLE audit (id TEXT PRIMARY KEY NOT NULL)" },
    ],
    roles: ["owner", "guest"],
    roleOf: ({ caller }) => /^(owner|guest)/.exec(caller.userId)?.[1] ?? null,
    visibility: {
      items: rule?.({ items, audit }) ?? { owner: all, guest: { rows: () => eq(items.title, visible), columns } },
      audit: notSent("only the server reads it"),
    },
    rulesRevision,
    methods: ({ query, mutation }) => ({
      list: query(({ db }) => db.select({ id: items.id, title: items.title }).from(items).orderBy(asc(items.id)).all()),
      whoami: query({ anyone: true, run: ({ role, caller }) => ({ role, user: caller.userId }) }),
      sneaky: query(({ db }) => (db.insert(audit).values({ id: "x" }).run(), null)),
      audited: query({ server: true, run: ({ db }) => db.select().from(audit).all() }),
      add: mutation({
        instant: true,
        args: { id: text(10), title: text(20) },
        run({ db }, item) {
          db.insert(items).values(item).run();
        },
      }),
      clear: mutation({
        run({ db, role }) {
          if (role !== "owner") throw new Refusal("forbidden", "Only the owner clears it.");
          return db.delete(items).returning().all().length;
        },
      }),
      broken: mutation(({ db }) => {
        db.insert(items).values({ id: "half", title: "written" }).run();
        throw new Error("a detail no caller may read");
      }),
    }),
  });

export const kitDefinition = kitObject();

export function kitGuard({ role, db }, { method, args }) {
  if (method !== "add" || args.title !== "banned") return;
  // What a guard writes goes with the refused write.
  db.insert(items).values({ id: "guard", title: "public" }).run();
  throw new Refusal("invalid_args", `Not for ${role}.`);
}
