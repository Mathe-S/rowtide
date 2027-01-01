import { createSyncTables, MAX_CATCH_UP_ROWS, MAX_DELTA_ROWS, pruneChanges, raiseVersion, ranges, reconcileTriggers, restartVersions, SocketSync, split, syncState } from "@rowtide/sync/cloudflare";
import { changedScopes } from "../../src/cloudflare/change-log.ts";
import { all, checksumOf, notSent, own, SYNC_PROTOCOL, syncReplicaSchema } from "@rowtide/sync/core";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSync, drizzleSql, schemaVersionOf, syncCallerFor, visibility, wireError } from "../../src/drizzle/index.ts";
import { cardComments, cards, cardsDefinition, cardsSchema, cardsSync, cardTags, members } from "./definitions.mjs";
import { drain, EDITOR, label, OTHER, READER, serving, tableOf, testObject } from "./support.mjs";

/**
 * Replicas over the live socket (`SocketSync`), in the kit's object on
 * the test-only cards rules: `sync`, catching up, the deltas after each
 * commit, removals, `rows`, and what a socket's sync work does when it fails.
 */

const object = testObject("sync-socket");
const { open, synced, version } = object;
const mutate = (...args) => object.mutate(...args);

beforeEach(async () => {
  object.next();
  await object.setMember(EDITOR, "editor");
  await object.setMember(READER, "reader");
  await object.setMember(OTHER, "reader");
  await mutate("cards.add", { id: "a", body: "dog", owner: READER, hint: "canine", tags: ["pet"] });
  await mutate("cards.add", { id: "c", body: "house", owner: OTHER, tags: ["home"] });
  await mutate("comments.add", { cardId: "a", body: "good" });
});

afterEach(() => {
  object.closeAll();
  vi.restoreAllMocks();
});

/** A new `SocketSync` over the object's own state, as after it slept or was deployed with other `rules`. */
function wokenSync(state, rules = cardsSync, host = {}) {
  const db = drizzle(state.storage, { schema: cardsSchema });
  return new SocketSync({
    ctx: state,
    source: { db, sql: state.storage.sql, rules, build: drizzleSql },
    schemaVersion: () => schemaVersionOf(cardsDefinition),
    kind: "cards",
    objectName: () => object.name,
    callerOf: (caller) => syncCallerFor(rules, { db, caller, objectName: object.name }),
    isExpired: () => false,
    closeExpired: () => undefined,
    wireError,
    report: (error) => {
      throw error;
    },
    ...host,
  });
}

/** Sockets a test writes the limits of: `take` says whether one takes a message. */
function fakeSockets(...callers) {
  return callers.map((userId, index) => {
    const ws = {
      sent: [],
      closed: null,
      readyState: 1,
      take: () => true,
      attachment: { socketId: `fake-${index}`, caller: { userId, identity: userId, exp: Date.now() }, path: "/live/cards/x" },
      send(text) {
        const message = JSON.parse(text);
        if (!ws.take(message)) throw new Error("too large");
        // Written out in parts, it must be what JSON.stringify writes.
        expect(JSON.stringify(message)).toBe(text);
        ws.sent.push(message);
      },
      close: (code) => void (ws.closed = code),
      serializeAttachment: (value) => void (ws.attachment = structuredClone(value)),
      deserializeAttachment: () => structuredClone(ws.attachment),
    };
    return ws;
  });
}
const over = (sockets) => ({ ctx: { getWebSockets: (id) => sockets.filter((ws) => id === undefined || ws.attachment.socketId === id) } });
const commit = (state, sync, table, statement, ...bindings) => {
  const at = state.storage.transactionSync(() => {
    const raised = raiseVersion(state.storage.sql, Date.now());
    state.storage.sql.exec(statement, ...bindings);
    return raised;
  });
  sync.afterCommit(new Map([[table, { table }]]), at, [table]);
  return at;
};

describe("sync", () => {
  it("points a device without a replica to the snapshot beside its socket, labelled with its role", async () => {
    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 1, schema: "anything", version: null });
    expect(await editor.next("snapshot")).toEqual({ t: "snapshot", path: `/live/cards/${object.name}/snapshot`, schema: label("editor") });
    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: "anything", version: null });
    expect((await reader.next("snapshot")).schema).toBe(label("reader"));
    expect(label("reader")).not.toBe(label("editor"));
    // A socket pointed to its snapshot gets no deltas until it syncs with a version.
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    expect(await drain(reader)).toEqual([]);
  });

  it("points a replica of another schema, another role or a wiped object to the snapshot", async () => {
    const reader = await open(READER);
    const at = await version();
    for (const [schema, held] of [
      ["0.0000000000000000:reader", at],
      [label("editor"), at],
      [label("reader"), at + 10],
    ]) {
      reader.send({ t: "sync", protocol: 1, schema, version: held });
      expect(await reader.next("snapshot")).toMatchObject({ schema: label("reader") });
    }
    expect(await drain(reader)).toEqual([]);
  });

  it("asks older code to reload and newer code to wait", async () => {
    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 0, schema: label("editor"), version: 0 });
    expect(await editor.next("reload")).toEqual({ t: "reload" });
    editor.send({ t: "sync", protocol: SYNC_PROTOCOL + 1, schema: label("editor"), version: 0 });
    expect((await editor.next("error")).error.code).toBe("unavailable");
    expect(await drain(editor)).toEqual([]);
  });

  it("refuses a caller with no role, who gets nothing after", async () => {
    const stranger = await open("stranger");
    stranger.send({ t: "sync", protocol: 1, schema: label("reader"), version: null });
    expect(await stranger.next("error")).toEqual({ t: "error", error: { code: "forbidden" } });
    await mutate("cards.add", { id: "d", body: "car", owner: "stranger" });
    expect(await drain(stranger)).toEqual([]);
  });
});

