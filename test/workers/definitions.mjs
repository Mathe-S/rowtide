import { eq, inArray } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, migrations, notSent, Refusal, visibility } from "../../src/drizzle/index.ts";

/**
 * Test-only object definitions, built with the kit's parts
 * (src/drizzle/object.ts) and run by the kit's object
 * (src/drizzle/cloudflare/sync-object.ts). They cover what the examples' tables
 * don't: a text key whose rule leaves history out, a composite key whose
 * parent cascades, an integer key whose parent sets it to null, a column
 * one role isn't sent, a rule that reads another table, and a table with
 * no rule that decides roles.
 *
 * | Table         | editor     | reader                                        |
 * |---------------|------------|-----------------------------------------------|
 * | members       | not sent   | not sent (decides each caller's role)         |
 * | notes         | not sent   | not sent                                      |
 * | cards         | every row  | their own (scoped by owner), without `hint`   |
 * | card_tags     | every row  | the tags of their own cards                   |
 * | card_comments | every row  | nothing                                       |
 *
 * Archived cards are history for both roles.
 */

/** The one caller who sets roles. Test-only: a real object derives this from its own rows. */
export const ADMIN = "admin";

export const members = sqliteTable("members", {
  identity: textColumn("identity").primaryKey(),
  role: textColumn("role", { enum: ["editor", "reader"] }).notNull(),
});

export const notes = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  body: textColumn("body").notNull(),
  author: textColumn("author").notNull(),
});

export const cards = sqliteTable("cards", {
  id: textColumn("id").primaryKey(),
  owner: textColumn("owner").notNull(),
  body: textColumn("body").notNull(),
  /** For editors only. */
  hint: textColumn("hint"),
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
});

export const cardTags = sqliteTable(
  "card_tags",
  {
    cardId: textColumn("card_id")
      .notNull()
      .references(() => cards.id, { onDelete: "cascade", onUpdate: "cascade" }),
    tag: textColumn("tag").notNull(),
  },
  (table) => [primaryKey({ columns: [table.cardId, table.tag] })],
);

export const cardComments = sqliteTable("card_comments", {
  id: integer("id").primaryKey(),
  cardId: textColumn("card_id").references(() => cards.id, { onDelete: "set null" }),
  body: textColumn("body").notNull(),
});

export const cardsSchema = { members, notes, cards, cardTags, cardComments };

export const cardsMigrations = migrations([
  {
    tag: "0000_cards",
    sql: `CREATE TABLE members (identity TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE cards (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL, hint TEXT, archived INTEGER DEFAULT 0 NOT NULL);
--> statement-breakpoint
CREATE TABLE card_tags (
  card_id TEXT NOT NULL REFERENCES cards(id) ON UPDATE CASCADE ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (card_id, tag)
);
--> statement-breakpoint
CREATE TABLE card_comments (id INTEGER PRIMARY KEY, card_id TEXT REFERENCES cards(id) ON DELETE SET NULL, body TEXT NOT NULL)`,
  },
]);

/** The caller's role, from `members`. */
export const roleOf = ({ db, caller }) => db.select({ role: members.role }).from(members).where(eq(members.identity, caller.identity)).get()?.role ?? null;

export const cardsSync = defineSync(cardsSchema, {
  roles: ["editor", "reader"],
  roleOf,
  tables: {
    members: notSent("roles come from it; tests write it"),
    notes: notSent("written by mutations that touch no ruled table"),
    cards: visibility(cards, {
      roles: {
        editor: { rows: all },
        // Scoped: a reader holds their own cards, and hears only of their own cards leaving.
        reader: { rows: all, scoped: true, columns: ["id", "owner", "body", "archived"] },
      },
      scope: { column: cards.owner, is: "identity" },
      history: () => eq(cards.archived, true),
    }),
    cardTags: visibility(cardTags, {
      roles: {
        editor: { rows: all },
        // A condition without a scope: reconciled by visible IDs.
        reader: { rows: (caller, db) => inArray(cardTags.cardId, db.select({ id: cards.id }).from(cards).where(eq(cards.owner, caller.identity))) },
      },
      dependsOn: [cards],
    }),
    cardComments: visibility(cardComments, { roles: { editor: { rows: all } } }),
  },
});

/** A text argument, or a refusal: these definitions take arguments unchecked, as the engine hands them over. */
const text = (args, key, max = 2_000) => {
  const value = typeof args === "object" && args !== null && !Array.isArray(args) ? args[key] : undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Refusal("invalid_args", `${key} must be text`);
  return value;
};
const field = (args, key) => (typeof args === "object" && args !== null && !Array.isArray(args) ? args[key] : undefined);
const optionalText = (args, key) => (field(args, key) === undefined ? undefined : text(args, key));
const tagsOf = (args) => {
  const tags = field(args, "tags") ?? [];
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) throw new Refusal("invalid_args", "tags must be text");
  return tags;
};

