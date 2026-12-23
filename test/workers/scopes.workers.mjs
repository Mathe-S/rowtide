import { raiseVersion, readSnapshot, syncState } from "@rowtide/sync/cloudflare";
import { all, MAX_SCOPE_SIZE, MAX_SCOPES, notSent, scope, scopeKey } from "@rowtide/sync/core";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineSync, drizzleSql, on, schemaVersionOf, visibility } from "../../src/drizzle/index.ts";
import { cardComments, cards, cardsDefinition, cardsSchema, cardTags, roleOf } from "./definitions.mjs";
import { EDITOR, OTHER, READER, seedCards, serving, testObject } from "./support.mjs";

/** Tables sent in parts, on the object's side: what `follow`, `unfollow`, a commit and a `sync` bring a device that holds some of them. */

const object = testObject("scopes");
beforeEach(async () => {
  object.next();
  await seedCards(object);
});
afterEach(() => object.closeAll());
const served = serving(object);

const ownedBy = (who, db) => db.select({ id: cards.id }).from(cards).where(eq(cards.owner, who));
/** Cards and their tags by owner or one by one; readers see their own alone, whatever part they ask for. The comments come whole. */
const rules = defineSync(cardsSchema, {
  roles: ["editor", "reader"],
  roleOf,
  tables: {
    members: notSent("test"),
    notes: notSent("test"),
    cards: visibility(cards, { roles: { editor: { rows: all }, reader: { rows: all, scoped: true } }, scope: { column: cards.owner, is: "identity" } }),
    cardTags: visibility(cardTags, { roles: { editor: { rows: all }, reader: { rows: (caller, db) => inArray(cardTags.cardId, ownedBy(caller.identity, db)) } }, dependsOn: [on(cards, "cardId")] }),
    cardComments: visibility(cardComments, { roles: { editor: { rows: all } } }),
  },
  scopes: {
    owner: { args: (who) => typeof who === "string", tables: { cards: (who) => eq(cards.owner, who), cardTags: (who, db) => inArray(cardTags.cardId, ownedBy(who, db)) } },
    card: { args: (id) => typeof id === "string", tables: { cards: (id) => eq(cards.id, id), cardTags: (id) => eq(cardTags.cardId, id) } },
  },
});
const definition = { ...cardsDefinition, sync: rules };

const follow = (name, args) => ({ t: "follow", ...scope(name, args) });
const unfollow = (...scopes) => ({ t: "unfollow", scopes });
/** What came of each table: `[written IDs, removed IDs]`. */
const rowsIn = (messages) => {
  const found = {};
  for (const { tables = [] } of messages)
    for (const { table, upsert, remove } of tables) {
      const [written, removed] = (found[table] ??= [[], []]);
      written.push(...upsert.ids);
      removed.push(...remove);
    }
  for (const change of Object.values(found)) for (const ids of change) ids.sort();
  return found;
};
const add = (commit, id, owner) => commit("cards", "INSERT INTO cards (id, owner, body) VALUES (?, ?, 'new')", id, owner);

describe("a table in parts", () => {
  it("comes empty in a snapshot, and the others whole", async () => {
    const snapshot = await object.inObject((state) => {
      const db = drizzle(state.storage, { schema: cardsSchema });
      return readSnapshot({ db, sql: state.storage.sql, rules, build: drizzleSql }, { userId: EDITOR, identity: EDITOR, role: "editor" }, () => schemaVersionOf(definition));
    });
    const counts = Object.fromEntries(snapshot.tables.map(({ table, ids }) => [table, ids.length]));
    expect(counts).toMatchObject({ cards: 0, card_tags: 0 });
    expect(counts.card_comments).toBeGreaterThan(0);
  });

  it("changes the schema version by its scopes' names, so a device of other code starts over", () => {
    const version = (scopes) => schemaVersionOf({ ...cardsDefinition, sync: { ...rules, tables: new Map([...rules.tables].map(([name, rule]) => [name, { ...rule, parts: scopes(rule.parts) }])) } });
    const now = version((parts) => parts);
    expect(version(() => null)).not.toBe(now);
    expect(version((parts) => parts && new Map([...parts].slice(1)))).not.toBe(now);
    expect(version((parts) => parts && new Map([...parts].reverse()))).toBe(now);
  });
});