describe("catching up", () => {
  it("sends each role the deltas since its replica, with that role's rows and columns", async () => {
    const from = await version();
    await mutate("cards.add", { id: "d", body: "car", owner: READER, hint: "vehicle" });
    await mutate("cards.add", { id: "e", body: "sun", owner: OTHER });
    await mutate("comments.add", { cardId: "d", body: "fine" });
    await mutate("cards.remove", { id: "a" });
    const to = await version();

    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: from });
    const readerDelta = await reader.next("delta");
    expect(readerDelta).toMatchObject({ from, to, applied: [] });
    expect(tableOf(readerDelta, "cards")).toEqual({
      table: "cards",
      upsert: { columns: ["id", "owner", "body", "archived"], ids: ["d"], rows: [["d", READER, "car", 0]] },
      // a was the reader's and is gone; e, another reader's, isn't named.
      remove: ["a"],
    });
    // a's tags went with it, by cascade; the tags rule has no scope, so they aren't named either.
    expect(tableOf(readerDelta, "card_tags")).toBeUndefined();
    // No entry for comments: nothing of them, not even IDs.
    expect(tableOf(readerDelta, "card_comments")).toBeUndefined();
    // card_tags is reconciled by visible IDs, once.
    const tags = (await drain(reader)).filter((message) => message.t === "visible");
    expect(tags.map((message) => [message.table, message.version, message.rows.map(([id]) => id)])).toEqual([["card_tags", to, []]]);

    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    const editorDelta = await editor.next("delta");
    expect(tableOf(editorDelta, "cards")?.upsert).toEqual({
      columns: ["id", "owner", "body", "hint", "archived"],
      ids: ["d", "e"],
      rows: [
        ["d", READER, "car", "vehicle", 0],
        ["e", OTHER, "sun", null, 0],
      ],
    });
    // Comment 1 lost its card (set null) and comes again; 2 is new.
    expect(tableOf(editorDelta, "card_comments")?.upsert.rows).toEqual([
      [1, null, "good"],
      [2, "d", "fine"],
    ]);
    expect(tableOf(editorDelta, "card_comments")?.remove).toEqual([]);
  });

  it("lists the person's own mutations committed in the range as applied", async () => {
    const from = await version();
    await mutate("cards.add", { id: "d", body: "car" }, "editor-write-1");
    expect(await object.call(READER, "cards.add", { id: "s", body: "shoe" }, "reader-write-1")).toMatchObject({ ok: true });
    // A write recorded without a version is never listed: receipts.workers.mjs, as the kit's object versions every write.

    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: from });
    expect((await reader.next("delta")).applied).toEqual(["reader-write-1"]);
    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    expect((await editor.next("delta")).applied).toEqual(["editor-write-1"]);
  });

  it("reconciles by visible IDs once the log no longer reaches the replica", async () => {
    const from = await version();
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    await object.inObject((state) => pruneChanges(state.storage, Date.now() + 8 * 24 * 60 * 60_000, cardsSync.catchUpWindowMs));
    const at = await version();

    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: from });
    const messages = await drain(reader);
    expect(messages.map((message) => message.t)).toEqual(["visible", "visible", "delta"]);
    expect(messages).toEqual([
      {
        t: "visible",
        version: at,
        table: "cards",
        rows: [
          ["a", at],
          ["d", at],
        ],
      },
      { t: "visible", version: at, table: "card_tags", rows: [['["a","pet"]', at]] },
      // That was all, for a device that has nothing to ask for.
      { t: "delta", from: at, to: at, tables: [], applied: [] },
    ]);
    // Then deltas, as for any synced socket.
    await mutate("cards.update", { id: "d", archived: true });
    expect(tableOf(await reader.next("delta"), "cards")?.remove).toEqual(["d"]);
  });

  it("reconciles by visible IDs when the replica is too far behind to replay", async () => {
    await object.inObject((state) =>
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO _changes (version, tbl, row_id, deleted, at) SELECT 1, 'cards', 'gone' || i, 1, 0 FROM n`,
        MAX_CATCH_UP_ROWS,
      ),
    );
    // The log reaches the replica; there is only too much in it.
    await object.inObject((state) => state.storage.sql.exec("UPDATE _sync_version SET pruned = 0"));
    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 1, schema: label("editor"), version: 0 });
    const messages = await drain(editor);
    expect(messages.map((message) => (message.t === "visible" ? message.table : message.t))).toEqual(["cards", "card_tags", "card_comments", "delta"]);
  });

  it("moves the version with its last delta alone, so that a device that loses the lists after it asks for it all again", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(READER);
      const sync = wokenSync(state, cardsSync, { ...over([ws]), limits: { deltaRows: 1 } });
      const from = syncState(state.storage.sql).version;
      commit(state, sync, "cards", "UPDATE cards SET owner = ? WHERE id = 'c'", READER);
      // Another table last: a device that had moved on past the first would never hear of the card's tags.
      const to = commit(state, sync, "card_comments", "INSERT INTO card_comments (card_id, body) VALUES ('c', 'x')");
      expect(ws.sent).toEqual([]);
      sync.receive(ws, { t: "sync", protocol: 1, schema: label("reader"), version: from });
      expect(ws.sent.map((message) => (message.t === "delta" ? [message.from, message.to, message.tables.flatMap(({ upsert }) => upsert.ids)] : [message.t, message.table]))).toEqual([
        [from, from, ["c"]],
        [from, to, []],
        ["visible", "card_tags"],
      ]);
      expect(ws.attachment.sync).toMatchObject({ v: to });
    });
  });

  it("sends each row once when a few were written very often", async () => {
    const from = await version();
    await object.inObject((state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE _sync_version SET v = v + 1");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO _changes (version, tbl, row_id, deleted, at) SELECT ? + i, 'cards', CASE i % 2 WHEN 0 THEN 'a' ELSE 'c' END, 0, 0 FROM n`,
        MAX_CATCH_UP_ROWS + 10,
        from,
      );
      sql.exec("UPDATE _sync_version SET v = ?", from + MAX_CATCH_UP_ROWS + 10);
    });
    const editor = await open(EDITOR);
    editor.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    // A list of the tags may follow: their rule depends on a table without a log.
    const messages = (await drain(editor)).filter((message) => message.t === "delta");
    expect(messages.map(({ t, from: start, to }) => [t, start, to])).toEqual([["delta", from, from + MAX_CATCH_UP_ROWS + 10]]);
    expect(messages[0].tables.map((change) => [change.table, change.upsert.ids])).toEqual([["cards", ["a", "c"]]]);
  });

  it("splits a change by its size, with one very large row on its own", async () => {
    const editor = await synced(EDITOR, "editor");
    const body = (size) => "x".repeat(size);
    await object.inObject((state) => {
      const sync = new Map([
        ["s1", 100_000],
        ["s2", 100_000],
        ["s3", 100_000],
        ["s4", 600_000],
        ["s5", 10],
      ]);
      state.storage.transactionSync(() => {
        raiseVersion(state.storage.sql, Date.now());
        for (const [id, size] of sync) state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES (?, ?, ?)", id, READER, body(size));
      });
    });
    const at = await version();
    await mutate("comments.add", { cardId: "a", body: "next" });
    const deltas = (await drain(editor)).filter((message) => message.t === "delta");
    const rows = deltas.map((delta) => delta.tables.flatMap((change) => change.upsert.ids).filter((id) => id.startsWith("s")));
    expect(rows.filter((ids) => ids.length)).toEqual([["s1", "s2"], ["s3"], ["s4"], ["s5"]]);
    // The version moves with the first; the device trusts it once a later commit follows.
    expect(deltas.at(-1).to).toBe(at + 1);
  });

  it("splits a large change into deltas of bounded size", async () => {
    const editor = await synced(EDITOR, "editor");
    const from = await version();
    const tags = Array.from({ length: MAX_DELTA_ROWS + 100 }, (_, index) => `t${index}`);
    editor.send({ t: "mut", id: "big", method: "cards.add", args: { id: "big", body: "large", tags } });
    expect(await editor.next("mutResult", "big")).toEqual({ t: "mutResult", id: "big", value: null, version: from + 1 });
    const deltas = (await drain(editor)).filter((message) => message.t === "delta");
    expect(deltas.map(({ from: start, to, applied }) => [start, to, applied])).toEqual([
      [from, from + 1, []],
      [from + 1, from + 1, ["big"]],
    ]);
    const rows = deltas.flatMap((delta) => delta.tables.flatMap((change) => change.upsert.ids));
    expect(rows).toHaveLength(MAX_DELTA_ROWS + 101);
    expect(deltas.map((delta) => delta.tables.reduce((total, change) => total + change.upsert.ids.length + change.remove.length, 0))).toEqual([
      MAX_DELTA_ROWS,
      101,
    ]);
  });
});

