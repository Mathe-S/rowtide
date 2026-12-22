import { eq, inArray } from "drizzle-orm";
import { all, defineSync, migrations, notSent, on, own, Refusal, schemaVersionOf, visibility } from "../../examples/shared/define";
import { cardComments, cards, cardsDefinition, cardsMigrations, cardsSchema, cardTags, roleOf } from "../workers/definitions.mjs";

/**
 * What the simulated people work on: the Workers tests' cards (scoped rows,
 * a hidden column, a rule that reads another table, cascades, history), with
 * instant writes that show when they run twice.
 */
export const ADMIN = { userId: "admin", identity: "admin" };
export const ROOT = { userId: "root", identity: "root" };
export const PEOPLE = ["ann", "bob", "cyd"];
export const identityOf = (person) => `test|${person}`;
export const CARDS = ["a", "b", "c", "d", "e"];
/** The tables with a rule. */
export const RULED = ["cards", "card_tags", "card_comments"];

/**
 * What each role may hold, written out by hand from the table in
 * definitions.mjs, so that a mistake in how the engine reads its rules isn't
 * also made by what checks it. `?` is the caller's identity.
 */
export const MAY_SEE = {
  editor: {
    cards: { columns: ["id", "owner", "body", "hint", "archived"], sql: "SELECT id, id, owner, body, hint, archived FROM cards WHERE archived = 0" },
    card_tags: { columns: ["card_id", "tag"], sql: "SELECT json_array(card_id, tag), card_id, tag FROM card_tags" },
    card_comments: { columns: ["id", "card_id", "body"], sql: "SELECT id, id, card_id, body FROM card_comments" },
  },
  reader: {
    cards: { columns: ["id", "owner", "body", "archived"], sql: "SELECT id, id, owner, body, archived FROM cards WHERE archived = 0 AND owner = ?" },
    card_tags: {
      columns: ["card_id", "tag"],
      sql: "SELECT json_array(t.card_id, t.tag), t.card_id, t.tag FROM card_tags t JOIN cards c ON c.id = t.card_id WHERE c.owner = ?",
    },
  },
};

const allowed = (ctx, args) => {
  if (!ctx.onServer) return;
  if (!roleOf(ctx)) throw new Refusal("forbidden");
  if (args.refuse) throw new Refusal("conflict");
};

/** The Workers tests' rules, but a card written lists its own tags alone. */
const sync = defineSync(cardsSchema, {
  roles: ["editor", "reader"],
  roleOf,
  tables: {
    members: notSent("roles come from it"),
    notes: notSent("no one writes it"),
    cards: visibility(cards, {
      roles: { editor: { rows: all }, reader: { rows: all, scoped: true, columns: ["id", "owner", "body", "archived"] } },
      scope: { column: cards.owner, is: "identity" },
      history: () => eq(cards.archived, true),
    }),
    cardTags: visibility(cardTags, {
      roles: {
        editor: { rows: all },
        reader: { rows: (caller, db) => inArray(cardTags.cardId, db.select({ id: cards.id }).from(cards).where(eq(cards.owner, caller.identity))) },
      },
      dependsOn: [on(own(cards), "cardId")],
    }),
    cardComments: visibility(cardComments, { roles: { editor: { rows: all } } }),
  },
});

export const definition = {
  ...cardsDefinition,
  sync,
  methods: {
    ...cardsDefinition.methods,
    /** Adds to what is there, so a write that ran twice, or over the wrong row, can be read off it. */
    "cards.append": {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        allowed(ctx, args);
        const row = ctx.db.select({ body: cards.body }).from(cards).where(eq(cards.id, args.id)).get();
        if (!row) throw new Refusal("not_found");
        ctx.db
          .update(cards)
          .set({ body: `${row.body}+${args.mark}` })
          .where(eq(cards.id, args.id))
          .run();
        return null;
      },
    },
    "cards.create": {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        allowed(ctx, args);
        if (ctx.db.select({ id: cards.id }).from(cards).where(eq(cards.id, args.id)).get()) throw new Refusal("conflict");
        ctx.db.insert(cards).values({ id: args.id, owner: ctx.caller.identity, body: args.mark, hint: null, archived: false }).run();
        return null;
      },
    },
  },
};

/**
 * What the next release of the people's application has instead: one more
 * migration, so another schema, and `cards.append` names its card `card`.
 * A write the release before made is brought over, but for one it marked
 * `gone`: that one means nothing any more.
 */
const [{ tag }] = cardsMigrations.journal.entries;
const append = definition.methods["cards.append"];
export const nextDefinition = {
  ...definition,
  migrations: migrations([
    { tag, sql: cardsMigrations.migrations.m0000 },
    { tag: "0001_label", sql: "ALTER TABLE cards ADD COLUMN label TEXT" },
  ]),
  methods: { ...definition.methods, "cards.append": { ...append, run: (ctx, { card, ...args }) => append.run(ctx, { ...args, id: card }) } },
};
/** A plan's arguments, which are the first release's, as `release` writes them. */
export const argsIn = (release, method, { id, ...args }) => (release === 2 && method === "cards.append" ? { card: id, ...args } : { id, ...args });
export function migrateWrite({ method, args }, from) {
  if (from.migrations !== 1) throw new Error(`Written with ${from.migrations} migrations`);
  return args.gone ? null : { method, args: argsIn(2, method, args) };
}

export const SCHEMA_VERSION = schemaVersionOf(definition);
/** The two releases, by number. */
export const RELEASES = { 1: { definition, schemaVersion: SCHEMA_VERSION }, 2: { definition: nextDefinition, schemaVersion: schemaVersionOf(nextDefinition) } };

/**
 * The rules an object of the release before runs: a card written lists every
 * tag. With `own()`, that release could lose a list after a catch-up in
 * several deltas for good (CHANGELOG.md, 0.3.0-alpha.0), which no device can
 * make up for.
 */
export const syncBefore = cardsDefinition.sync;
if (schemaVersionOf({ ...definition, sync: syncBefore }) !== SCHEMA_VERSION) throw new Error("Both rules send the same columns");
