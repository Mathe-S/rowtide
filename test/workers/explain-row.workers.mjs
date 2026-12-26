import { explainRow, visibleRows } from "@rowtide/sync/cloudflare";
import { all, notSent, scope } from "@rowtide/sync/core";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { defineSync, drizzleSql, syncCallerFor, visibility } from "../../src/drizzle/index.ts";
import { cardComments, cards, cardsSchema, cardTags, roleOf } from "./definitions.mjs";
import { EDITOR, objectOf, OTHER, READER, seedCards, testObject, value, call } from "./support.mjs";

/** `explainRow`: for each kind of rule, mask and scope, what it says and that it agrees with what is sent. */

const object = testObject("explain");
beforeEach(async () => {
  object.next();
  // a and b (archived) are READER's, c is OTHER's; the one comment is on a.
  await seedCards(object, { archived: true });
});

const ownedBy = (who, db) => db.select({ id: cards.id }).from(cards).where(eq(cards.owner, who));
const rules = (more = {}) =>
  defineSync(cardsSchema, {
    roles: ["editor", "reader"],
    roleOf,
    tables: {
      members: notSent("roles come from it"),
      notes: notSent("no one reads it"),
      cards: visibility(cards, {
        roles: {
          editor: { rows: all, masked: { hint: sql`CASE WHEN ${cards.owner} = 'x' THEN ${cards.hint} END` } },
          reader: { rows: all, scoped: true, columns: ["id", "owner", "body", "archived"] },
        },
        scope: { column: cards.owner, is: "identity" },
        history: () => eq(cards.archived, true),
      }),
      cardTags: visibility(cardTags, {
        roles: { editor: { rows: all }, reader: { rows: (caller, db) => (caller.identity === OTHER ? undefined : inArray(cardTags.cardId, ownedBy(caller.identity, db))) } },
        dependsOn: [cards],
      }),
      cardComments: visibility(cardComments, { roles: { editor: { rows: () => eq(cardComments.body, "good") } } }),
    },
    ...more,
  });
const inParts = {
  scopes: {
    owner: { args: (who) => typeof who === "string", tables: { cards: (who) => eq(cards.owner, who), cardTags: (who, db) => inArray(cardTags.cardId, ownedBy(who, db)) } },
    card: { args: (id) => typeof id === "string", tables: { cards: (id) => eq(cards.id, id) } },
  },
};

const asked = (its, run) =>
  object.inObject((state) => {
    const db = drizzle(state.storage, { schema: cardsSchema });
    const source = { db, sql: state.storage.sql, rules: its, build: drizzleSql };
    const as = (who) => syncCallerFor(its, { db, caller: { userId: who, identity: who, exp: 0 }, objectName: object.name });
    return run((who, table, id, scopes) => explainRow(source, as(who), table, id, { scopes }), source, as);
  });
const explained = (who, table, id, { more, scopes } = {}) => asked(rules(more), (explain) => explain(who, table, id, scopes));

describe("why a person sees a row", () => {
  it("names the role, the rule and the columns", async () => {
    const seen = await explained(READER, "cards", "a");
    expect(seen).toMatchObject({ role: "reader", sees: true, stoppedBy: null, scopes: null });
    expect(seen.checks.map(({ check }) => check)).toEqual(["sent", "role", "entry", "exists", "scoped", "rows", "history"]);
    expect(seen.columns).toEqual([
      { name: "id", sent: "value" },
      { name: "owner", sent: "value" },
      { name: "body", sent: "value" },
      { name: "hint", sent: "no" },
      { name: "archived", sent: "value" },
    ]);
    expect(seen.text).toBe(
      "reader sees cards a. Their role is reader. The rule for cards has an entry for reader. The row is there. Its owner is their identity. reader is sent all rows. It isn't history. Not sent: hint.",
    );
  });

  it("names a masked column, and never its value", async () => {
    const seen = await explained(EDITOR, "cards", "a");
    expect(seen.columns.find(({ name }) => name === "hint")).toEqual({ name: "hint", sent: "masked" });
    expect(seen.text).toContain("Sent masked: hint.");
    for (const secret of ["canine", "dog"]) expect(JSON.stringify(seen)).not.toContain(secret);
  });

  it("reads a condition that asks another table, by a key of two columns", async () => {
    expect(await explained(READER, "card_tags", '["a","pet"]')).toMatchObject({ sees: true });
    expect(await explained(READER, "card_tags", '["c","home"]')).toMatchObject({ sees: false, stoppedBy: "rows" });
  });
});

