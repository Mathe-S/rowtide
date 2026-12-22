import { SELF } from "cloudflare:test";
import { objectLife, pruneChanges, raiseVersion, readSnapshot, recordReceipt, reconcileTriggers, snapshotLines, snapshotStream, SocketSync, syncState, visiblePage, writeOfAnotherLife } from "@rowtide/sync/cloudflare";
import { all, notSent, SNAPSHOT_PAGES, syncReplicaSchema } from "@rowtide/sync/core";
import { and, eq, inArray, or, sql as statement } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSync, drizzleSql, on, own, schemaVersionOf, syncCallerFor, visibility } from "../../examples/shared/define";
import { wireError } from "../../examples/shared/sync-object";
import { cardComments, cards, cardsDefinition, cardsSchema, cardsSync, cardTags, roleOf } from "./definitions.mjs";
import { call, drain, EDITOR, label, OTHER, READER, seedCards, testObject, tokenFor, value } from "./support.mjs";

/**
 * What protocol 2 adds, on the object's side: dependencies on single rows
 * (`on()`), a table's list in parts, the object's life, and snapshots in
 * pages.
 */

const object = testObject("protocol-2");
beforeEach(async () => {
  object.next();
  await seedCards(object);
});
afterEach(() => {
  object.closeAll();
  vi.restoreAllMocks();
});

const myCards = (caller, db) => db.select({ id: cards.id }).from(cards).where(eq(cards.owner, caller.identity));

/** Readers hold their own cards, and the tags and comments of those; the dependencies as given. */
const rulesOf = ({ tags, comments = [on(own(cards), "cardId")], commentColumns, masked }) =>
  defineSync(cardsSchema, {
    roles: ["editor", "reader"],
    roleOf,
    tables: {
      members: notSent("test"),
      notes: notSent("test"),
      cards: visibility(cards, { roles: { editor: { rows: all }, reader: { rows: all, scoped: true } }, scope: { column: cards.owner, is: "identity" } }),
      cardTags: visibility(cardTags, { roles: { editor: { rows: all }, reader: { rows: (caller, db) => inArray(cardTags.cardId, myCards(caller, db)) } }, dependsOn: tags }),
      cardComments: visibility(cardComments, {
        roles: { editor: { rows: all }, reader: { rows: (caller, db) => inArray(cardComments.cardId, myCards(caller, db)), columns: commentColumns, masked } },
        dependsOn: comments,
      }),
    },
  });

/** The object's rows served by `rules` to sockets of `people`, each synced; `run` commits, and what each was sent since comes back. */
const served = (rules, people, run, { protocol = 2, limits, from } = {}) =>
  object.inObject((state) => {
    const { sql } = state.storage;
    reconcileTriggers(state.storage, rules);
    const db = drizzle(state.storage, { schema: cardsSchema });
    const definition = { ...cardsDefinition, sync: rules };
    const sockets = people.map((userId, index) => {
      let attachment = { socketId: `s${index}`, caller: { userId, identity: userId, exp: Date.now() / 1000 + 600 }, path: "/live/cards/x" };
      const ws = { readyState: 1, sent: [], take: () => true, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next) => void (attachment = structuredClone(next)) };
      ws.send = (text) => {
        const message = JSON.parse(text);
        if (!ws.take(message)) throw new Error("too large");
        ws.sent.push(message);
      };
      return ws;
    });
    const sync = new SocketSync({
      ctx: { getWebSockets: (id) => sockets.filter((ws) => id === undefined || ws.deserializeAttachment().socketId === id) },
      source: { db, sql, rules, build: drizzleSql },
      schemaVersion: () => schemaVersionOf(definition),
      kind: "cards",
      objectName: () => "x",
      callerOf: (caller) => syncCallerFor(rules, { db, caller, objectName: "x" }),
      isExpired: () => false,
      closeExpired: () => undefined,
      wireError,
      report: (error, phase) => {
        if (!/couldn't be sent/.test(error.message)) throw error;
        void phase;
      },
      limits,
    });
    const role = (ws) => syncCallerFor(rules, { db, caller: ws.deserializeAttachment().caller, objectName: "x" }).role;
    const ask = (ws, version, more = {}) =>
      sync.receive(ws, { t: "sync", protocol, schema: syncReplicaSchema(schemaVersionOf(definition), role(ws)), version, n: 1, life: objectLife(sql), ...more });
    for (const ws of sockets) ask(ws, from ?? syncState(sql).version);
    if (from === undefined) for (const ws of sockets) ws.sent.length = 0;
    const commit = (table, text, ...bindings) => {
      const at = state.storage.transactionSync(() => {
        const raised = raiseVersion(sql, Date.now());
        sql.exec(text, ...bindings);
        return raised;
      });
      sync.afterCommit(new Map([[table, { table }]]), at, [table]);
    };
    run?.({ commit, sql, state, sockets, sync, ask });
    return { sent: sockets.map((ws) => ws.sent), counters: sync.counters };
  });