describe("a message a socket doesn't take", () => {
  const setup = (state, ws, reported) => {
    const sync = wokenSync(state, cardsSync, { ...over([ws]), report: (error, phase) => reported.push([phase, error]) });
    const at = syncState(state.storage.sql).version;
    sync.receive(ws, { t: "sync", protocol: 1, schema: label("editor"), version: at, n: 1 });
    expect(ws.sent.splice(0)).toMatchObject([{ t: "delta", from: at, to: at }]);
    return { sync, at };
  };
  const large = (message) => message.t !== "delta" || !JSON.stringify(message).includes("LARGE");

  it("isn't counted as sent: the device asks again from what it has", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(EDITOR);
      const reported = [];
      const { sync, at } = setup(state, ws, reported);
      ws.take = large;
      commit(state, sync, "cards", "UPDATE cards SET body = 'LARGE' WHERE id = 'a'");
      expect(ws.sent.splice(0)).toEqual([{ t: "error", error: { code: "internal" } }]);
      expect(reported.map(([phase]) => phase)).toEqual(["sync.delta"]);
      // It names the table and the size, not the row.
      expect(reported[0][1].message).toMatch(/^A delta of \d+ characters of cards couldn't be sent: too large$/);
      expect(ws.attachment.sync).toBeNull();
      // No deltas meanwhile: one would move the device past the row it lacks.
      commit(state, sync, "cards", "UPDATE cards SET body = 'later' WHERE id = 'c'");
      expect(ws.sent).toEqual([]);
      ws.take = () => true;
      sync.receive(ws, { t: "sync", protocol: 1, schema: label("editor"), version: at, n: 2 });
      expect(ws.sent.flatMap((message) => (message.tables ?? []).flatMap((change) => change.upsert.ids))).toEqual(["a", "c"]);
      expect(ws.attachment).not.toHaveProperty("unsent");
    });
  });

  it("stops the replica with a reason when the same row fails again", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(EDITOR);
      const reported = [];
      const { sync, at } = setup(state, ws, reported);
      ws.take = large;
      commit(state, sync, "cards", "UPDATE cards SET body = 'LARGE' WHERE id = 'a'");
      sync.receive(ws, { t: "sync", protocol: 1, schema: label("editor"), version: at, n: 2 });
      expect(ws.sent).toEqual([
        { t: "error", error: { code: "internal" } },
        { t: "error", error: { code: "too_large" } },
      ]);
      expect(sync.counters.unsent).toBe(2);
    });
  });

  it("does so for a row the device asked for, whatever got through in between, and forgets it once the row does", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(EDITOR);
      const { sync, at } = setup(state, ws, []);
      ws.take = large;
      state.storage.sql.exec("UPDATE cards SET body = 'LARGE' WHERE id = 'a'");
      const round = () => {
        sync.receive(ws, { t: "sync", protocol: 1, schema: label("editor"), version: at, n: 2 });
        ws.sent.length = 0;
        sync.receive(ws, { t: "rows", table: "cards", ids: ["a"] });
        return ws.sent.map((message) => message.error?.code ?? message.t);
      };
      const lists = () => {
        // As after a log that was pruned: every table's list goes first, and gets through.
        state.storage.sql.exec("DELETE FROM _changes");
      };
      lists();
      expect(round()).toEqual(["internal"]);
      ws.take = () => true;
      expect(round()).toEqual(["delta"]);
      expect(ws.attachment).not.toHaveProperty("unsent");
      ws.take = large;
      expect([round(), round()]).toEqual([["internal"], ["too_large"]]);
    });
  });

  it("reads as little for a commit however many receipts are kept, and little more for each socket", async () => {
    const readFor = async (sockets) => {
      const open = [];
      for (let at = 0; at < sockets; at++) open.push(await object.synced(EDITOR, "editor"));
      const read = await object.inObject((state) => {
        const { sql } = state.storage;
        const exec = sql.exec.bind(sql);
        const cursors = [];
        sql.exec = (...args) => {
          cursors.push(exec(...args));
          return cursors.at(-1);
        };
        return { exec, cursors };
      });
      await object.mutate("comments.add", { cardId: "a", body: "x" }, `w-read-${sockets}`);
      const total = await object.inObject((state) => {
        delete state.storage.sql.exec;
        return read.cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
      });
      for (const socket of open) {
        expect((await socket.next("delta")).applied).toEqual([`w-read-${sockets}`]);
        socket.close();
      }
      return total;
    };
    // Many of them of this very minute.
    for (let at = 0; at < 200; at++) await object.mutate("notes.add", { body: "x" });
    await object.mutate("comments.add", { cardId: "a", body: "x" });
    const one = await readFor(1);
    const five = await readFor(5);
    expect(one).toBeLessThan(60);
    expect(five - one).toBeLessThan(80);
  });

  it("closes a socket that takes nothing at all, and reports nothing for one that closed", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(EDITOR);
      const reported = [];
      const { sync } = setup(state, ws, reported);
      ws.take = () => false;
      ws.readyState = 3;
      commit(state, sync, "cards", "UPDATE cards SET body = 'one' WHERE id = 'a'");
      expect([reported, ws.closed]).toEqual([[], null]);
      ws.readyState = 1;
      commit(state, sync, "cards", "UPDATE cards SET body = 'two' WHERE id = 'a'");
      expect([reported.length, ws.closed]).toEqual([1, 1011]);
    });
  });
});

describe("rows a whole role sees", () => {
  it("are read once for all its sockets, and per person under a condition, a mask, a scope or history", async () => {
    await object.inObject((state) => {
      const roles = { roles: ["editor", "reader"], roleOf: cardsSync.roleOf };
      const none = notSent("not in this test");
      const rulesOf = (rule) => defineSync(cardsSchema, { ...roles, tables: { members: notSent("roles"), cards: rule, cardTags: none, cardComments: none, notes: none } });
      const reads = (rule) => {
        const sockets = fakeSockets(EDITOR, EDITOR, EDITOR);
        const rules = rulesOf(rule);
        const sync = wokenSync(state, rules, over(sockets));
        const at = syncState(state.storage.sql).version;
        for (const ws of sockets) sync.receive(ws, { t: "sync", protocol: 1, schema: label("editor"), version: at });
        const before = sync.counters.rowsRead;
        commit(state, sync, "cards", "UPDATE cards SET body = body || '.' WHERE id = 'a'");
        for (const ws of sockets) expect(ws.sent.at(-1).tables[0].upsert.ids).toEqual(["a"]);
        expect(new Set(sockets.map((ws) => JSON.stringify(ws.sent.at(-1)))).size).toBe(1);
        return sync.counters.rowsRead - before;
      };
      expect(reads(visibility(cards, { roles: { editor: { rows: all } } }))).toBe(1);
      expect(reads(visibility(cards, { roles: { editor: { rows: () => eq(cards.archived, false) } } }))).toBe(3);
      expect(reads(visibility(cards, { roles: { editor: { rows: all, masked: { hint: sql`'-'` } } } }))).toBe(3);
      expect(reads(visibility(cards, { roles: { editor: { rows: all } }, history: () => eq(cards.archived, true) }))).toBe(3);
    });
  });

  it("aren't shared between roles", async () => {
    const editor = await synced(EDITOR, "editor");
    const reader = await synced(READER, "reader");
    await mutate("comments.add", { cardId: "a", body: "for editors" });
    expect(JSON.stringify(await drain(editor))).toContain("for editors");
    expect(JSON.stringify(await drain(reader))).not.toContain("for editors");
  });
});

describe("checksums", () => {
  it("are offered to the share of devices the host names, and answered once with what the role may hold", async () => {
    await object.inObject((state) => {
      const [ws, unasked] = fakeSockets(READER, READER);
      const values = [0.1, 0.9];
      const sync = wokenSync(state, cardsSync, { ...over([ws, unasked]), checks: 0.5, random: () => values.shift() });
      const at = syncState(state.storage.sql).version;
      for (const socket of [ws, unasked]) sync.receive(socket, { t: "sync", protocol: 1, schema: label("reader"), version: at, n: 4 });
      expect(ws.sent.map((message) => [message.t, message.n])).toEqual([
        ["delta", 4],
        ["checks", 4],
      ]);
      // Not offered, not answered: it reads every row the person may see.
      sync.receive(unasked, { t: "check" });
      expect(unasked.sent.map((message) => message.t)).toEqual(["delta"]);
      ws.sent.length = 0;
      sync.receive(ws, { t: "check" });
      sync.receive(ws, { t: "check" });
      expect(ws.sent).toHaveLength(1);
      const [check] = ws.sent;
      expect(check).toMatchObject({ t: "check", version: at, n: 4 });
      // The reader's own card without the editors' hint, and no table they may not see.
      const row = state.storage.sql.exec("SELECT id, owner, body, archived FROM cards WHERE id = 'a'").one();
      expect(check.tables.find(({ table }) => table === "cards")).toEqual({ table: "cards", columns: Object.keys(row), ...checksumOf(["a"], [Object.values(row)]) });
      expect(check.tables.map(({ table, count }) => [table, count])).toEqual([
        ["cards", 1],
        ["card_tags", 1],
      ]);
    });
  });

  it("are off unless the host turns them on", async () => {
    await object.inObject((state) => {
      const [ws] = fakeSockets(READER);
      const sync = wokenSync(state, cardsSync, over([ws]));
      sync.receive(ws, { t: "sync", protocol: 1, schema: label("reader"), version: syncState(state.storage.sql).version });
      expect(ws.sent.map((message) => message.t)).toEqual(["delta"]);
    });
  });
});