describe("why a person doesn't", () => {
  for (const [what, who, table, id, stoppedBy, says] of [
    ["the table is never sent", EDITOR, "members", READER, "sent", "members is never sent: roles come from it"],
    ["there is no such table", EDITOR, "nothing", "a", "sent", "nothing has no visibility rule"],
    ["they have no role", "stranger", "cards", "a", "role", "The object gives them no role"],
    ["their role has no entry", READER, "card_comments", "1", "entry", "has no entry for reader"],
    ["the row isn't there", EDITOR, "cards", "zz", "exists", "cards has no row zz"],
    ["it is someone else's", READER, "cards", "c", "scoped", "Its owner isn't their identity"],
    ["the condition gives them none", OTHER, "card_tags", '["a","pet"]', "rows", "admits no row of theirs"],
    ["it is history", EDITOR, "cards", "b", "history", "It is history"],
  ])
    it(`says that ${what}`, async () => {
      const seen = await explained(who, table, id);
      expect(seen).toMatchObject({ sees: false, stoppedBy });
      expect(seen.checks.at(-1)).toMatchObject({ check: stoppedBy, passed: false });
      expect(seen.text).toContain(says);
    });

  it("says that a row doesn't meet the condition, by a number as its key", async () => {
    expect(await explained(EDITOR, "card_comments", "1")).toMatchObject({ sees: true });
    await object.inObject((state) => state.storage.sql.exec("UPDATE card_comments SET body = 'bad'"));
    expect(await explained(EDITOR, "card_comments", "1")).toMatchObject({ sees: false, stoppedBy: "rows" });
  });
});

describe("a table sent in parts", () => {
  it("names the scopes that have its rows, and which of those asked about has this one", async () => {
    const whole = await explained(EDITOR, "cards", "a", { more: inParts });
    expect(whole).toMatchObject({ sees: true, scopes: { names: ["owner", "card"], asked: [] } });
    expect(whole.text).toContain("only with a part that has it: owner, card.");
    const scopes = [scope("owner", OTHER), scope("card", "a"), scope("card", 7), scope("month", "x")];
    const some = await explained(EDITOR, "cards", "a", { more: inParts, scopes });
    expect(some).toMatchObject({ sees: true });
    expect(some.scopes.asked.map(({ has }) => has)).toEqual([false, true, false, false]);
    expect(some.text).toContain("It is in card.");
    expect(await explained(EDITOR, "cards", "a", { more: inParts, scopes: [scope("card", "c")] })).toMatchObject({ sees: false, stoppedBy: "part" });
  });

  it("holds nothing in a part whose arguments the object refuses", async () => {
    const strict = { scopes: { owner: { args: (who) => who === READER, tables: inParts.scopes.owner.tables }, card: { args: () => JSON.parse("{"), tables: inParts.scopes.card.tables } } };
    for (const scopes of [[scope("owner", OTHER)], [scope("card", "c")]])
      expect(await explained(EDITOR, "cards", "c", { more: strict, scopes })).toMatchObject({ sees: false, stoppedBy: "part", scopes: { asked: [{ has: false }] } });
  });

  it("gives no one more than their role has", async () => {
    expect(await explained(READER, "cards", "c", { more: inParts, scopes: [scope("card", "c")] })).toMatchObject({ sees: false, stoppedBy: "scoped" });
  });
});

it("names a generated column, which is sent like any other", async () => {
  await object.inObject(({ storage: { sql } }) => sql.exec("ALTER TABLE cards DROP COLUMN hint; ALTER TABLE cards ADD COLUMN hint TEXT GENERATED ALWAYS AS (upper(body)) VIRTUAL"));
  expect((await explained(EDITOR, "cards", "a")).columns).toContainEqual({ name: "hint", sent: "masked" });
});

it("agrees with what is sent, for every row and person", async () => {
  for (const more of [{}, inParts])
    await asked(rules(more), (explain, source, as) => {
      let told = 0;
      for (const who of [EDITOR, READER, OTHER, "stranger"])
        for (const table of source.rules.tables.keys())
          for (const parts of more.scopes ? [undefined, [scope("owner", READER)], [scope("owner", OTHER), scope("card", "a")]] : [undefined]) {
            const sent = new Set(visibleRows(source, as(who), table, { parts: parts ?? "every" }).ids);
            for (const [id] of source.sql.exec(`SELECT ${table === "card_tags" ? "json_array(card_id, tag)" : "id"} FROM ${table}`).raw()) {
              expect(explain(who, table, String(id), parts).sees).toBe(sent.has(String(id)));
              told++;
            }
          }
      expect(told).toBeGreaterThan(20);
    });
});

it("is a method the kit's object has for a subclass, with the role it derives", async () => {
  value(await call("explain-kit", "owner1", "add", { id: "a", title: "private" }, undefined, "kit"));
  const about = (who) => objectOf("explain-kit", "kit").why(who, "items", "a");
  expect(await about("owner1")).toMatchObject({ role: "owner", sees: true });
  expect(await about("guest1")).toMatchObject({ role: "guest", sees: false, stoppedBy: "rows" });
  expect(await about("nobody")).toMatchObject({ role: null, sees: false, stoppedBy: "role" });
});