describe("following a part", () => {
  it("brings its rows at the socket's version, after what was committed before, and then its later changes alone", async () => {
    const { sent } = await served(rules, [EDITOR], ({ commit, receive, sockets: [ws], sql }) => {
      receive(ws, follow("owner", READER));
      expect(ws.sent.at(-1)).toMatchObject({ t: "followed", scope: "owner", args: READER, version: syncState(sql).version });
      expect(rowsIn(ws.sent).cards[0]).toEqual(sql.exec("SELECT id FROM cards WHERE owner = ? ORDER BY id", READER).toArray().map(({ id }) => id));
      ws.sent.length = 0;
      add(commit, "mine", READER);
      add(commit, "theirs", OTHER);
      // Out of the part, and into it.
      commit("cards", "UPDATE cards SET owner = ? WHERE id = 'mine'", OTHER);
      commit("cards", "UPDATE cards SET owner = ? WHERE id = 'theirs'", READER);
    });
    // A row out of every part is named, so that a device that had it drops it.
    expect(rowsIn(sent[0]).cards).toEqual([["mine", "theirs"], ["mine", "theirs"]]);
  });

  it("first gets what the socket hasn't been sent yet, so the part joins at the replica's version", async () => {
    const { sent } = await served(rules, [EDITOR], ({ receive, sockets: [ws], sql, state }) => {
      state.storage.transactionSync(() => {
        raiseVersion(sql, Date.now());
        sql.exec("INSERT INTO cards (id, owner, body) VALUES ('mine', ?, 'new')", READER);
      });
      receive(ws, follow("owner", READER));
    });
    const [delta] = sent[0];
    const part = sent[0].at(-1);
    expect([delta.t, part.t, part.version]).toEqual(["delta", "followed", delta.to]);
    expect(rowsIn([part]).cards[0]).toContain("mine");
  });

  it("only narrows what the person may see: someone else's part is empty to them", async () => {
    const { sent } = await served(rules, [READER], ({ commit, receive, sockets: [ws] }) => {
      receive(ws, follow("owner", OTHER));
      add(commit, "theirs", OTHER);
    });
    expect(sent[0][0]).toMatchObject({ t: "followed", tables: [] });
    expect(JSON.stringify(sent[0])).not.toContain("theirs");
  });

  it("sends a part the socket already has only as often as a whole catch-up", async () => {
    const { sent } = await served(rules, [EDITOR], ({ receive, sockets: [ws] }) => {
      for (let at = 0; at < 5; at++) receive(ws, follow("owner", READER));
    }, { limits: { wholeAnswers: { burst: 3, everyMs: 60_000 } } });
    // One for the sync before, none for the first time, and two more. Refused, the socket is no longer synced: the device asks again.
    expect(sent[0].map(({ t, error }) => error?.code ?? t)).toEqual(["followed", "followed", "followed", "unavailable"]);
  });

  it("refuses a scope it doesn't have, arguments that aren't its own, and a check that fails", async () => {
    const { sent } = await served(rules, [EDITOR], ({ receive, sockets: [ws] }) => {
      receive(ws, follow("month", "2026-12"));
      receive(ws, follow("owner", 7));
      receive(ws, follow("toString", null));
    });
    expect(sent[0].map(({ t, refused }) => [t, refused])).toEqual(Array.from({ length: 3 }, () => ["followed", "invalid_args"]));
  });

  it("sends a large part in several messages, one after the other, with the version on each", async () => {
    const { sent } = await served(
      rules,
      [EDITOR],
      ({ commit, receive, sockets: [ws] }) => {
        for (let at = 0; at < 7; at++) add(commit, `big-${at}`, "big");
        ws.sent.length = 0;
        receive(ws, follow("owner", "big"));
      },
      { limits: { deltaRows: 3 } },
    );
    const versions = new Set(sent[0].map(({ version }) => version));
    expect(versions.size).toBe(1);
    expect(sent[0].map(({ t, part }) => [t, part])).toEqual([1, 2, 3].map((at) => ["followed", [at, 3]]));
    expect(rowsIn(sent[0]).cards[0]).toHaveLength(7);
  });

  it("takes a hundred parts of the longest arguments, one more is refused, and all are there after a sleep", async () => {
    const { sent } = await served(rules, [EDITOR], ({ commit, receive, sockets: [ws], sleep, sql }) => {
      const room = MAX_SCOPE_SIZE - scopeKey(scope("owner", "")).length;
      const owners = Array.from({ length: MAX_SCOPES }, (_, at) => `${at}`.padEnd(room, "x"));
      for (const who of owners) receive(ws, follow("owner", who));
      expect(new TextEncoder().encode(JSON.stringify(ws.deserializeAttachment())).length).toBeLessThan(16_384);
      expect(ws.sent.every(({ refused }) => refused === undefined)).toBe(true);
      receive(ws, follow("owner", "one more"));
      expect(ws.sent.at(-1)).toMatchObject({ t: "followed", refused: "too_large" });
      // One held already is no more.
      receive(ws, follow("owner", owners[0]));
      expect(ws.sent.at(-1)).toMatchObject({ t: "followed", version: syncState(sql).version });
      sleep();
      ws.sent.length = 0;
      add(commit, "first", owners[0]);
      add(commit, "last", owners[99]);
      add(commit, "none", "one more");
    });
    expect(rowsIn(sent[0]).cards).toEqual([["first", "last"], ["none"]]);
  });
});