describe("after each commit", () => {
  it("sends each synced socket its role's delta before the writer's reply, and nothing to other sockets", async () => {
    const editor = await synced(EDITOR, "editor");
    const reader = await synced(READER, "reader");
    const other = await synced(OTHER, "reader");
    const plain = await open(EDITOR);
    const from = await version();

    editor.send({ t: "mut", id: "t1", method: "cards.add", args: { id: "d", body: "car", owner: READER, hint: "vehicle" } });
    const editorMessages = await drain(editor);
    // The delta comes before the reply, so the device has its write when the promise resolves.
    expect(editorMessages.map((message) => message.t)).toEqual(["delta", "visible", "mutResult"]);
    const editorDelta = editorMessages[0];
    expect(editorDelta).toMatchObject({ from, to: from + 1, applied: ["t1"] });
    expect(tableOf(editorDelta, "cards")?.upsert.rows).toEqual([["d", READER, "car", "vehicle", 0]]);

    const readerDelta = await reader.next("delta");
    expect(readerDelta).toMatchObject({ from, to: from + 1, applied: [] });
    expect(tableOf(readerDelta, "cards")?.upsert.rows).toEqual([["d", READER, "car", 0]]);
    // Another reader's replica never holds d, and never hears of it: only that `cards` changed.
    expect(await other.next("delta")).toEqual({ t: "delta", from, to: from + 1, tables: [], applied: [], changed: ["cards"] });
    expect(await drain(plain)).toEqual([]);

    // A comment: the editor's replica gets it; a reader's replica only moves its version.
    await mutate("comments.add", { cardId: "d", body: "fine" });
    expect(tableOf(await editor.next("delta"), "card_comments")?.upsert.ids).toEqual(["2"]);
    expect(await reader.next("delta")).toEqual({ t: "delta", from: from + 1, to: from + 2, tables: [], applied: [], changed: ["card_comments"] });
  });

  it("moves a row into and out of a reader's replica as the rule's condition changes", async () => {
    const reader = await synced(READER, "reader");
    await mutate("cards.update", { id: "c", owner: READER });
    const given = await reader.next("delta");
    expect(tableOf(given, "cards")?.upsert.ids).toEqual(["c"]);
    // card_tags depends on cards: the tags of c are now the reader's too.
    const tags = await reader.next("visible");
    expect(tags.rows.map(([id]) => id)).toEqual(['["a","pet"]', '["c","home"]']);

    // Archived cards are history: c leaves the replica, its tags stay (their rule doesn't read archived).
    await mutate("cards.update", { id: "c", archived: true });
    expect(tableOf(await reader.next("delta"), "cards")).toMatchObject({ upsert: { ids: [] }, remove: ["c"] });
    expect((await reader.next("visible")).rows.map(([id]) => id)).toEqual(['["a","pet"]', '["c","home"]']);

    // Given back: c and its tags leave.
    await mutate("cards.update", { id: "c", owner: OTHER });
    expect(tableOf(await reader.next("delta"), "cards")?.remove).toEqual(["c"]);
    expect((await reader.next("visible")).rows.map(([id]) => id)).toEqual(['["a","pet"]']);
  });

  it("replaces the replica after a role change and refuses it once the role is gone", async () => {
    const reader = await synced(READER, "reader");
    const other = await synced(OTHER, "reader");
    // Memberships have no rule and no change log; the role is checked again at every commit.
    await object.setMember(READER, "editor");
    expect(await reader.next("snapshot")).toEqual({ t: "snapshot", path: `/live/cards/${object.name}/snapshot`, schema: label("editor") });
    // The other replica keeps its role and hears only that `members` changed.
    expect(await other.next("delta")).toMatchObject({ tables: [], applied: [], changed: ["members"] });
    await object.setMember(OTHER, null);
    expect(await other.next("error")).toEqual({ t: "error", error: { code: "forbidden" } });
    await mutate("cards.add", { id: "d", body: "car", owner: OTHER });
    expect(await drain(reader)).toEqual([]);
    expect(await drain(other)).toEqual([]);
    // Coming back with the old role's replica: a snapshot again.
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: await version() });
    expect((await reader.next("snapshot")).schema).toBe(label("editor"));
  });

  it("keeps sending deltas after the object hibernates", async () => {
    const reader = await synced(READER, "reader");
    const from = await version();
    // This pool can't evict an object. A new SocketSync over the object's own
    // state stands for the woken object: it knows only the sockets' attachments and SQLite.
    await object.inObject((state) => {
      const { sql } = state.storage;
      const woken = wokenSync(state);
      const committed = state.storage.transactionSync(() => {
        const raised = raiseVersion(sql, Date.now());
        sql.exec("INSERT INTO cards (id, owner, body) VALUES ('d', ?, 'car')", READER);
        return raised;
      });
      woken.afterCommit(new Map([["cards", { table: "cards" }]]), committed, ["cards"]);
    });
    const delta = await reader.next("delta");
    expect(delta).toMatchObject({ from, to: from + 1 });
    expect(tableOf(delta, "cards")?.upsert.ids).toEqual(["d"]);
    reader.send({ t: "rows", table: "cards", ids: ["a"] });
    expect((await reader.next("delta")).tables[0].upsert.ids).toEqual(["a"]);
  });
});

