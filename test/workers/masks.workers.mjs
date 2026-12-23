import { syncState, visibleRows } from "@rowtide/sync/cloudflare";
import { all, notSent } from "@rowtide/sync/core";
import { sql as statement } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { beforeEach, expect, it } from "vitest";
import { defineSync, drizzleSql, on, visibility } from "../../src/drizzle/index.ts";
import { cardComments, cards, cardsSchema, cardTags, notes, roleOf } from "./definitions.mjs";
import { EDITOR, seedCards, serving, testObject } from "./support.mjs";

/**
 * A mask may read another table. A write there changes what is sent of rows
 * that nobody wrote, so their devices have to ask for them again; a mask
 * over the row alone must not make them.
 */

const object = testObject("masks");
beforeEach(async () => {
  object.next();
  // Card a is READER's, with the tag "pet" and comment 1; c is OTHER's, with "home".
  await seedCards(object);
  await object.mutate("comments.add", { cardId: "c", body: "fine" });
});

const rulesOf = (tables) =>
  defineSync(cardsSchema, {
    roles: ["editor", "reader"],
    roleOf,
    tables: { members: notSent("test"), notes: notSent("test"), cards: visibility(cards, { roles: { editor: { rows: all }, reader: { rows: all } } }), cardTags: visibility(cardTags, { roles: { editor: { rows: all }, reader: { rows: all } } }), cardComments: visibility(cardComments, { roles: { editor: { rows: all } } }), ...tables },
  });
const hidden = statement`CASE WHEN EXISTS (SELECT 1 FROM ${cardTags} WHERE ${cardTags.cardId} = ${cards.id} AND ${cardTags.tag} = 'secret') THEN 'hidden' ELSE ${cards.body} END`;
const masked = (body, dependsOn) => visibility(cards, { roles: { editor: { rows: all, masked: { body } } }, dependsOn });

/** The rows of `table` that a device is told to ask for again, though it has them, after `run`. */
const askedAgain = async (rules, table, run, options) => {
  let start;
  const { sent } = await serving(object)(rules, [EDITOR], (tools) => {
    start = syncState(tools.sql).version;
    run(tools);
  }, options);
  let at = options?.from ?? start;
  const again = [];
  for (const message of sent[0]) {
    if (message.t === "delta") at = message.to;
    // As a device does (`applyVisible`): at a version past the one it is at.
    if (message.t === "visible" && message.table === table) again.push(...message.rows.filter(([, version]) => version > at).map(([id]) => id));
  }
  return again;
};
const tag = ({ commit }) => commit("card_tags", "INSERT INTO card_tags (card_id, tag) VALUES ('a', 'secret')");

it.each([2, 1])("a mask that reads a table the rule depends on has its rows asked for again, by protocol %s", async (protocol) => {
  const rules = rulesOf({ cards: masked(hidden, [cardTags]) });
  expect(await askedAgain(rules, "cards", tag, { protocol })).toEqual(["a", "c"]);
  await object.inObject((state) => {
    const source = { db: drizzle(state.storage, { schema: cardsSchema }), sql: state.storage.sql, rules, build: drizzleSql };
    expect(visibleRows(source, { userId: EDITOR, identity: EDITOR, role: "editor" }, "cards", { ids: ["a"] }).rows[0]).toContain("hidden");
  });
});

it("a mask over the row alone costs nothing more, nor one whose table wasn't the one written", async () => {
  expect(await askedAgain(rulesOf({ cards: masked(statement`substr(${cards.body}, 1, 1)`, [cardTags]) }), "cards", tag)).toEqual([]);
  expect(await askedAgain(rulesOf({ cards: masked(hidden, [cardTags, cardComments]) }), "cards", ({ commit }) => commit("card_comments", "UPDATE card_comments SET body = 'better'"))).toEqual([]);
});

it("a mask that reads other rows of its own table counts as reading it", async () => {
  const first = statement`(SELECT min(other.body) FROM ${cards} AS other)`;
  expect(await askedAgain(rulesOf({ cards: masked(first, [cards]) }), "cards", ({ commit }) => commit("cards", "UPDATE cards SET body = 'ant' WHERE id = 'c'"))).toEqual(["a", "c"]);
});

it("with on(), only the rows under what was written are asked for", async () => {
  const body = statement`CASE WHEN (SELECT ${cards.archived} FROM ${cards} WHERE ${cards.id} = ${cardComments.cardId}) THEN 'closed' ELSE ${cardComments.body} END`;
  const rules = rulesOf({ cardComments: visibility(cardComments, { roles: { editor: { rows: all, masked: { body } } }, dependsOn: [on(cards, "cardId")] }) });
  expect(await askedAgain(rules, "card_comments", ({ commit }) => commit("cards", "UPDATE cards SET archived = 1 WHERE id = 'c'"))).toEqual(["2"]);
});

it("a device that was away hears of it, by the log or by lists alone", async () => {
  const rules = rulesOf({ cards: masked(hidden, [cardTags]) });
  const from = await object.version();
  await object.mutate("cards.retag", { id: "a", tags: ["secret"] });
  expect(await askedAgain(rules, "cards", () => undefined, { from })).toEqual(["a", "c"]);
  expect(await askedAgain(rules, "cards", () => undefined, { from, limits: { catchUpRows: 0 } })).toEqual(["a", "c"]);
});

it("a table without a rule may have been written at any time, so each sync asks again", async () => {
  const body = statement`(SELECT count(*) FROM ${notes}) || ${cards.body}`;
  expect(await askedAgain(rulesOf({ cards: masked(body, [notes]) }), "cards", () => undefined, { from: await object.version() })).toEqual(["a", "c"]);
});

it("a mask that reads a virtual table, which the plan doesn't name, counts as reading any", async () => {
  await object.inObject((state) => void state.storage.sql.exec("CREATE VIRTUAL TABLE words USING fts5(body)"));
  const body = statement`CASE WHEN EXISTS (SELECT 1 FROM words WHERE words MATCH 'secret') THEN 'hidden' ELSE ${cards.body} END`;
  expect(await askedAgain(rulesOf({ cards: masked(body, [cardTags]) }), "cards", tag)).toEqual(["a", "c"]);
});
