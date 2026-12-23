import { createCollection, createLiveQueryCollection, createTransaction, eq } from "@tanstack/db";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplicaStore, ReplicaWrites } from "../src/browser/index.ts";
import { feedRows } from "../src/browser/rows-feed.ts";
import { createReplicaRunner, scope, scopeKey } from "../src/core/index.ts";
import { replicaTables, TableUnavailableError } from "../src/tanstack-db/index.ts";
import { EDITOR_CARD_COLUMNS, label, migrations, SCHEMA } from "./support/replicas.mjs";
import { loadSqlite, storeConfig } from "./support/replica/cards.mjs";
import { uncaughtIn } from "./support/uncaught.mjs";

// A replica's tables as TanStack DB collections (src/tanstack-db), over a real
// replica. Each card has one comment with its body, and every write changes
// both: a state in between shows as two that differ.

let sqlite3;
beforeAll(async () => void (sqlite3 = await loadSqlite()));

const caller = { user: "mia" };
const runner = createReplicaRunner({
  kind: "board",
  schemaVersion: SCHEMA,
  migrations,
  verdict: (role, tables) => (tables.some((table) => !["cards", "card_comments", "card_tags"].includes(table)) ? "unruled" : tables.includes("card_tags") ? "history" : null),
  columns: (_role, table) => (table === "cards" ? ["id", "body", "owner"] : undefined),
  query: () => undefined,
  instant: ["say"],
  mutation: (name) =>
    name === "say"
      ? (storage, { args: { id, add } }) => {
          storage.sql.exec("UPDATE cards SET body = body || ? WHERE id = ?", add, id);
          storage.sql.exec("UPDATE card_comments SET body = body || ? WHERE card_id = ?", add, id);
          return { outcome: { value: null }, read: [], written: ["cards", "card_comments"] };
        }
      : undefined,
  refusal: () => null,
});

const cardRow = (id, body) => [id, "mia", body, null, 0, ""];
const rowsOfCards = (cards) => ({ columns: EDITOR_CARD_COLUMNS, ids: cards.map(([id]) => id), rows: cards.map(([id, body]) => cardRow(id, body)) });
const rowsOfComments = (cards) => ({ columns: ["id", "card_id", "body"], ids: cards.map((_, at) => String(at + 1)), rows: cards.map(([id, body], at) => [at + 1, id, body]) });

let made = 0;
/** A replica, and the part of its handle that the collections use. `deliver` tells of a change, as the hub does. */
async function opened(cards) {
  const store = await ReplicaStore.open({ mode: "memory", sqlite3 }, storeConfig);
  const replica = await store.openReplica({ person: "mia", object: { kind: "board", name: `b${++made}` }, schemaVersion: SCHEMA, migrations });
  replica.applySnapshot(snapshot(1, cards));
  const writes = new ReplicaWrites(replica);
  const state = { local: true, version: null, held: new Set(), asked: 0 };
  const listeners = { change: new Set(), status: new Set(), phase: new Set() };
  const listen = (set) => (listener) => (set.add(listener), () => set.delete(listener));
  const source = {
    async read(tables) {
      state.asked++;
      if (!state.local) return { local: false, reason: "not-ready" };
      const answer = { local: true, version: state.version ?? replica.shown, point: replica.rowChanges.point, tables: {} };
      for (const [table, { since, needs }] of Object.entries(tables)) {
        const may = runner.table({ role: "editor", table, needs, scopes: state.held });
        answer.tables[table] = may.local ? replica.rowChanges.read(table, since, may.columns) : { reason: may.reason };
      }
      return structuredClone(answer);
    },
    onChange: listen(listeners.change),
    onStatus: listen(listeners.status),
  };
  const used = [];
  return {
    replica,
    state,
    used,
    handle: { key: `board/b${made}`, feedRows: (listener) => feedRows(source, listener), subscribe: listen(listeners.phase), holdScope: (ref) => (used.push(ref), { release: () => used.splice(used.indexOf(ref), 1) }) },
    phase: (phase) => listeners.phase.forEach((listener) => listener({ phase, version: null })),
    status: () => listeners.status.forEach((listener) => listener(false)),
    deliver: (result) => listeners.change.forEach((listener) => listener(result.tables, result.changedRows)),
    write(id, args) {
      const result = writes.write(runner, { id, method: "say", args, caller, now: 1 });
      expect(result.local && "value" in result).toBe(true);
      this.deliver(result);
    },
    drain(items) {
      const result = writes.drain(runner, items);
      expect(result.status).toBe("applied");
      this.deliver(result);
      return result;
    },
  };
}

const snapshot = (version, cards) => ({
  schema: label("editor"),
  version,
  tables: [{ table: "cards", ...rowsOfCards(cards) }, { table: "card_comments", ...rowsOfComments(cards) }, { table: "card_tags", columns: ["card_id", "tag"], ids: [], rows: [] }],
});
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const delta = (replica, cards, { applied = [], remove = [] } = {}) => ({
  t: "delta",
  from: replica.version,
  to: replica.version + 1,
  applied,
  tables: [
    { table: "cards", upsert: rowsOfCards(cards), remove },
    { table: "card_comments", upsert: { ...rowsOfComments(cards), ids: cards.map(([, , at]) => String(at)), rows: cards.map(([id, body, at]) => [at, id, body]) }, remove: [] },
  ],
});