describe("removals", () => {
  /** Everything a socket received, as the wire carried it. */
  const raw = async (socket) => JSON.stringify(await drain(socket));

  it("never tell a reader of another reader's card, created, changed, moved or deleted, live or on catch-up", async () => {
    const from = await version();
    const reader = await synced(READER, "reader");
    const other = await synced(OTHER, "reader");
    await mutate("cards.add", { id: "secret1", body: "x", owner: OTHER, tags: ["hidden"] });
    await mutate("cards.update", { id: "secret1", archived: true });
    await mutate("cards.update", { id: "secret1", archived: false });
    await mutate("cards.retag", { id: "secret1", tags: ["hidden2"] });
    await mutate("cards.rename", { from: "secret1", to: "secret2" });
    await mutate("cards.remove", { id: "secret2" });
    other.send({ t: "mut", id: "secret-write", method: "cards.add", args: { id: "secret3", body: "y" } });
    expect((await other.next("mutResult", "secret-write")).value).toBeNull();
    await mutate("cards.update", { id: "c", archived: true });

    const live = await raw(reader);
    expect(live).not.toMatch(/secret|hidden|home|"c"/);
    // Each commit still moves the replica's version, and the tags are reconciled by the reader's own visible IDs.
    expect(live).toContain('"t":"delta"');
    expect(live).toContain('"rows":[["[\\"a\\",\\"pet\\"]"');
    // The other reader hears of their own card leaving.
    expect(await raw(other)).toContain('"remove":["c"]');

    const late = await open(READER);
    late.send({ t: "sync", protocol: 1, schema: label("reader"), version: from });
    const caughtUp = await raw(late);
    expect(caughtUp).not.toMatch(/secret|hidden|home|"c"/);
    expect(caughtUp).toContain('"t":"visible"');
  });

  it("tell the owner when their row leaves, and give a moved row to its new owner", async () => {
    const from = await version();
    const reader = await synced(READER, "reader");
    const other = await synced(OTHER, "reader");
    const editor = await synced(EDITOR, "editor");

    // Moved from the reader to the other reader.
    await mutate("cards.update", { id: "a", owner: OTHER });
    expect(tableOf(await reader.next("delta"), "cards")).toMatchObject({ upsert: { ids: [] }, remove: ["a"] });
    expect(tableOf(await other.next("delta"), "cards")).toMatchObject({ upsert: { ids: ["a"] }, remove: [] });
    expect(tableOf(await editor.next("delta"), "cards")?.upsert.ids).toEqual(["a"]);

    // A condition (history): the owner's replica drops it; the editor's too, since it sees the whole table.
    await mutate("cards.update", { id: "c", archived: true });
    expect(tableOf(await other.next("delta"), "cards")?.remove).toEqual(["c"]);
    expect(tableOf(await editor.next("delta"), "cards")?.remove).toEqual(["c"]);
    expect(tableOf(await reader.next("delta"), "cards")).toBeUndefined();

    // Deleted: the owner and the editor hear; the former owner, who no longer holds it, doesn't.
    await mutate("cards.remove", { id: "a" });
    expect(tableOf(await other.next("delta"), "cards")?.remove).toEqual(["a"]);
    expect(tableOf(await editor.next("delta"), "cards")?.remove).toEqual(["a"]);
    expect(tableOf(await reader.next("delta"), "cards")).toBeUndefined();

    // On catch-up from before the move, the former owner still hears: the row was theirs in that range.
    const late = await open(READER);
    late.send({ t: "sync", protocol: 1, schema: label("reader"), version: from });
    expect(tableOf(await late.next("delta"), "cards")?.remove).toEqual(["a"]);
  });

  it("catch three owners up after a row moved from the first through the second to the third while they were away", async () => {
    const THIRD = "reader3";
    await object.setMember(THIRD, "reader");
    const from = await version();
    await mutate("cards.add", { id: "theirs", body: "private", owner: THIRD, tags: ["hidden"] });
    await mutate("cards.update", { id: "a", owner: OTHER });
    await mutate("cards.update", { id: "a", owner: THIRD });
    // The second owner also lost their membership meanwhile.
    await object.setMember(OTHER, null);

    const catchUp = async (userId, role) => {
      const socket = await open(userId);
      socket.send({ t: "sync", protocol: 1, schema: label(role), version: from });
      return socket;
    };
    // The first owner hears that their row left, and nothing of the others' rows.
    const first = await catchUp(READER, "reader");
    expect(tableOf(await first.next("delta"), "cards")).toMatchObject({ upsert: { ids: [] }, remove: ["a"] });
    expect(await raw(first)).not.toMatch(/theirs|private|hidden|reader3/);
    // The third owner gets the row, and their own.
    const third = await catchUp(THIRD, "reader");
    expect(tableOf(await third.next("delta"), "cards")?.upsert.ids.sort()).toEqual(["a", "theirs"]);
    // The second owner has no role: refused, with no rows.
    const second = await catchUp(OTHER, "reader");
    expect((await second.next("error")).error.code).toBe("forbidden");
    expect(await raw(second)).not.toMatch(/theirs|private|"a"/);
    // As an editor they are pointed to a snapshot for the new role, never sent the reader replica's deltas.
    await object.setMember(OTHER, "editor");
    const promoted = await catchUp(OTHER, "reader");
    expect(await promoted.next("snapshot")).toMatchObject({ schema: label("editor") });
    expect(await raw(promoted)).toBe("[]");
  });

  it("reconcile a role without a scope by visible IDs instead of naming rows", async () => {
    const reader = await synced(READER, "reader");
    // Tags of another reader's card: written, not the reader's, and their rule has no scope.
    await mutate("cards.retag", { id: "c", tags: ["house"] });
    const messages = await drain(reader);
    expect(messages).toEqual([
      { t: "delta", from: expect.any(Number), to: expect.any(Number), tables: [], applied: [], changed: ["card_tags"] },
      { t: "visible", version: expect.any(Number), table: "card_tags", rows: [['["a","pet"]', expect.any(Number)]] },
    ]);
  });

  it("are logged with each change's scopes, at no extra entry", async () => {
    const from = await version();
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    await mutate("cards.update", { id: "d", archived: true });
    await mutate("cards.update", { id: "d", owner: OTHER });
    await mutate("cards.rename", { from: "d", to: "e" });
    await mutate("cards.remove", { id: "e" });
    const logged = await object.inObject((state) =>
      state.storage.sql
        .exec("SELECT version - ? AS v, row_id, deleted, scope, old_scope FROM _changes WHERE tbl = 'cards' AND version > ? ORDER BY version, row_id", from, from)
        .toArray(),
    );
    expect(logged).toEqual([
      // '' at the start: the row didn't exist.
      { v: 1, row_id: "d", deleted: 0, scope: READER, old_scope: "" },
      { v: 2, row_id: "d", deleted: 0, scope: READER, old_scope: null },
      { v: 3, row_id: "d", deleted: 0, scope: OTHER, old_scope: READER },
      { v: 4, row_id: "d", deleted: 1, scope: OTHER, old_scope: null },
      { v: 4, row_id: "e", deleted: 0, scope: OTHER, old_scope: "" },
      { v: 5, row_id: "e", deleted: 1, scope: OTHER, old_scope: null },
    ]);
  });

  it("name no one for a row created and moved or deleted within one commit", async () => {
    const scopes = await object.inObject((state) => {
      state.storage.transactionSync(() => {
        raiseVersion(state.storage.sql, Date.now());
        state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES ('passing', ?, 'x')", READER);
        state.storage.sql.exec("UPDATE cards SET owner = ? WHERE id = 'passing'", OTHER);
        state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES ('fleeting', ?, 'x')", READER);
        state.storage.sql.exec("DELETE FROM cards WHERE id = 'fleeting'");
      });
      return changedScopes(state.storage.sql, 0, syncState(state.storage.sql).version).get("cards");
    });
    // The reader never could have held either: only the row's final owner is named.
    expect(scopes?.get("passing")).toEqual(new Set([OTHER]));
    expect(scopes?.get("fleeting")).toEqual(new Set());
  });

  it("keep a row's starting scope when it is written twice in one version", async () => {
    const logged = await object.inObject((state) => {
      state.storage.transactionSync(() => {
        raiseVersion(state.storage.sql, Date.now());
        state.storage.sql.exec("UPDATE cards SET owner = 'x' WHERE id = 'a'");
        state.storage.sql.exec("UPDATE cards SET owner = 'y' WHERE id = 'a'");
        state.storage.sql.exec("UPDATE cards SET owner = ? WHERE id = 'a'", READER);
      });
      return state.storage.sql.exec("SELECT scope, old_scope FROM _changes WHERE tbl = 'cards' AND row_id = 'a' ORDER BY version DESC LIMIT 1").one();
    });
    // Back where it started: no one but the owner could have held it.
    expect(logged).toEqual({ scope: READER, old_scope: null });
  });

  it("need a scope column for a scoped role", () => {
    const rule = () => visibility(cards, { roles: { editor: { rows: all, scoped: true } } });
    expect(() => defineSync({ cards }, { roles: ["editor"], roleOf: () => "editor", tables: { cards: rule() } })).toThrow(
      /scopes role "editor" but names no scope column/,
    );
    expect(() =>
      defineSync(
        { cards },
        { roles: ["editor"], roleOf: () => "editor", tables: { cards: visibility(cards, { roles: { editor: { rows: all } }, scope: { column: cardTags.tag, is: "userId" } }) } },
      ),
    ).toThrow(/another table/);
  });
});

