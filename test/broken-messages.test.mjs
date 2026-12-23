import { beforeAll, describe, expect, it, vi } from "vitest";
import { ReplicaStore } from "../src/browser/index.ts";
import { ReplicaWrites } from "../src/browser/instant-writes.ts";
import { MAX_SYNC_ROW_IDS, parseSyncClientMessage } from "../src/core/index.ts";
import { random } from "./simulation/world.mjs";
import { broken } from "./support/broken.mjs";
import { diskFiles, label, migrations, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "./support/replicas.mjs";
import { loadSqlite, storeConfig } from "./support/replica/cards.mjs";
import { fakeClock, hubFixture, untilRetried } from "./support/transport/fixture.mjs";
import { PERSON } from "./support/transport/test-hub.mjs";

// Messages with fields missing or of another type, thousands of them, each
// from a seed. What a device sends is anyone's to write; what a server sends
// is a bug when it is broken, and must not spoil the replica.

const RUNS = 4_000;

describe("a device's messages", () => {
  const good = [
    { t: "sync", protocol: 1, schema: "6.29ef6bb0776b02a8:member", version: 12, n: 3 },
    { t: "sync", protocol: 1, schema: "6.29ef6bb0776b02a8", version: null },
    { t: "rows", table: "card_tags", ids: ['["a","pet"]', "b", "c"] },
  ];

  it("are refused, or read as exactly what they may be", () => {
    let refused = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = random(seed);
      const message = broken(good[seed % good.length], r);
      let read;
      try {
        read = parseSyncClientMessage(message);
      } catch (error) {
        expect(error, `seed ${seed}`).toBeInstanceOf(Error);
        refused++;
        continue;
      }
      // Reading it again changes nothing: nothing odd got through.
      expect(parseSyncClientMessage(read), `seed ${seed}`).toEqual(read);
      if (read.t === "sync") {
        expect(Object.keys(read).filter((key) => !["t", "protocol", "schema", "version", "n"].includes(key))).toEqual([]);
        expect(Number.isSafeInteger(read.protocol) && (read.version === null || Number.isSafeInteger(read.version)), `seed ${seed}`).toBe(true);
      } else {
        expect(Object.keys(read)).toEqual(["t", "table", "ids"]);
        expect(read.ids.length > 0 && read.ids.length <= MAX_SYNC_ROW_IDS && read.ids.every((id) => typeof id === "string"), `seed ${seed}`).toBe(true);
      }
    }
    expect(refused).toBeGreaterThan(RUNS / 4);
    expect(refused).toBeLessThan(RUNS);
  });
});

describe("a server's messages", () => {
  let sqlite3;
  beforeAll(async () => {
    sqlite3 = await loadSqlite();
  });

  const card = (id, body) => [id, "mia", body, 0];
  const delta = (from, to, id, body, applied = []) => ({
    t: "delta",
    from,
    to,
    tables: [{ table: "cards", upsert: { columns: READER_CARD_COLUMNS, ids: [id], rows: [card(id, body)] }, remove: ["gone"] }],
    applied,
  });
  const good = [
    [delta(5, 6, "a", "the new house")],
    [delta(5, 6, "b", "a car"), { t: "visible", version: 6, table: "card_tags", rows: [['["a","pet"]', 6]] }],
    [delta(5, 6, "a", "written", ["w1"]), { t: "answered", id: "w1", version: 6 }],
    [{ t: "refused", id: "w1", error: { code: "conflict" } }],
  ];
  const TABLES = ["cards", "card_tags", "card_comments", "scores", "notes", "_undo", "_pending"];

  it("change a replica whole or not at all, and leave it able to go on", async () => {
    const disk = diskFiles(sqlite3);
    const store = await ReplicaStore.open({ mode: "memory", sqlite3, files: disk.files }, storeConfig);
    let failed = 0;
    for (let seed = 1; seed <= RUNS / 4; seed++) {
      const r = random(seed);
      const replica = await store.openReplica({ person: "mia", object: { kind: "deck", name: `d${seed}` }, schemaVersion: SCHEMA, migrations });
      replica.applySnapshot({ schema: label("reader"), version: 5, tables: [{ table: "cards", columns: READER_CARD_COLUMNS, ids: ["a"], rows: [card("a", "house")] }] });
      const writes = new ReplicaWrites(replica);
      const state = () => JSON.stringify([replica.version, replica.savedVersion, replica.pending, writes.ids, TABLES.map((table) => rowsOf(replica.db, table))]);
      const before = state();
      const batch = good[seed % good.length].map((message) => (r() < 0.7 ? broken(message, r) : message));
      try {
        writes.drain(null, batch);
      } catch (error) {
        expect(error, `seed ${seed}`).toBeInstanceOf(Error);
        expect(state(), `seed ${seed}: it failed halfway`).toBe(before);
        failed++;
      }
      // A whole snapshot always puts it right.
      expect(replica.applySnapshot({ schema: label("reader"), version: 9, tables: [{ table: "cards", columns: READER_CARD_COLUMNS, ids: ["z"], rows: [card("z", "right")] }] }).status).toBe("applied");
      expect(rowsOf(replica.db, "cards").map((row) => row[0]), `seed ${seed}`).toEqual(["z"]);
      expect(replica.version).toBe(9);
      replica.close();
    }
    store.close();
    expect(failed).toBeGreaterThan(RUNS / 40);
  }, 60_000);
});

describe("a server's messages on a socket", () => {
  const f = hubFixture();

  it("never stop the hub: the device asks again and gets current", async () => {
    const on = await f.ready();
    fakeClock();
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed);
      const { version } = f.board;
      const good = [
        { t: "delta", from: version, to: version + 1, tables: [{ table: "cards", upsert: { columns: ["id"], ids: ["a"], rows: [["a"]] }, remove: [] }], applied: ["w1"], changed: ["cards"] },
        { t: "visible", version, table: "cards", rows: [["a", 1]] },
        { t: "mutResult", id: "w1", value: null, version },
        { t: "error", id: "w1", error: { code: "conflict" } },
        { t: "authOk", exp: 1, now: 1 },
      ];
      f.board.broadcast(broken(good[seed % good.length], r));
      if (seed % 20 === 0) await vi.advanceTimersByTimeAsync(1_000);
    }
    f.board.commit({ upsert: [["b", PERSON, "after", 0]] });
    await untilRetried(async () => {
      expect(on.status()).toEqual({ phase: "current", version: f.board.version });
      expect((await on.query("cards.get", { id: "b" })).value?.body).toBe("after");
    }, 20_000);
  }, 60_000);
});
