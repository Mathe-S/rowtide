import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ReplicaHolder, ReplicaStore, deviceCode } from "../../src/browser/index.ts";
import { diskFiles, EDITOR_CARD_COLUMNS, label, migrations, READER_CARD_COLUMNS, SCHEMA } from "../support/replicas.mjs";
import { cardsRunner as runner, loadSqlite, MIA, storeConfig } from "../support/replica/cards.mjs";

// Queries over a replica: the host's handlers run in the holder over a
// replica on real SQLite WebAssembly, and what each one read decides whether
// the answer is local. No list of queries says so: the read set does.

const DECK = { kind: "deck", name: "home" };

const snapshot = (role, version) => ({
  schema: label(role),
  version,
  tables: [
    {
      table: "cards",
      columns: role === "reader" ? READER_CARD_COLUMNS : EDITOR_CARD_COLUMNS,
      ids: ["a", "b", "c"],
      rows:
        role === "reader"
          ? [
              ["a", "mia", "house", 0],
              ["b", "mia", "car", 0],
              ["c", "noah", "cat", 0],
            ]
          : [
              ["a", "mia", "house", "a hint", 0, "s"],
              ["b", "mia", "car", null, 0, "s"],
              ["c", "noah", "cat", null, 0, "s"],
            ],
    },
    { table: "card_tags", columns: ["card_id", "tag"], ids: ['["a","pet"]'], rows: [["a", "pet"]] },
    ...(role === "editor" ? [{ table: "card_comments", columns: ["id", "card_id", "body"], ids: ["1"], rows: [[1, "a", "Good"]] }] : []),
  ],
});

let sqlite3;
let holder;
let id;
/** What the holder's snapshot request answers. */
let served = null;

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(async () => {
  const disk = diskFiles(sqlite3);
  served = null;
  holder = new ReplicaHolder({
    openStore: (mode) => ReplicaStore.open({ mode, sqlite3, files: disk.files }, storeConfig),
    fetch: async () => (served ? Response.json(served) : Response.json({ error: { code: "not_found" } }, { status: 404 })),
    loadRunner: async (kind) => (kind === "deck" ? runner : null),
  });
  ({ id } = await holder.open({ person: "mia", object: { ...DECK, schemaVersion: SCHEMA, migrations }, mode: "saved" }));
});

/** Applies a snapshot for `role` at `version`, as the holder does after the server's `snapshot`. */
async function snapshotOf(role, version = 4) {
  served = snapshot(role, version);
  expect(await holder.snapshot({ id, url: "https://sync.example/deck/home/snapshot", token: "t" })).toMatchObject({ status: "applied", version });
}

const query = (method, args = {}, who = MIA) => holder.query({ id, method, args, caller: who });