describe("rules beyond the definition's", () => {
  const isEditor = ({ db, caller }) => (db.select({ role: members.role }).from(members).where(eq(members.identity, caller.identity)).get()?.role === "editor" ? "editor" : null);

  /** Editor-only cards (with `cards` as their row condition) and comments, which depend on memberships: no rule, so no change log. */
  const rulesWith = (rows) =>
    defineSync(cardsSchema, {
      roles: ["editor"],
      roleOf: isEditor,
      tables: {
        members: notSent("test"),
        notes: notSent("test"),
        cards: visibility(cards, { roles: { editor: { rows } } }),
        cardTags: notSent("test"),
        cardComments: visibility(cardComments, { roles: { editor: { rows: all } }, dependsOn: [members] }),
      },
    });
  const editor = { userId: EDITOR, identity: EDITOR, exp: Date.now() / 1000 + 600 };

  /** A synced editor socket on `rules` inside the object, the runtime's sockets faked; returns what it received. */
  const withSocket = (rules, run, report = () => undefined) =>
    object.inObject((state) => {
      const messages = [];
      let attachment = { socketId: "rule-test", caller: editor, path: "/live/cards/x" };
      const ws = {
        send: (text) => void messages.push(JSON.parse(text)),
        deserializeAttachment: () => attachment,
        serializeAttachment: (next) => void (attachment = next),
      };
      const ctx = { storage: state.storage, getWebSockets: () => [ws] };
      const db = drizzle(state.storage, { schema: cardsSchema });
      const definition = { ...cardsDefinition, sync: rules };
      const sync = new SocketSync({
        ctx,
        source: { db, sql: state.storage.sql, rules, build: drizzleSql },
        schemaVersion: () => schemaVersionOf(definition),
        kind: "cards",
        objectName: () => object.name,
        callerOf: (caller) => syncCallerFor(rules, { db, caller, objectName: object.name }),
        isExpired: () => false,
        closeExpired: () => undefined,
        wireError,
        report,
      });
      const at = syncState(state.storage.sql).version;
      sync.receive(ws, { t: "sync", protocol: 1, schema: syncReplicaSchema(schemaVersionOf(definition), "editor"), version: at });
      run(sync, state);
      return messages;
    });

  it("sends visible for dependents of a table without a rule at every catch-up and after any write that can reach it", async () => {
    const received = await withSocket(rulesWith(all), (sync) => {
      sync.afterCommit(new Map([["members:*", { table: "members", key: "*" }]]), null, ["members"]);
      sync.afterCommit(new Map([["notes:*", { table: "notes", key: "*" }]]), null, ["notes"]);
    });
    // Each commit's notice comes first, as an empty delta: neither raised the version.
    expect(
      received.map((message) =>
        message.t === "visible" ? [message.t, message.table, message.rows.map(([id]) => id)] : message.t === "delta" ? [message.t, message.changed] : [message.t],
      ),
    ).toEqual([
      ["delta", undefined],
      ["visible", "card_comments", ["1"]],
      ["delta", ["members"]],
      ["visible", "card_comments", ["1"]],
      ["delta", ["notes"]],
    ]);
  });

  /** The caller's own cards (scoped by owner) and their tags, which depend on cards as `cards`. */
  const ownCardRules = (dependency) =>
    defineSync(cardsSchema, {
      roles: ["editor"],
      roleOf: isEditor,
      tables: {
        members: notSent("test"),
        notes: notSent("test"),
        cards: visibility(cards, { roles: { editor: { rows: all, scoped: true } }, scope: { column: cards.owner, is: "identity" } }),
        cardTags: visibility(cardTags, {
          roles: {
            editor: { rows: (caller, db) => inArray(cardTags.cardId, db.select({ id: cards.id }).from(cards).where(eq(cards.owner, caller.identity))) },
          },
          dependsOn: [dependency],
        }),
        cardComments: notSent("test"),
      },
    });

  /** What the socket got after someone else's card and then one of its own. */
  const reconciledAfterCards = (rules, run) =>
    withSocket(rules, (sync, state) => {
      for (const [kind, owner] of [
        ["theirs", OTHER],
        ["mine", editor.identity],
      ]) {
        const id = `${kind}-${run}`;
        const committed = raiseVersion(state.storage.sql, Date.now());
        state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES (?, ?, 'x')", id, owner);
        sync.afterCommit(new Map([[`cards:${id}`, { table: "cards", key: id }]]), committed, ["cards"]);
      }
    }).then((received) =>
      received
        .filter((message) => message.t !== "visible" || message.table === "card_tags")
        .map((message) =>
          message.t === "visible"
            ? "visible"
            : message.t === "delta"
              ? `delta ${message.tables
                  .flatMap((table) => table.upsert.ids)
                  .join(",")
                  .replace(`-${run}`, "")}`
              : message.t,
        ),
    );

  it("reconciles an own() dependent only for the people whose rows were written", async () => {
    // The catch-up's empty delta; another's card moves the version only; the caller's own card comes with its tags' `visible`.
    expect(await reconciledAfterCards(ownCardRules(own(cards)), "own")).toEqual(["delta ", "delta ", "delta mine", "visible"]);
    // Without own(), every write to cards reconciles every socket's tags.
    expect(await reconciledAfterCards(ownCardRules(cards), "any")).toEqual(["delta ", "delta ", "visible", "delta mine", "visible"]);
  });

  it("refuses an own() dependency on a table whose rule has no scope", () => {
    expect(() =>
      defineSync(cardsSchema, {
        roles: ["editor"],
        roleOf: () => "editor",
        tables: {
          members: notSent("test"),
          notes: notSent("test"),
          cards: visibility(cards, { roles: { editor: { rows: all } }, dependsOn: [own(cardComments)] }),
          cardTags: notSent("test"),
          cardComments: visibility(cardComments, { roles: { editor: { rows: all } } }),
        },
      }),
    ).toThrow(/own card_comments rows, which has no rule with a scope/);
  });

  it("never fails the commit when a socket's sync work fails: the device hears it and syncs again", async () => {
    const report = vi.fn();
    const broken = rulesWith(() => {
      throw new Error("a broken rule");
    });
    const received = await withSocket(
      broken,
      (sync, state) => {
        const committed = raiseVersion(state.storage.sql, Date.now());
        state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES ('z', 'x', 'y')");
        sync.afterCommit(new Map([["cards:*", { table: "cards", key: "*" }]]), committed, ["cards"]);
        // Unsynced: the next commit sends nothing.
        sync.afterCommit(new Map([["cards:*", { table: "cards", key: "*" }]]), committed, ["cards"]);
      },
      report,
    );
    // The catch-up's empty delta and comments (which depend on memberships), then the failure.
    expect(received.map((message) => message.t)).toEqual(["delta", "visible", "error"]);
    expect(received[2]).toEqual({ t: "error", error: { code: "internal" } });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: "a broken rule" }), "sync.delta");
  });

  /**
   * An object just started, with a synced editor's socket, whose storage fails at one statement of what `run` does:
   * at the first, then again at the second, and so on. `after` looks at each.
   */
  const failingOnce = (run, after) =>
    object.inObject((state) => {
      const { sql } = state.storage;
      const { exec } = sql;
      const rules = rulesWith(all);
      let failures = 0;
      for (let failed = true; failed; failures++) {
        const [ws] = fakeSockets(EDITOR);
        const start = () => wokenSync(state, rules, { ...over([ws]), report: () => undefined });
        const asks = (sync, version = syncState(sql).version) => () => sync.receive(ws, { t: "sync", protocol: 2, schema: syncReplicaSchema(schemaVersionOf(cardsDefinition), "editor"), version, n: 1 });
        asks(start())();
        const whole = ws.sent.splice(0);
        const sync = start();
        const scene = { state, sync, ws, whole, ask: asks(sync) };
        const does = run(scene);
        let left = failures;
        failed = false;
        sql.exec = (...statement) => {
          if (left-- !== 0) return exec.apply(sql, statement);
          failed = true;
          throw new Error("storage failed");
        };
        does();
        delete sql.exec;
        if (failed) after(scene);
      }
      return failures;
    });

  it("answers the next sync in full, whichever statement of one failed", async () => {
    const tried = await failingOnce(
      ({ ask }) => ask,
      ({ ws, whole, ask }) => {
        ws.sent.length = 0;
        ask();
        expect(ws.sent).toEqual(whole);
        expect(whole.map(({ t, table }) => table ?? t)).toEqual(["delta", "card_comments"]);
      },
    );
    expect(tried).toBeGreaterThan(3);
  });

  it("leaves no device without a word of a commit, whichever statement failed as it was sent", async () => {
    let ids = 0;
    const tried = await failingOnce(
      ({ state, sync }) => {
        const at = state.storage.transactionSync(() => {
          const raised = raiseVersion(state.storage.sql, Date.now());
          state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES (?, 'x', 'y')", `once-${ids++}`);
          return raised;
        });
        return () => sync.afterCommit(new Map([["cards:*", { table: "cards", key: "*" }]]), at, ["cards"]);
      },
      ({ ws }) => expect(ws.sent).toEqual([{ t: "error", error: { code: "internal" } }]),
    );
    expect(tried).toBeGreaterThan(3);
  });
});

describe("a storage that refuses everything", () => {
  it.each([["closes the socket for a host that says how", true], ["leaves one that doesn't with an error to ask again after", false]])("%s", async (_what, closes) => {
    await object.inObject((state) => {
      const { sql } = state.storage;
      const [ws] = fakeSockets(EDITOR);
      const report = vi.fn();
      const sync = wokenSync(state, cardsSync, { ...over([ws]), report, ...(closes ? { closeTryLater: (socket) => socket.close(4444) } : {}) });
      const ask = (version) => sync.receive(ws, { t: "sync", protocol: 2, schema: label("editor"), version, n: 1 });
      const at = syncState(sql).version;
      sql.exec = () => {
        throw new Error("refused");
      };
      ask(at);
      delete sql.exec;
      expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "refused" }), "sync.sync");
      expect([ws.closed, ws.sent]).toEqual(closes ? [4444, []] : [null, [{ t: "error", error: { code: "internal" } }]]);
      // A request has no socket to close.
      sql.exec = () => {
        throw new Error("refused");
      };
      expect(sync.catchUp(ws.attachment.caller, { t: "sync", protocol: 2, schema: label("editor"), version: at }, "/live/cards/x")).toEqual([{ t: "error", error: { code: "internal" } }]);
      delete sql.exec;
    });
  });
});