const listsOf = (sent) => sent.filter((message) => message.t === "visible").map(({ table, rows, among }) => ({ table, ids: rows.map(([id]) => id), ...(among ? { among } : {}) }));
const cardsIn = (sent) => sent.filter((message) => message.t === "delta").flatMap((delta) => delta.tables).filter(({ table }) => table === "cards").map(({ upsert, remove }) => [upsert.ids, remove]);

describe("a dependency on single rows", () => {
  const narrow = rulesOf({ tags: [on(own(cards), "cardId")] });
  const about = (...ids) => ({ among: { column: "card_id", ids } });

  it("lists only what names a parent written, to the people whose it was or is", async () => {
    const { sent } = await served(narrow, [READER, OTHER, EDITOR], ({ commit }) => {
      commit("cards", "UPDATE cards SET owner = ? WHERE id = 'a'", OTHER);
    });
    const [before, after, editor] = sent;
    expect([cardsIn(before), listsOf(before)]).toEqual([[[[], ["a"]]], [{ table: "card_tags", ids: [], ...about("a") }, { table: "card_comments", ids: [], ...about("a") }]]);
    expect([cardsIn(after), listsOf(after)]).toEqual([
      [[["a"], []]],
      [{ table: "card_tags", ids: ['["a","pet"]'], ...about("a") }, { table: "card_comments", ids: ["1"], ...about("a") }],
    ]);
    // It was neither the editor's before nor after.
    expect(listsOf(editor)).toEqual([]);
    // The deltas brought what was written, so a list among parents says nothing of versions.
    expect(after.find((message) => message.t === "visible").rows).toEqual([['["a","pet"]', 0]]);
  });

  it("never tells anyone of a parent they couldn't have held", async () => {
    const { sent } = await served(narrow, [READER], ({ commit }) => {
      commit("cards", "UPDATE cards SET body = 'secret' WHERE id = 'c'");
      commit("cards", "INSERT INTO cards (id, owner, body) VALUES ('hidden', ?, 'secret')", OTHER);
      commit("cards", "DELETE FROM cards WHERE id = 'hidden'");
      // Theirs and another's in one commit.
      commit("cards", "UPDATE cards SET body = body || '!'");
    });
    expect(JSON.stringify(sent[0])).not.toMatch(/"c"|hidden|secret/);
    expect(listsOf(sent[0])).toEqual([{ table: "card_tags", ids: ['["a","pet"]'], ...about("a") }, { table: "card_comments", ids: ["1"], ...about("a") }]);
  });

  it("lists the whole table, naming no parent, when one was written the person isn't told of and own() doesn't say it can't matter", async () => {
    const { sent } = await served(rulesOf({ tags: [on(cards, "cardId")], comments: [] }), [READER, EDITOR], ({ commit }) => {
      commit("cards", "UPDATE cards SET body = 'secret' WHERE id = 'c'");
    });
    expect(listsOf(sent[0])).toEqual([{ table: "card_tags", ids: ['["a","pet"]'] }]);
    expect(JSON.stringify(sent[0])).not.toMatch(/"c"|secret/);
    // An editor was told.
    expect(listsOf(sent[1])).toEqual([{ table: "card_tags", ids: ['["c","home"]'], ...about("c") }]);
  });

  it("lists the whole table to a device of protocol 1", async () => {
    const { sent } = await served(narrow, [READER], ({ commit }) => commit("cards", "UPDATE cards SET body = 'x' WHERE id = 'a'"), { protocol: 1 });
    expect(listsOf(sent[0])).toEqual([{ table: "card_tags", ids: ['["a","pet"]'] }, { table: "card_comments", ids: ["1"] }]);
  });

  it("lists the whole table to a role that isn't sent the column, or gets it masked", async () => {
    for (const rules of [
      rulesOf({ tags: [], commentColumns: ["id", "body"] }),
      rulesOf({ tags: [], masked: { cardId: statement`NULL` } }),
    ]) {
      const { sent } = await served(rules, [READER], ({ commit }) => commit("cards", "UPDATE cards SET body = 'x' WHERE id = 'a'"));
      expect(listsOf(sent[0])).toEqual([{ table: "card_comments", ids: ["1"] }]);
    }
  });

  it("lists the whole table once many parents changed", async () => {
    const run = (count) => ({ commit }) =>
      commit("cards", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO cards (id, owner, body) SELECT 'n' || i, ?, 'x' FROM n", count, READER);
    const listed = async (count) => listsOf((await served(rulesOf({ tags: [on(own(cards), "cardId")], comments: [] }), [READER], run(count), { limits: { deltaRows: 3 } })).sent[0]);
    expect(await listed(3)).toEqual([{ table: "card_tags", ids: [], ...about("n1", "n2", "n3") }]);
    await object.inObject((state) => state.storage.sql.exec("DELETE FROM cards WHERE id LIKE 'n%'"));
    expect(await listed(4)).toEqual([{ table: "card_tags", ids: ['["a","pet"]'] }]);
  });

  it("lists once for each column that names a parent, and the whole table when another dependency was written too", async () => {
    const twice = defineSync(cardsSchema, {
      roles: ["editor", "reader"],
      roleOf,
      tables: {
        members: notSent("test"),
        notes: visibility(cardsSchema.notes, { roles: { editor: { rows: all } } }),
        cards: visibility(cards, { roles: { editor: { rows: all } } }),
        cardTags: visibility(cardTags, {
          roles: { editor: { rows: (caller, db) => or(inArray(cardTags.cardId, myCards(caller, db)), and(eq(cardTags.tag, "home"))) } },
          dependsOn: [on(cards, "cardId"), on(cards, "tag"), cardsSchema.notes],
        }),
        cardComments: notSent("test"),
      },
    });
    const { sent } = await served(twice, [EDITOR], ({ commit }) => {
      commit("cards", "UPDATE cards SET body = 'x' WHERE id = 'c'");
      commit("notes", "INSERT INTO notes (id, body, author) VALUES ('n', 'b', 'a')");
    });
    expect(listsOf(sent[0])).toEqual([
      { table: "card_tags", ids: ['["c","home"]'], ...about("c") },
      { table: "card_tags", ids: [], among: { column: "tag", ids: ["c"] } },
      { table: "card_tags", ids: ['["c","home"]'] },
    ]);
  });

  it("goes with a catch-up over several commits, one list for all of them", async () => {
    const from = await object.version();
    await object.mutate("cards.update", { id: "a", owner: OTHER });
    await object.mutate("cards.add", { id: "d", body: "car", owner: READER, tags: ["fast"] });
    const { sent } = await served(rulesOf({ tags: [on(own(cards), "cardId")], comments: [] }), [READER], undefined, { from });
    expect(listsOf(sent[0])).toEqual([{ table: "card_tags", ids: ['["d","fast"]'], ...about("a", "d") }]);
  });

  it("goes after deltas of which only the last moves the version, so that a device that loses it asks for it all again", async () => {
    const from = await object.version();
    await object.mutate("cards.update", { id: "c", owner: READER });
    // Someone else's row last: a device that had moved on past the first would never hear of the tags.
    await object.mutate("cards.add", { id: "d", body: "car", owner: OTHER });
    const to = await object.version();
    for (const protocol of [1, 2]) {
      const { sent } = await served(rulesOf({ tags: [own(cards)], comments: [] }), [READER], undefined, { from, protocol, limits: { deltaRows: 1 } });
      expect(sent[0].map((message) => (message.t === "delta" ? [message.from, message.to, message.tables.flatMap(({ upsert }) => upsert.ids)] : message.t))).toEqual([
        [from, from, ["c"]],
        [from, to, []],
        "visible",
      ]);
      // Synced to the end of it, whatever the first ones say.
      const { sent: next } = await served(rulesOf({ tags: [own(cards)], comments: [] }), [READER], undefined, { from: to, protocol });
      expect(next[0].map(({ t }) => t)).toEqual(["delta"]);
    }
  });

  it("reads the rows it lists and no more", async () => {
    await object.inObject((state) =>
      state.storage.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO card_tags (card_id, tag) SELECT 'c', 't' || i FROM n"),
    );
    const read = async (tags) => {
      let before;
      const { counters } = await served(rulesOf({ tags, comments: [] }), [EDITOR], ({ commit, sync }) => {
        before = sync.counters.rowsRead;
        commit("cards", "UPDATE cards SET body = body || '.' WHERE id = 'a'");
      });
      return counters.rowsRead - before;
    };
    expect([await read([on(cards, "cardId")]), await read([cards])]).toEqual([2, 303]);
  });
});

describe("a list in parts", () => {
  const rules = rulesOf({ tags: [cards], comments: [] });
  const fill = (state) =>
    state.storage.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40) INSERT INTO card_tags (card_id, tag) SELECT 'a', 'tag-' || i FROM n");
  const write = ({ commit }) => commit("cards", "UPDATE cards SET body = body || '.' WHERE id = 'a'");
  const tags = (sent) => sent.filter((message) => message.t === "visible");

  it("fits each part to a message, and none is empty or left out", async () => {
    await object.inObject(fill);
    const { sent, counters } = await served(rules, [READER, EDITOR, EDITOR], write, { limits: { deltaSize: 400 } });
    const parts = tags(sent[0]);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.map(({ part }) => part)).toEqual(parts.map((_, index) => [index + 1, parts.length]));
    for (const { rows } of parts) {
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows).length).toBeLessThan(600);
    }
    expect(parts.flatMap(({ rows }) => rows)).toHaveLength(41);
    expect(new Set(parts.map(({ version }) => version)).size).toBe(1);
    // Read once for a whole role, and counted once a device.
    expect(sent[1]).toEqual(sent[2]);
    expect(counters.lists).toBe(3);
  });

  it("is one message when it fits one, and to a device of protocol 1 whatever its size", async () => {
    expect(tags((await served(rules, [READER], write)).sent[0])[0]).not.toHaveProperty("part");
    await object.inObject(fill);
    const [list, ...others] = tags((await served(rules, [READER], write, { protocol: 1, limits: { deltaSize: 400 } })).sent[0]);
    expect([list.rows.length, "part" in list, others]).toEqual([41, false, []]);
  });

  it("counts a part the socket didn't take as not sent, and stops only when the same one fails again", async () => {
    await object.inObject(fill);
    const { sent } = await served(
      rules,
      [READER],
      ({ commit, sockets: [ws], ask, sql }) => {
        const refuse = (at) => (ws.take = (message) => message.t !== "visible" || message.part[0] !== at);
        const from = syncState(sql).version;
        refuse(2);
        write({ commit });
        refuse(3);
        ask(ws, from);
        refuse(3);
        ask(ws, from);
      },
      { limits: { deltaSize: 400 } },
    );
    expect(sent[0].filter((message) => message.t === "error").map(({ error }) => error.code)).toEqual(["internal", "internal", "too_large"]);
  });
});

