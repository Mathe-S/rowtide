import { and, count, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { all, defineSync, migrations, notSent, on, own, Refusal, rowsRead, schemaVersionOf, tableNames, trackedStorage, visibility } from "../../src/drizzle/index.ts";
import { createReplicaRunner, scope, scopeKey } from "../../src/core/index.ts";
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

/**
 * The Workers tests' rules, but a card written lists its own tags alone. In
 * parts, whose card it was doesn't settle which tags a device holds, so the
 * dependency isn't `own()`.
 */
const rules = (scopes, auditor = false) => ({
  roles: ["editor", "reader", ...(auditor ? ["auditor"] : [])],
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
      dependsOn: [on(scopes ? cards : own(cards), "cardId")],
    }),
    cardComments: visibility(cardComments, { roles: { editor: { rows: all }, ...(auditor ? { auditor: { rows: all } } : {}) } }),
  },
  scopes,
});
const sync = defineSync(cardsSchema, rules());

/** Cards and their tags in parts: someone's, or one card's. The comments come whole. */
const syncInParts = defineSync(
  cardsSchema,
  rules({
    owner: {
      args: (who) => typeof who === "string",
      tables: {
        cards: (who) => eq(cards.owner, who),
        cardTags: (who, db) => inArray(cardTags.cardId, db.select({ id: cards.id }).from(cards).where(eq(cards.owner, who))),
      },
    },
    card: { args: (id) => typeof id === "string", tables: { cards: (id) => eq(cards.id, id), cardTags: (id) => eq(cardTags.cardId, id) } },
  }),
);
/** What a device may ask for, and one the object refuses. */
export const PARTS = [...PEOPLE.map((person) => scope("owner", identityOf(person))), ...CARDS.map((id) => scope("card", id))].map(scopeKey);
export const NO_PART = scopeKey(scope("owner", 7));
/** Whether a row is in one of these parts, by the card it is of: written out by hand, as `MAY_SEE` is. */
export const inParts = (parts, table, card, owner) => table === "card_comments" || parts.has(scopeKey(scope("card", card))) || parts.has(scopeKey(scope("owner", owner)));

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
/** `form`: the release whose arguments its writes have (`argsIn`). */
const releases = (one, two, form = 2) => ({ 1: { definition: one, schemaVersion: schemaVersionOf(one), form: 1 }, 2: { definition: two, schemaVersion: schemaVersionOf(two), form } });
/** The two releases, by number. */
export const RELEASES = releases(definition, nextDefinition);
/** A next release with as many migrations and other rules: a role more, which no one has. */
export const RELEASES_BY_RULES = releases(definition, { ...definition, sync: defineSync(cardsSchema, rules(undefined, true)) }, 1);
/** Another kind of object, which both releases have the same. */
const lists = { ...definition, kind: "lists" };
export const LISTS = releases(lists, lists, 1);
/** The same with the rows in parts: an instant write needs its card. */
const needing = (its, sync) => ({
  ...its,
  sync,
  methods: Object.fromEntries(Object.entries(its.methods).map(([name, method]) => [name, method.instant ? { ...method, needs: (args) => scope("card", args.card ?? args.id) } : method])),
});
export const RELEASES_IN_PARTS = releases(needing(definition, syncInParts), needing(nextDefinition, syncInParts));

/**
 * What a page shows of the rows: one owner's cards and their tags, a card,
 * the tags of two, and what takes a whole table. Each says which part it
 * needs when the rows come in parts.
 */
const [ann, bob] = PEOPLE.map(identityOf);
const tagsOf = (db, ids) => db.select().from(cardTags).where(inArray(cardTags.cardId, ids)).orderBy(cardTags.cardId, cardTags.tag).all();
const ownedBy = (db, who) => db.select({ id: cards.id, body: cards.body }).from(cards).where(and(eq(cards.owner, who), eq(cards.archived, false))).orderBy(cards.id).all();
const SHOWN = {
  "ann's cards": { run: (db) => ownedBy(db, ann), needs: scope("owner", ann) },
  "bob's cards and their tags": { run: (db) => ownedBy(db, bob).map((card) => [card, tagsOf(db, [card.id])]), needs: scope("owner", bob) },
  "card a": { run: (db) => db.select({ body: cards.body, owner: cards.owner }).from(cards).where(eq(cards.id, "a")).get() ?? null, needs: scope("card", "a") },
  "the tags of b and c": { run: (db) => tagsOf(db, ["b", "c"]), needs: [scope("card", "b"), scope("card", "c")] },
  "how many cards": { run: (db) => db.select({ n: count() }).from(cards).get().n },
  "the comments on a": { run: (db) => db.select().from(cardComments).where(eq(cardComments.cardId, "a")).orderBy(cardComments.id).all() },
};
export const WATCHED = Object.keys(SHOWN);

/** `ReplicaRunner.run` for those, and `table` for whole tables. They read cards without the archived ones, which no device has, so an answer is whole. */
export function watchedRunner({ kind, schema, sync, migrations }) {
  const names = tableNames(schema);
  const { run, table } = createReplicaRunner({
    kind,
    schemaVersion: null,
    migrations,
    scopes: sync.scopes,
    needs: (name) => SHOWN[name].needs,
    verdict: (role, tables) => (tables.every((table) => sync.tables.get(table)?.roles.has(role)) ? null : "unruled"),
    query: (name) => (storage) => {
      const tracked = { read: new Set(), written: new Set(), rows: {}, whole: new Set() };
      const value = SHOWN[name].run(drizzle(trackedStorage(storage, names, () => tracked), { schema }));
      return { outcome: { value }, tables: [...tracked.read], rows: rowsRead(tracked) };
    },
    instant: [],
    mutation: () => undefined,
    refusal: () => null,
  });
  // A page that wants every part it has says so by naming none.
  return { run, table: (input) => (sync.tables.get(input.table)?.roles.has(input.role) ? { local: true, columns: null } : table(input)) };
}

/**
 * The rules an object of the release before runs: a card written lists every
 * tag. With `own()`, that release could lose a list after a catch-up in
 * several deltas for good (docs/decisions/0005-a-catch-up-moves-the-version-once.md), which no device can
 * make up for.
 */
export const syncBefore = cardsDefinition.sync;
if (schemaVersionOf({ ...definition, sync: syncBefore }) !== SCHEMA_VERSION) throw new Error("Both rules send the same columns");