describe("a device that syncs again and again", () => {
  const unavailable = { t: "error", error: { code: "unavailable" } };
  /** How many answers a socket gets to that many `sync`s in a row, with the rows read for them. */
  const answers = ({ ask, sync }, ws, count) => {
    const read = sync.counters.rowsRead;
    ws.sent.length = 0;
    for (let at = 0; at < count; at++) ask(ws, 0);
    const refused = ws.sent.filter(({ t }) => t === "error");
    expect(refused).toEqual(refused.map(() => unavailable));
    return { answered: count - refused.length, read: sync.counters.rowsRead - read };
  };
  afterEach(() => vi.useRealTimers());

  it("is answered twenty times, then once every two seconds, and past that no row is read", async () => {
    await serving(object)(cardsSync, [EDITOR, EDITOR], (served) => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const [ws, other] = served.sockets;
      // One went on the sync that `serving` opens with.
      const first = answers(served, ws, 19);
      expect(first.answered).toBe(19);
      expect(first.read).toBeGreaterThan(0);
      expect(answers(served, ws, 500)).toEqual({ answered: 0, read: 0 });
      vi.setSystemTime(Date.now() + 1_900);
      expect(answers(served, ws, 5).answered).toBe(0);
      vi.setSystemTime(Date.now() + 200);
      expect(answers(served, ws, 5).answered).toBe(1);
      // Each socket has its own.
      expect(answers(served, other, 5).answered).toBe(5);
      vi.setSystemTime(Date.now() + 3_600_000);
      expect(answers(served, ws, 30).answered).toBe(20);
    });
  });

  it("gets no deltas once refused, and catches up with the sync that is answered", async () => {
    await serving(object)(cardsSync, [EDITOR], (served) => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const [ws] = served.sockets;
      const { version: from } = syncState(served.sql);
      answers(served, ws, 20);
      ws.sent.length = 0;
      served.commit("cards", "INSERT INTO cards (id, owner, body) VALUES ('late', 'x', 'y')");
      expect(ws.sent).toEqual([]);
      vi.setSystemTime(Date.now() + 2_000);
      served.ask(ws, from);
      expect(tableOf(ws.sent[0], "cards").upsert.ids).toEqual(["late"]);
    });
  });
});

describe("rows", () => {
  it("answers with the rows the person may hold, and the asked IDs they may not as removals", async () => {
    const reader = await synced(READER, "reader");
    const at = await version();
    reader.send({ t: "rows", table: "cards", ids: ["a", "c", "missing"] });
    expect(await reader.next("delta")).toEqual({
      t: "delta",
      from: at,
      to: at,
      applied: [],
      tables: [{ table: "cards", upsert: { columns: ["id", "owner", "body", "archived"], ids: ["a"], rows: [["a", READER, "dog", 0]] }, remove: ["c", "missing"] }],
    });
    reader.send({ t: "rows", table: "card_comments", ids: ["1"] });
    expect((await reader.next("delta")).tables).toEqual([{ table: "card_comments", upsert: { columns: [], ids: [], rows: [] }, remove: ["1"] }]);
    reader.send({ t: "rows", table: "notes", ids: ["n1"] });
    expect(await reader.next("error")).toEqual({ t: "error", error: { code: "invalid_args" } });
  });

  it("bring every row a list named, however long its ID", async () => {
    const id = "x".repeat(1_001);
    await mutate("cards.add", { id: "short", body: "x", owner: READER });
    await object.inObject((state) => state.storage.sql.exec("UPDATE cards SET id = ? WHERE id = 'short'", id));
    const reader = await synced(READER, "reader");
    reader.send({ t: "rows", table: "cards", ids: [id] });
    expect((await reader.next("delta")).tables[0].upsert.ids).toEqual([id]);
  });

  it("are ignored once the socket stopped being synced: the device hears why, and asks again after", async () => {
    const reader = await synced(READER, "reader");
    await object.setMember(READER, "editor");
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    // Sent before the device read the snapshot message that the new role brought.
    reader.send({ t: "rows", table: "cards", ids: ["a"] });
    expect(await drain(reader)).toEqual([{ t: "snapshot", path: `/live/cards/${object.name}/snapshot`, schema: label("editor") }]);
  });

  it("needs a synced socket", async () => {
    const reader = await open(READER);
    reader.send({ t: "rows", table: "cards", ids: ["a"] });
    expect(await reader.next("error")).toEqual({ t: "error", error: { code: "bad_message" } });
  });
});

describe("a retry days later", () => {
  it("is answered from its record, and a replica that still holds the write hears it confirmed", async () => {
    const id = crypto.randomUUID();
    await mutate("cards.add", { id: "d", body: "car", owner: READER }, id);
    const at = await version();
    await object.inObject((state) => state.storage.sql.exec("UPDATE _mutations SET at = at - ?", 3 * 24 * 60 * 60_000));
    // Another mutation clears old records.
    await mutate("cards.add", { id: "e", body: "cat", owner: READER });
    await mutate("cards.add", { id: "d", body: "car", owner: READER }, id);
    expect(await version()).toBe(at + 1);
  });
});

describe("a numbered sync", () => {
  it("has its number on everything sent for it, until the next one", async () => {
    const reader = await open(READER);
    const at = await version();
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: null, n: 7 });
    expect(await reader.next("snapshot")).toMatchObject({ n: 7 });
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: at, n: 8 });
    expect(await reader.next("delta")).toEqual({ t: "delta", from: at, to: at, tables: [], applied: [], n: 8 });
    // A commit's deltas and lists, and the answer to `rows`.
    await mutate("cards.retag", { id: "c", tags: ["house"] });
    reader.send({ t: "rows", table: "cards", ids: ["a"] });
    const sent = await drain(reader);
    expect(sent.map((message) => message.t).sort()).toEqual(["delta", "delta", "visible"]);
    expect(sent.every((message) => message.n === 8)).toBe(true);
    // Sent again on the same socket, from an earlier version.
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: at, n: 9 });
    const again = await drain(reader);
    expect(again.length).toBeGreaterThan(0);
    expect(again.every((message) => message.n === 9)).toBe(true);
    // A new role's snapshot too.
    await object.setMember(READER, "editor");
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    expect(await drain(reader)).toEqual([expect.objectContaining({ t: "snapshot", n: 9 })]);
  });

  it("is kept with the socket, for an object that slept", async () => {
    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: await version(), n: 3 });
    await drain(reader);
    const kept = await object.inObject((state) => state.getWebSockets().map((ws) => ws.deserializeAttachment().sync));
    expect(kept).toEqual([{ v: await version(), role: "reader", n: 3 }]);
  });

  it("changes nothing for a device that sends none", async () => {
    const reader = await synced(READER, "reader");
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    const sent = await drain(reader);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((message) => "n" in message)).toBe(false);
  });

  it("must be a count", async () => {
    const reader = await open(READER);
    for (const n of ["1", -1, 1.5, null]) {
      reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: null, n });
      expect(await reader.next("error")).toEqual({ t: "error", error: { code: "bad_message" } });
    }
  });
});