describe("a replica's tables as collections", () => {
  let board;
  let cards;
  let comments;
  /** Every state the join showed. */
  let shown;
  let pairs;
  beforeEach(async () => {
    board = await opened([["a", "A"], ["b", "B"], ["c", "C"]]);
    const tables = replicaTables(board.handle);
    cards = createCollection(tables.collection({ table: "cards", getKey: (card) => card.id }));
    comments = createCollection(tables.collection({ table: "card_comments", getKey: (comment) => comment.id }));
    pairs = createLiveQueryCollection((q) =>
      q.from({ card: cards }).join({ comment: comments }, ({ card, comment }) => eq(card.id, comment.card_id), "inner").select(({ card, comment }) => ({ id: card.id, card: card.body, comment: comment.body })),
    );
    shown = [];
    pairs.subscribeChanges(() => shown.push(Object.fromEntries(pairs.toArray.map((pair) => [pair.id, [pair.card, pair.comment]]))));
    await pairs.preload();
  });
  const now = () => Object.fromEntries(pairs.toArray.map((pair) => [pair.id, pair.card]));
  const whole = () => shown.flatMap((state) => Object.values(state)).every(([card, comment]) => card === comment);

  it("hold every row, with the columns the role is sent", () => {
    expect(now()).toEqual({ a: "A", b: "B", c: "C" });
    expect(cards.get("a")).toMatchObject({ id: "a", body: "A", owner: "mia" });
    expect(cards.get("a")).not.toHaveProperty("secret");
  });

  it("show a write that changes two tables as one change, and its undoing too", async () => {
    shown.length = 0;
    board.write("w1", { id: "a", add: "!" });
    await settled();
    expect(shown).toHaveLength(1);
    expect(now().a).toBe("A!");
    board.drain([{ t: "refused", id: "w1", error: { code: "forbidden" } }]);
    await settled();
    expect(shown).toHaveLength(2);
    expect(now().a).toBe("A");
    expect(whole()).toBe(true);
  });

  it("show another's change under waiting writes once, as it ends", async () => {
    for (const [at, id] of ["a", "b", "a"].entries()) board.write(`w${at}`, { id, add: String(at) });
    await settled();
    expect(now()).toEqual({ a: "A02", b: "B1", c: "C" });
    shown.length = 0;
    // All three are undone, the row changes, and they run again.
    const { inPlace } = board.drain([delta(board.replica, [["a", "Z", 1]])]);
    expect(inPlace).toBe(false);
    await settled();
    expect(shown).toHaveLength(1);
    expect(now()).toEqual({ a: "Z02", b: "B1", c: "C" });
    expect(whole()).toBe(true);
  });

  it("say nothing of a write that is confirmed as it is", async () => {
    board.write("w1", { id: "a", add: "!" });
    await settled();
    shown.length = 0;
    board.drain([delta(board.replica, [["a", "A!", 1]], { applied: ["w1"] })]);
    await settled();
    expect(shown).toEqual([]);
  });

  it("follow rows that come and go, and a replica that was fetched again", async () => {
    board.drain([delta(board.replica, [["d", "D", 4]], { remove: ["b"] })]);
    await settled();
    expect(now()).toEqual({ a: "A", c: "C", d: "D" });
    // Whole, from another opening of the replica: only what differs is told.
    const events = [];
    cards.subscribeChanges((changes) => events.push(...changes.map(({ type, key }) => `${type} ${key}`)), { includeInitialState: true });
    events.length = 0;
    board.replica.applySnapshot(snapshot(9, [["a", "A"], ["c", "C2"], ["e", "E"]]));
    board.deliver({ tables: ["cards", "card_comments"] });
    await settled();
    expect(now()).toEqual({ a: "A", c: "C2", e: "E" });
    expect(events.sort()).toEqual(["delete d", "insert e", "update c"]);
  });

  it("keep their rows while the replica can't answer, and never go back", async () => {
    board.state.local = false;
    board.write("w1", { id: "a", add: "!" });
    await settled();
    expect(now().a).toBe("A");
    board.state.local = true;
    // A new holder opened the replica as it was saved.
    board.state.version = 0;
    board.status();
    await settled();
    expect(now().a).toBe("A");
    board.state.version = null;
    board.status();
    await settled();
    expect(now().a).toBe("A!");
  });

  it("all get their rows, and become ready, though a page's listener or `getKey` throws", async () => {
    let fail = true;
    cards.subscribeChanges(() => {
      if (fail) throw new Error("the listener's");
    });
    const threw = await uncaughtIn(async () => {
      board.write("w1", { id: "a", add: "!" });
      await settled();
      expect([cards.get("a").body, comments.get(1).body]).toEqual(["A!", "A!"]);
    });
    expect(threw).toEqual(["the listener's"]);
    fail = false;

    // One feed gives both their first rows.
    const tables = replicaTables(board.handle);
    let refuse = true;
    const keyed = createCollection(
      tables.collection({
        table: "cards",
        getKey: (card) => {
          if (refuse) throw new Error("the key's");
          return card.id;
        },
      }),
    );
    const beside = createCollection(tables.collection({ table: "card_comments", getKey: (comment) => comment.id }));
    expect(
      await uncaughtIn(async () => {
        void keyed.preload();
        await beside.preload();
        await settled();
      }),
    ).toContain("the key's");
    expect([keyed.status, beside.size]).toEqual(["loading", 3]);
    refuse = false;
    board.write("w2", { id: "b", add: "?" });
    await settled();
    expect(keyed.toArray.map(({ body }) => body).sort()).toEqual(["A!", "B?", "C"]);
  });

  it("empty when the person's role is no longer sent the table, or they lose the object, and fill again", async () => {
    const read = runner.table;
    runner.table = () => ({ local: false, reason: "unruled" });
    board.write("w1", { id: "a", add: "!" });
    await settled();
    expect([cards.size, comments.size]).toEqual([0, 0]);
    runner.table = read;
    board.write("w2", { id: "a", add: "?" });
    await settled();
    expect(now()).toEqual({ a: "A!?", b: "B", c: "C" });
    board.state.local = false;
    board.phase("forbidden");
    await settled();
    expect(cards.size).toBe(0);
    board.state.local = true;
    board.status();
    await settled();
    expect(now()).toEqual({ a: "A!?", b: "B", c: "C" });
    expect(whole()).toBe(true);
  });

  it("take no writes of their own", () => {
    expect(() => cards.insert({ id: "x" })).toThrow();
    expect(() => cards.delete("a")).toThrow();
  });

  it("let a listener write to another collection, through that one's own handler", async () => {
    const saved = [];
    const log = createCollection({ id: "log", getKey: (line) => line.id, sync: { sync: ({ markReady }) => markReady() }, onInsert: async ({ transaction }) => void saved.push(...transaction.mutations.map(({ modified }) => modified.id)) });
    await log.preload();
    pairs.subscribeChanges(() => log.insert({ id: `line ${saved.length}` }));
    board.write("w1", { id: "a", add: "!" });
    await settled();
    expect(saved).toEqual(["line 0"]);
    expect(now().a).toBe("A!");
  });

  it("read nothing for a change to other tables, and stop with their collections", async () => {
    const { asked } = board.state;
    board.deliver({ tables: ["scores"] });
    await settled();
    expect(board.state.asked).toBe(asked);
    await pairs.cleanup();
    await cards.cleanup();
    await comments.cleanup();
    board.write("w1", { id: "a", add: "!" });
    await settled();
    expect(board.state.asked).toBe(asked);
    // Synced again, it has what changed meanwhile.
    await cards.preload();
    expect(cards.get("a").body).toBe("A!");
  });

  it("make rows as they are told to", async () => {
    const made = createCollection(replicaTables(board.handle).collection({ table: { name: "cards", row: ({ id, body }) => ({ name: `card ${id}`, words: body.length }) }, getKey: (card) => card.name }));
    await made.preload();
    expect(made.get("card a")).toMatchObject({ name: "card a", words: 1 });
    board.drain([delta(board.replica, [], { remove: ["a"] })]);
    await settled();
    expect(made.has("card a")).toBe(false);
  });

  it("fail for a table that this person's page can't read whole", async () => {
    for (const [table, reason] of [["notes", "unruled"], ["card_tags", "history"], ["nothing", "unruled"]]) {
      const collection = createCollection(replicaTables(board.handle).collection({ table, getKey: (row) => row.id }));
      await expect(collection.preload()).rejects.toThrow(new TableUnavailableError(table, reason).message);
    }
  });
});

describe("a table sent in parts", () => {
  it("is ready once the replica holds the parts it names, which it uses while it syncs", async () => {
    const board = await opened([["a", "A"]]);
    const part = scope("owner", "mia");
    const table = vi.spyOn(runner, "table").mockImplementation(({ needs, scopes }) => (needs.length ? (needs.every((key) => scopes.has(key)) ? { local: true, columns: null } : { local: false, reason: "not-held" }) : { local: false, reason: "unscoped" }));
    try {
      const tables = replicaTables(board.handle);
      const cards = createCollection(tables.collection({ table: "cards", getKey: (card) => card.id, needs: part }));
      const ready = cards.preload();
      await settled();
      expect([cards.status, board.used]).toEqual(["loading", [part]]);
      board.state.held.add(scopeKey(part));
      board.status();
      await ready;
      expect(cards.size).toBe(1);
      await cards.cleanup();
      expect(board.used).toEqual([]);
    } finally {
      table.mockRestore();
    }
  });
});