describe("the object's life", () => {
  it("is made once, and another after a wipe", async () => {
    const life = await object.inObject((state) => objectLife(state.storage.sql));
    expect(life).toMatch(/^[0-9a-f]{32}$/);
    const again = await object.inObject((state) => {
      reconcileTriggers(state.storage, cardsSync);
      const same = objectLife(state.storage.sql);
      state.storage.sql.exec("DELETE FROM _sync_meta");
      reconcileTriggers(state.storage, cardsSync);
      return [same, objectLife(state.storage.sql)];
    });
    expect(again[0]).toBe(life);
    expect(again[1]).not.toBe(life);
  });

  it("is told once to a synced device that doesn't know it, and never to one of protocol 1", async () => {
    const from = await object.version();
    await object.mutate("cards.add", { id: "d", body: "car", owner: READER });
    await object.mutate("cards.add", { id: "e", body: "bus", owner: READER });
    const life = await object.inObject((state) => objectLife(state.storage.sql));
    for (const [protocol, heard] of [
      [2, [life]],
      [1, []],
    ]) {
      const reader = await object.open(READER);
      reader.send({ t: "sync", protocol, schema: label("reader"), version: from, n: 1, life: null });
      const sent = await drain(reader);
      expect(sent.flatMap((message) => ("life" in message ? [message.life] : []))).toEqual(heard);
      await object.mutate("cards.update", { id: "d", archived: protocol === 2 });
      expect(await reader.next("delta")).not.toHaveProperty("life");
    }
  });

  it("refuses a write made in another, unless it has its receipt", async () => {
    const life = await object.inObject((state) => objectLife(state.storage.sql));
    const reader = await object.open(EDITOR);
    const send = async (id, of) => {
      reader.send({ t: "mut", id, method: "cards.add", args: { id: `card-${id}`, body: "x" }, now: Date.now(), life: of });
      for (;;) {
        const found = reader.messages.findIndex((message) => message.id === id);
        if (found >= 0) return reader.messages.splice(found, 1)[0];
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    expect(await send("other", "another")).toEqual({ t: "error", id: "other", error: { code: "conflict" } });
    expect((await send("same", life)).t).toBe("mutResult");
    expect((await send("unknown", undefined)).t).toBe("mutResult");
    // It ran here: its answer says so.
    await object.inObject((state) => recordReceipt(state.storage.sql, EDITOR, "ran", "done", 1, Date.now(), 60_000));
    expect(await send("ran", "another")).toMatchObject({ t: "mutResult", value: "done" });
    expect(await object.inObject((state) => [writeOfAnotherLife(state.storage.sql, "another"), writeOfAnotherLife(state.storage.sql, null)])).toEqual([true, false]);
  });
});

it("answers a scope with a refusal: an object isn't given in parts yet", async () => {
  const { sent } = await served(rulesOf({ tags: [], comments: [] }), [READER], ({ sockets: [ws], sync, ask, sql }) => {
    ask(ws, syncState(sql).version, { scopes: [{ scope: "month", args: "2026-12" }] });
    sync.receive(ws, { t: "follow", scope: "month", args: null });
  });
  expect(sent[0].filter((message) => message.t === "followed")).toEqual([
    { t: "followed", scope: "month", args: "2026-12", refused: "invalid_args", n: 1 },
    { t: "followed", scope: "month", args: null, refused: "invalid_args", n: 1 },
  ]);
});

describe("a snapshot in pages", () => {
  const get = async (userId, accept = `${SNAPSHOT_PAGES}, application/json`) =>
    SELF.fetch(`https://rowtide.test/live/cards/${object.name}/snapshot`, { headers: { authorization: `Bearer ${await tokenFor(userId)}`, accept } });

  /** The rows of a snapshot's lines, as one snapshot has them. */
  const joined = (lines) => {
    const tables = new Map();
    for (const { t, table, columns, ids, rows } of lines) {
      if (t !== "rows") continue;
      const known = tables.get(table) ?? { table, columns, ids: [], rows: [] };
      known.ids.push(...ids);
      known.rows.push(...rows);
      tables.set(table, known);
    }
    return [...tables.values()];
  };
  const sourceOf = (state, rules = cardsSync) => ({ db: drizzle(state.storage, { schema: cardsSchema }), sql: state.storage.sql, rules, build: drizzleSql });
  const pagesFor = (source, userId, limits) => ({
    caller: () => syncCallerFor(cardsSync, { db: source.db, caller: { userId, identity: userId }, objectName: "x" }),
    schemaVersion: () => schemaVersionOf(cardsDefinition),
    limits,
  });
  const addMany = (state, count) =>
    state.storage.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO cards (id, owner, body) SELECT printf('n%04d', i), ?, 'x' FROM n", count, READER);

  it("holds what a whole one does, as one JSON array with a line for each page", async () => {
    await object.inObject((state) => addMany(state, 1_200));
    for (const person of [EDITOR, READER]) {
      const whole = await (await get(person, "application/json")).json();
      const response = await get(person);
      expect([response.status, response.headers.get("content-type"), response.headers.get("cache-control")]).toEqual([200, "application/json", "no-store"]);
      const text = await response.text();
      const lines = JSON.parse(text);
      expect(text.split("\n")).toHaveLength(lines.length + 1);
      expect(lines[0]).toEqual({ t: "start", schema: whole.schema, version: whole.version, life: whole.life });
      expect(lines.at(-1)).toEqual({ t: "end", version: whole.version });
      expect(joined(lines)).toEqual(whole.tables.map((table) => (table.columns.length ? table : { ...table, ids: [], rows: [] })));
      expect(lines.filter(({ table }) => table === "cards").length).toBeGreaterThan(2);
    }
  });

  it("is refused as a whole one is", async () => {
    const response = await get("stranger");
    expect([response.status, await response.json()]).toEqual([403, { error: { code: "forbidden" } }]);
  });

  it("pages by key without missing or repeating a row, whatever is written in between", async () => {
    await object.inObject((state) => {
      addMany(state, 40);
      const source = sourceOf(state);
      const { sql } = state.storage;
      const write = (text) => state.storage.transactionSync(() => (raiseVersion(sql, Date.now()), sql.exec(text)));
      const from = syncState(sql).version;
      const lines = [];
      const between = [
        // Behind where it is, ahead of it, and what it has sent already.
        () => write(`INSERT INTO cards (id, owner, body) VALUES ('n0000', '${READER}', 'new'), ('n0099', '${READER}', 'new')`),
        () => write("DELETE FROM cards WHERE id IN ('n0002', 'n0039')"),
        () => write(`UPDATE cards SET owner = '${OTHER}' WHERE id IN ('n0003', 'n0038')`),
        () => void pruneChanges(state.storage, Date.now() + 60_000, 0),
      ];
      for (const line of snapshotLines(source, pagesFor(source, READER, { rows: 5 }))) {
        lines.push(line);
        if (line.table === "cards") between.shift()?.();
      }
      expect(between).toEqual([]);
      expect([lines[0].version, lines.at(-1)]).toEqual([from, { t: "end", version: syncState(sql).version }]);
      const { ids } = joined(lines)[0];
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual([...ids].sort());
      // Nothing it leaves out was there throughout.
      const { ids: now } = readSnapshot(source, pagesFor(source, READER).caller(), () => "v").tables[0];
      expect(now.filter((id) => !ids.includes(id))).toEqual(["n0000"]);
      expect(ids.filter((id) => !now.includes(id))).toEqual(["n0002", "n0003"]);
    });
  });

  it("goes on after keys of several columns, nulls among them", async () => {
    await object.inObject((state) => {
      const { sql } = state.storage;
      sql.exec("CREATE TABLE loose (a TEXT, b INTEGER, body TEXT, PRIMARY KEY (a, b))");
      const values = [null, "", "x", "y"].flatMap((a) => [null, null, 1, 2, 10].map((b) => [a, b]));
      for (const [a, b] of values) sql.exec("INSERT INTO loose (a, b, body) VALUES (?, ?, 'z')", a, b);
      const rule = { name: "loose", key: ["a", "b"], roles: new Map([["reader", { rows: all, columns: ["a", "b", "body"], scoped: false, masked: new Map() }]]), scope: null, history: null };
      const source = sourceOf(state, { tables: new Map([["loose", rule]]) });
      const found = [];
      let after = null;
      do {
        const { rows, next } = visiblePage(source, { role: "reader" }, "loose", after, 2);
        found.push(...rows.map(([a, b]) => JSON.stringify([a, b])));
        after = next;
      } while (after);
      // Two rows of one key, which only null allows, stay together or the second is lost: a table's key shouldn't hold null.
      expect(new Set(found)).toEqual(new Set(values.map((each) => JSON.stringify(each))));
    });
  });

  it.each([
    ["the person's role changed", ({ sql }) => sql.exec("UPDATE members SET role = 'editor' WHERE identity = ?", READER), "conflict"],
    ["they lost it", ({ sql }) => sql.exec("DELETE FROM members WHERE identity = ?", READER), "forbidden"],
    ["the object started over", ({ sql }) => sql.exec("UPDATE _sync_meta SET value = 'new' WHERE key = 'life'"), "conflict"],
    ["the object is at an earlier version", ({ sql }) => sql.exec("UPDATE _sync_version SET v = 1"), "conflict"],
  ])("ends without a further row when %s", async (_, change, code) => {
    await object.inObject((state) => {
      addMany(state, 20);
      const source = sourceOf(state);
      const lines = snapshotLines(source, pagesFor(source, READER, { rows: 5 }));
      expect([lines.next().value.t, lines.next().value.t]).toEqual(["start", "rows"]);
      change(state.storage);
      expect([...lines]).toEqual([{ t: "error", error: { code } }]);
    });
  });

  it("reads a page when the reader has taken the one before, reports one that fails, and reads no more once let go", async () => {
    await object.inObject(async (state) => {
      addMany(state, 200);
      const source = sourceOf(state);
      const { db } = source;
      let reads = 0;
      let broken = false;
      source.db = new Proxy(db, {
        get: (target, name) =>
          name === "values"
            ? (query) => {
                reads++;
                if (broken) throw new Error("a broken rule");
                return target.values(query);
              }
            : target[name],
      });
      const reports = [];
      const open = () => snapshotStream(source, { ...pagesFor({ db }, READER, { rows: 5 }), report: (error) => reports.push(error.message) }).getReader();
      const text = async (reader) => new TextDecoder().decode((await reader.read()).value);
      const reader = open();
      expect(await text(reader)).toMatch(/^\[\{"t":"start"/);
      await text(reader);
      expect(reads).toBeLessThan(5);
      broken = true;
      let rest = "";
      for (;;) {
        const next = await text(reader);
        if (!next) break;
        rest += next;
      }
      expect(rest).toMatch(/\n,\{"t":"error","error":\{"code":"internal"\}\}\n\]$/);
      expect(reports).toEqual(["a broken rule"]);

      broken = false;
      const left = open();
      await text(left);
      await left.cancel();
      const before = reads;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).toBe(before);
    });
  });

  it("lets the object answer others between two pages", async () => {
    await object.inObject((state) => addMany(state, 30_000));
    const response = await get(READER);
    const reader = response.body.getReader();
    await reader.read();
    const added = value(await call(object.name, EDITOR, "comments.add", { cardId: "a", body: "in between" }));
    expect(added).toBeDefined();
    let text = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      text += decoder.decode(chunk, { stream: true });
    }
    const end = JSON.parse(text.trimEnd().split("\n").at(-2).slice(1));
    expect(end).toEqual({ t: "end", version: await object.version() });
  });
});