describe("a row another takes the place of (INSERT OR REPLACE)", () => {
  it("leaves the device of the person who held it", async () => {
    const first = await synced(READER, "reader");
    const second = await synced(OTHER, "reader");
    const at = await version();
    await object.inObject((state) => {
      const { sql } = state.storage;
      state.storage.transactionSync(() => {
        raiseVersion(sql, Date.now());
        sql.exec("INSERT OR REPLACE INTO cards (id, owner, body) VALUES ('a', ?, 'moved')", OTHER);
      });
      expect(sql.exec("SELECT deleted, scope, old_scope FROM _changes WHERE version = ? AND tbl = 'cards'", at + 1).toArray()).toEqual([
        { deleted: 0, scope: OTHER, old_scope: READER },
      ]);
    });
    // Any commit sends what came before it.
    await mutate("notes.add", { body: "hello" });
    expect(tableOf(await first.next("delta"), "cards")).toMatchObject({ upsert: { ids: [] }, remove: ["a"] });
    expect(tableOf(await second.next("delta"), "cards")).toMatchObject({ upsert: { ids: ["a"] }, remove: [] });
  });
});

describe("an object wiped and used again", () => {
  it("has a device from before fetch its rows, however many commits its new life has", async () => {
    const at = await version();
    // Versions start at the time: a life has fewer commits than milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await object.inObject((state) => {
      const { sql } = state.storage;
      state.storage.transactionSync(() => {
        for (const table of ["card_comments", "card_tags", "cards", "_changes", "_mutations", "_sync_version"]) sql.exec(`DELETE FROM ${table}`);
      });
      createSyncTables(sql);
      reconcileTriggers(state.storage, cardsSync);
      const started = syncState(sql);
      state.storage.transactionSync(() => {
        raiseVersion(sql, Date.now());
        sql.exec("INSERT INTO cards (id, owner, body) VALUES ('new', ?, 'second life')", READER);
      });
      return started;
    });
    expect(again.version).toBeGreaterThan(at);
    expect(again.pruned).toBe(again.version);
    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: at });
    const sent = await drain(reader);
    // Lists only: the rows of the first life aren't in them, so the device drops those it holds.
    expect(sent).toEqual([
      { t: "visible", version: again.version + 1, table: "cards", rows: [["new", again.version + 1]] },
      { t: "visible", version: again.version + 1, table: "card_tags", rows: [] },
      { t: "delta", from: again.version + 1, to: again.version + 1, tables: [], applied: [] },
    ]);
  });
});

describe("the rules' revision", () => {
  /** What an object's start does with rules of a revision. */
  const start = (revision) => object.inObject((state) => void reconcileTriggers(state.storage, { ...cardsSync, revision }));

  it("has every device list and fetch its rows again when it changes, and costs nothing while it stays", async () => {
    await start("1");
    const at = await version();
    await start("1");
    expect(await version()).toBe(at);
    await start("2");
    expect(await object.inObject((state) => syncState(state.storage.sql))).toEqual({ version: at + 1, pruned: at + 1 });
    const reader = await open(READER);
    reader.send({ t: "sync", protocol: 1, schema: label("reader"), version: at });
    const lists = await drain(reader);
    expect(lists.map((message) => message.t)).toEqual(["visible", "visible", "delta"]);
    // Newer than the replica, though the rows weren't written, so it asks for them: a mask may say something else now.
    expect(lists[0].rows).toEqual([["a", at + 1]]);
    await start("3");
    expect(await version()).toBe(at + 2);
  });

  it("takes the rows a tightened condition no longer lets through off devices at the next sync", async () => {
    await start("1");
    await mutate("cards.add", { id: "d", body: "car", owner: READER });
    const at = await version();
    // The same schema version: a condition isn't part of it.
    const card = cardsSync.tables.get("cards");
    const reader = { ...card.roles.get("reader"), rows: () => eq(cards.body, "car") };
    const tables = new Map(cardsSync.tables).set("cards", { ...card, roles: new Map(card.roles).set("reader", reader) });
    const socket = await open(READER);
    const listed = async (revision) => {
      await object.inObject((state) => {
        const rules = { ...cardsSync, tables, revision };
        reconcileTriggers(state.storage, rules);
        const [ws] = state.getWebSockets();
        wokenSync(state, rules).receive(ws, { t: "sync", protocol: 1, schema: label("reader"), version: at });
      });
      return (await drain(socket)).find((message) => message.table === "cards")?.rows;
    };
    // Not renamed, nothing says so.
    expect(await listed("1")).toBeUndefined();
    expect(await listed("2")).toEqual([["d", at + 1]]);
  });

  it("isn't looked at without one, and is a change again after a build without one ran", async () => {
    const at = await version();
    await start(undefined);
    expect(await version()).toBe(at);
    await start("1");
    // Rolled back: devices are sent rows under the old rules.
    await start(undefined);
    expect(await version()).toBe(at + 1);
    await start("1");
    expect(await version()).toBe(at + 2);
  });
});

describe("after a restore to an earlier time", () => {
  it("has a device fetch every row again, whichever version its replica is at", async () => {
    const socket = await synced(READER, "reader");
    const before = await version();
    // The rows went back, and the version and log with them; a commit since then took a number the device already holds.
    await object.inObject((state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE cards SET body = 'horse' WHERE id = 'a'");
      sql.exec("DELETE FROM _changes WHERE version > ?", before - 2);
      sql.exec("UPDATE _sync_version SET v = ?", before - 2);
      // What the host runs after a restore (the kit's object has no restore hook): versions start past every one a device can hold, and sockets close.
      restartVersions(sql, Date.now());
      for (const ws of state.getWebSockets()) ws.close(1012, "restored");
    });
    await vi.waitFor(() => expect(socket.closed).toMatchObject({ code: 1012 }));
    const again = await open(READER);
    again.send({ t: "sync", protocol: 1, schema: label("reader"), version: before });
    const visible = (await drain(again)).filter((message) => message.t === "visible");
    const held = visible.find((message) => message.table === "cards");
    expect(held.version).toBeGreaterThan(before);
    expect(held.rows).toEqual([["a", held.version]]);
  });

  it.each([
    ["a", 0],
    ["a backup whose version is ahead of the clock, as after an earlier restore, a", 5_000_000],
  ])("gives other versions after %s second restore of the same backup", async (_, ahead) => {
    const backup = (await version()) + ahead;
    const restore = () =>
      object.inObject((state) => {
        state.storage.sql.exec("UPDATE _sync_version SET v = ?", backup);
        restartVersions(state.storage.sql, Date.now());
      });
    await restore();
    await mutate("cards.update", { id: "a", archived: false });
    const undone = await version();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await restore();
    expect(await version()).toBeGreaterThan(undone);
  });
});

describe("splitting", () => {
  it("groups whole versions into ranges ending at the current version", () => {
    expect(ranges([], 4, 4, 10)).toEqual([]);
    expect(ranges([], 4, 6, 10)).toEqual([[4, 6]]);
    expect(
      ranges(
        [
          { version: 5, n: 6 },
          { version: 6, n: 6 },
          { version: 7, n: 30 },
          { version: 9, n: 1 },
        ],
        4,
        10,
        10,
      ),
    ).toEqual([
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 10],
    ]);
  });

  it("cuts by size, never leaving a row out or a part empty", () => {
    const change = { table: "x", upsert: { columns: ["id"], ids: ["a", "b", "c"], rows: [["short"], ["y".repeat(500)], ["short"]] }, remove: ["r".repeat(300), "s"] };
    const parts = split([change], 10, 400);
    expect(parts.map((part) => part.flatMap((piece) => [...piece.upsert.ids, ...piece.remove.map((id) => id[0])]))).toEqual([["a"], ["b"], ["c", "r", "s"]]);
    expect(split([change], 10)).toEqual([[change]]);
  });

  it("cuts table changes into parts of at most the limit", () => {
    const change = (table, ids, remove) => ({
      table,
      upsert: { columns: ["id"], ids: Array.from({ length: ids }, (_, index) => `u${index}`), rows: Array.from({ length: ids }, (_, index) => [`u${index}`]) },
      remove: Array.from({ length: remove }, (_, index) => `r${index}`),
    });
    expect(split([], 3)).toEqual([[]]);
    const parts = split([change("x", 4, 1), change("y", 1, 0)], 3);
    expect(parts.map((part) => part.map((piece) => [piece.table, piece.upsert.ids, piece.remove]))).toEqual([
      [["x", ["u0", "u1", "u2"], []]],
      [
        ["x", ["u3"], ["r0"]],
        ["y", ["u0"], []],
      ],
    ]);
  });
});
