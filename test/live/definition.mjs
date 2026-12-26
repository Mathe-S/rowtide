import { eq } from "drizzle-orm";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, migrations, Refusal, schemaVersionOf, visibility } from "../../src/drizzle/index.ts";

/**
 * What the deployed test Worker holds: one table of made-up rows. A user
 * called `editor…` sees every row, one called `reader…` their own, and
 * anyone else has no role.
 */

export const rows = sqliteTable("rows", {
  id: textColumn("id").primaryKey(),
  owner: textColumn("owner").notNull(),
  body: textColumn("body").notNull(),
});
export const schema = { rows };

export const roleOf = ({ caller }) => /^(editor|reader)/.exec(caller.userId)?.[1] ?? null;

/** A text argument, or a refusal: these definitions take arguments unchecked, as the engine hands them over. */
const text = (args, key, max = 2_000) => {
  const value = typeof args === "object" && args !== null && !Array.isArray(args) ? args[key] : undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Refusal("invalid_args", `${key} must be text`);
  return value;
};
const mutation = (run, instant = false) => ({ type: "mutation", instant, run });
const member = (ctx) => {
  if (!roleOf(ctx)) throw new Refusal("forbidden");
};
const LARGEST = 9_000_000;
const count = (args, key, max) => {
  if (!Number.isInteger(args?.[key]) || args[key] < 0 || args[key] > max) throw new Refusal("invalid_args", `${key} must be 0 to ${max}`);
  return args[key];
};

export const definition = {
  kind: "live",
  schema,
  migrations: migrations([{ tag: "0000_rows", sql: "CREATE TABLE rows (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL)" }]),
  sync: defineSync(schema, {
    roles: ["editor", "reader"],
    roleOf,
    tables: {
      rows: visibility(rows, {
        roles: { editor: { rows: all }, reader: { rows: all, scoped: true } },
        scope: { column: rows.owner, is: "identity" },
      }),
    },
  }),
  methods: {
    /** Adds a mark to a row, which it makes if need be: a write that ran twice, or was lost, can be read off it. */
    "rows.append": mutation((ctx, args) => {
      member(ctx);
      const id = text(args, "id");
      const mark = text(args, "mark");
      if (ctx.onServer && args.refuse === true) throw new Refusal("conflict");
      const row = ctx.db.select({ body: rows.body, owner: rows.owner }).from(rows).where(eq(rows.id, id)).get();
      if (!row) ctx.db.insert(rows).values({ id, owner: ctx.caller.identity, body: mark }).run();
      else if (roleOf(ctx) === "reader" && row.owner !== ctx.caller.identity) throw new Refusal("forbidden");
      else
        ctx.db
          .update(rows)
          .set({ body: `${row.body}+${mark}` })
          .where(eq(rows.id, id))
          .run();
      return null;
    }, true),
    /** `count` rows of `size` characters, their IDs from `from` on. The server makes the text, so it costs no upload. */
    "rows.fill": mutation((ctx, args) => {
      member(ctx);
      const body = "x".repeat(count(args, "size", LARGEST));
      const from = count(args, "from", 10_000_000);
      for (let at = from; at < from + count(args, "count", 1_000); at++) {
        const id = `f${String(at).padStart(8, "0")}`;
        ctx.db.insert(rows).values({ id, owner: ctx.caller.identity, body }).onConflictDoUpdate({ target: rows.id, set: { body } }).run();
      }
      return null;
    }),
    /** How long the text was that arrived. Writes no row. */
    "rows.measure": mutation((ctx, args) => {
      member(ctx);
      return String(args?.body ?? "").length;
    }),
  },
};

export const SCHEMA_VERSION = schemaVersionOf(definition);