describe("a query over the replica", () => {
  it("is local when it reads only tables ruled for the replica's role, with the tables and the replica's version", async () => {
    await snapshotOf("reader", 7);
    expect(await query("cards.mine")).toEqual({
      local: true,
      value: [
        { id: "a", body: "house" },
        { id: "b", body: "car" },
      ],
      tables: ["cards"],
      version: 7,
      point: expect.any(Object),
    });
    expect(await query("cards.count")).toEqual({ local: true, value: 3, tables: ["cards"], version: 7, point: expect.any(Object) });
    expect(await query("cards.get", { id: "c" })).toEqual({ local: true, value: { id: "c", body: "cat" }, tables: ["cards"], version: 7, point: expect.any(Object) });
  });

  it.each([
    ["also reads a table without a rule, whatever it found in the ruled ones", "cards.withNotes", "unruled"],
    // SQLite's "no such table" doesn't become an answer.
    ["its access rule reads a table the replica lacks", "cards.forMembers", "unruled"],
    ["reads a table ruled for another role only", "comments.list", "unruled"],
    ["reads a table whose rule keeps history out of replicas", "cards.tags", "history"],
    ["reads presence, which only the object knows", "presence.watch", "unruled"],
  ])("is not local when it %s", async (_case, method, reason) => {
    await snapshotOf("reader");
    expect(await query(method)).toEqual({ local: false, reason });
  });

  it("is local for the role the table is sent to", async () => {
    await snapshotOf("editor");
    expect(await query("comments.list")).toEqual({ local: true, value: [{ id: 1, body: "Good" }], tables: ["card_comments"], version: 4, point: expect.any(Object) });
  });

  it("answers a refusal locally when it read only ruled tables, as the object would", async () => {
    await snapshotOf("reader", 5);
    expect(await query("cards.refused")).toEqual({ local: true, error: { code: "forbidden", data: "Not here." }, tables: ["cards"], version: 5, point: expect.any(Object) });
    expect(await query("cards.mine", {}, null)).toEqual({ local: true, error: { code: "unauthenticated" }, tables: [], version: 5, point: expect.any(Object) });
    expect(await query("cards.get", { id: 3 })).toMatchObject({ local: true, error: { code: "invalid_args" }, version: 5 });
  });

  it("leaves a bug in a handler to the object instead of answering", async () => {
    await snapshotOf("reader");
    expect(await query("cards.crash")).toEqual({ local: false, reason: "unavailable" });
  });

  it("knows only client queries: mutations and unknown names stay on the object", async () => {
    await snapshotOf("reader");
    expect(await query("cards.add", { id: "d", body: "new" })).toEqual({ local: false, reason: "no-method" });
    expect(await query("cards.setBody", { id: "a", body: "new" })).toEqual({ local: false, reason: "no-method" });
    expect(await query("toString")).toEqual({ local: false, reason: "no-method" });
  });

  it("isn't ready before the first snapshot, nor while rows asked for after a visible are out", async () => {
    expect(await query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    await snapshotOf("reader", 4);
    holder.receive({
      id,
      message: {
        t: "visible",
        version: 4,
        table: "cards",
        rows: [
          ["a", 1],
          ["b", 1],
          ["c", 1],
          ["d", 4],
        ],
      },
    });
    expect(await query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    holder.receive({
      id,
      message: {
        t: "delta",
        from: 4,
        to: 4,
        applied: [],
        tables: [{ table: "cards", upsert: { columns: READER_CARD_COLUMNS, ids: ["d"], rows: [["d", "mia", "new", 0]] }, remove: [] }],
      },
    });
    expect(await query("cards.mine")).toMatchObject({ local: true, value: [{ id: "a" }, { id: "b" }, { id: "d" }] });
  });

  it("follows the replica: a delta's rows and version show in the next answer", async () => {
    await snapshotOf("reader", 4);
    holder.receive({
      id,
      message: {
        t: "delta",
        from: 4,
        to: 6,
        applied: [],
        tables: [{ table: "cards", upsert: { columns: READER_CARD_COLUMNS, ids: ["a"], rows: [["a", "mia", "the house", 0]] }, remove: ["b"] }],
      },
    });
    expect(await query("cards.mine")).toEqual({ local: true, value: [{ id: "a", body: "the house" }], tables: ["cards"], version: 6, point: expect.any(Object) });
  });

  it("has no answer for a kind without device code", async () => {
    const disk = diskFiles(sqlite3);
    const bare = new ReplicaHolder({
      openStore: (mode) => ReplicaStore.open({ mode, sqlite3, files: disk.files }, storeConfig),
      fetch: () => Promise.reject(new Error("no network here")),
      loadRunner: async () => null,
    });
    const opened = await bare.open({ person: "mia", object: { kind: "calendar", name: "c1", schemaVersion: SCHEMA, migrations }, mode: "saved" });
    expect(await bare.query({ id: opened.id, method: "cards.mine", args: {}, caller: MIA })).toEqual({ local: false, reason: "no-method" });
  });
});

describe("the host's device code", () => {
  it("opens a replica from the spec its device code names, as a holder does when sync starts", async () => {
    const code = deviceCode({ deck: async () => runner });
    const disk = diskFiles(sqlite3);
    const fresh = new ReplicaHolder({
      openStore: (mode) => ReplicaStore.open({ mode, sqlite3, files: disk.files }, storeConfig),
      fetch: async () => Response.json({ error: { code: "not_found" } }, { status: 404 }),
      loadRunner: (kind) => code.load(kind),
    });
    const spec = await code.spec("deck", "deck-1");
    expect(spec).toMatchObject({ kind: "deck", name: "deck-1", schemaVersion: SCHEMA, instant: ["cards.create", "cards.setBody", "comments.write"] });
    const opened = await fresh.open({ person: "mia", object: spec, mode: "saved" });
    expect(opened).toMatchObject({ created: true, version: null });
    expect(fresh.syncMessage({ id: opened.id })).toMatchObject({ t: "sync", schema: SCHEMA, version: null });
    await fresh.close();
  });
});