/** Refuses a caller with no membership row. */
function member(ctx) {
  if (!roleOf(ctx)) throw new Refusal("forbidden", "Not a member.");
}

const mutation = (run) => ({ type: "mutation", run });

export const cardsDefinition = {
  kind: "cards",
  schema: cardsSchema,
  migrations: cardsMigrations,
  sync: cardsSync,
  methods: {
    /** `{ identity, role }`, role null to remove. Only `ADMIN` calls it. */
    "members.set": { anyone: true, ...mutation((ctx, args) => {
      if (ctx.caller.userId !== ADMIN) throw new Refusal("forbidden", "Only the admin sets roles.");
      const identity = text(args, "identity");
      const role = field(args, "role");
      if (role === null) ctx.db.delete(members).where(eq(members.identity, identity)).run();
      else if (role === "editor" || role === "reader")
        ctx.db.insert(members).values({ identity, role }).onConflictDoUpdate({ target: members.identity, set: { role } }).run();
      else throw new Refusal("invalid_args", "role must be editor, reader or null");
      return null;
    }) },
    "cards.add": mutation((ctx, args) => {
      member(ctx);
      const id = text(args, "id");
      const archived = field(args, "archived") === true;
      ctx.db
        .insert(cards)
        .values({ id, owner: optionalText(args, "owner") ?? ctx.caller.identity, body: text(args, "body"), hint: optionalText(args, "hint") ?? null, archived })
        .run();
      for (const tag of tagsOf(args)) ctx.db.insert(cardTags).values({ cardId: id, tag }).run();
      return null;
    }),
    "cards.retag": mutation((ctx, args) => {
      member(ctx);
      const id = text(args, "id");
      ctx.db.delete(cardTags).where(eq(cardTags.cardId, id)).run();
      for (const tag of tagsOf(args)) ctx.db.insert(cardTags).values({ cardId: id, tag }).run();
      return null;
    }),
    /** Gives a card to someone else or archives it, which moves it in or out of a reader's replica. */
    "cards.update": mutation((ctx, args) => {
      member(ctx);
      const set = {};
      if (field(args, "owner") !== undefined) set.owner = text(args, "owner");
      if (field(args, "archived") !== undefined) set.archived = field(args, "archived") === true;
      ctx.db.update(cards).set(set).where(eq(cards.id, text(args, "id"))).run();
      return null;
    }),
    /** Changes a card's key; its tags follow by cascade. */
    "cards.rename": mutation((ctx, args) => {
      member(ctx);
      ctx.db
        .update(cards)
        .set({ id: text(args, "to") })
        .where(eq(cards.id, text(args, "from")))
        .run();
      return null;
    }),
    /** Its tags go by cascade; its comments keep a null card. */
    "cards.remove": mutation((ctx, args) => {
      member(ctx);
      ctx.db.delete(cards).where(eq(cards.id, text(args, "id"))).run();
      return null;
    }),
    /** Always refused, after a write that is rolled back. */
    "cards.fail": mutation((ctx, args) => {
      member(ctx);
      ctx.db.insert(cards).values({ id: text(args, "id"), owner: ctx.caller.identity, body: "never kept" }).run();
      throw new Refusal("conflict", "That card can't be added.");
    }),
    /** Answers the comment's ID. */
    "comments.add": mutation((ctx, args) => {
      member(ctx);
      return ctx.db
        .insert(cardComments)
        .values({ cardId: text(args, "cardId"), body: text(args, "body") })
        .returning({ id: cardComments.id })
        .get().id;
    }),
    /** Writes no ruled table. Answers the note's new random ID. */
    "notes.add": mutation((ctx, args) => {
      member(ctx);
      const id = crypto.randomUUID();
      ctx.db.insert(notes).values({ id, body: text(args, "body"), author: ctx.caller.userId }).run();
      return id;
    }),
  },
};

/** An object without visibility rules: every table is `notSent`. */
export const plainSchema = { notes };
export const plainDefinition = {
  kind: "plain",
  schema: plainSchema,
  migrations: migrations([{ tag: "0000_plain", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL)" }]),
  sync: defineSync(plainSchema, { roles: ["editor"], roleOf: () => "editor", tables: { notes: notSent("no replicas") } }),
  methods: {
    "notes.add": mutation((ctx, args) => {
      ctx.db.insert(notes).values({ id: text(args, "id"), body: text(args, "body"), author: ctx.caller.userId }).run();
      return null;
    }),
  },
};