describe("dropping a part", () => {
  it("names its rows but for those another part held still has", async () => {
    const { sent } = await served(rules, [EDITOR], ({ commit, receive, sockets: [ws] }) => {
      for (const id of ["one", "two"]) add(commit, id, "ann");
      commit("card_tags", "INSERT INTO card_tags (card_id, tag) VALUES ('one', 'x'), ('two', 'x')");
      receive(ws, follow("owner", "ann"));
      receive(ws, follow("card", "one"));
      ws.sent.length = 0;
      receive(ws, unfollow(scope("owner", "ann")));
      expect(ws.sent).toHaveLength(1);
      expect(ws.sent[0]).toMatchObject({ t: "unfollowed", scopes: [scope("owner", "ann")] });
      expect(rowsIn(ws.sent)).toEqual({ cards: [[], ["two"]], card_tags: [[], ['["two","x"]']] });
      ws.sent.length = 0;
      commit("cards", "UPDATE cards SET body = 'after' WHERE owner = 'ann'");
    });
    expect(rowsIn(sent[0]).cards).toEqual([["one"], ["two"]]);
  });
});

describe("a sync that names parts", () => {
  it("catches up within them", async () => {
    const { sent } = await served(rules, [EDITOR], ({ ask, commit, sockets: [ws], sql }) => {
      const { version } = syncState(sql);
      add(commit, "mine", READER);
      add(commit, "theirs", OTHER);
      ws.sent.length = 0;
      ask(ws, version, { scopes: [scope("owner", READER)] });
    });
    expect(rowsIn(sent[0]).cards).toEqual([["mine"], ["theirs"]]);
  });

  it("lists the visible rows within them once the log no longer reaches", async () => {
    const { sent } = await served(
      rules,
      [EDITOR],
      ({ ask, commit, sockets: [ws], sql }) => {
        const { version } = syncState(sql);
        for (let at = 0; at < 6; at++) add(commit, `row-${at}`, at % 2 ? OTHER : "ann");
        ws.sent.length = 0;
        ask(ws, version, { scopes: [scope("owner", "ann")] });
      },
      { limits: { catchUpRows: 2 } },
    );
    const lists = Object.fromEntries(sent[0].filter(({ t }) => t === "visible").map(({ table, rows }) => [table, rows.map(([id]) => id).sort()]));
    expect(lists.cards).toEqual(["row-0", "row-2", "row-4"]);
  });

  it("starts over when one of them is no longer given", async () => {
    const { sent } = await served(rules, [EDITOR], ({ ask, sockets: [ws], sql }) => ask(ws, syncState(sql).version, { scopes: [scope("owner", READER), scope("month", 1)] }));
    expect(sent[0].map(({ t }) => t)).toEqual(["snapshot"]);
  });
});
