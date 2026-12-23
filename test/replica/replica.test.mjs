import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ReplicaStore, ReplicaTableError } from "../../src/browser/index.ts";
import { rowIdSql } from "../../src/browser/replica-tables.ts";
import { MAX_SYNC_ROW_IDS } from "../../src/core/index.ts";
import { diskFiles, EDITOR_CARD_COLUMNS, label, migrations, OTHER_SCHEMA, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/replicas.mjs";
import { loadSqlite, storeConfig } from "../support/replica/cards.mjs";

// Applying the server's sync messages to a replica, on real SQLite WebAssembly.

it("preserves the replica's trigger qualifiers and empty-key expression", () => {
  expect(rowIdSql([])).toBe("json_array()");
  expect(rowIdSql(["id"], "NEW")).toBe('CAST(NEW."id" AS TEXT)');
  expect(rowIdSql(["member", "week"], "OLD")).toBe('json_array(OLD."member", OLD."week")');
});

let sqlite3;
let disk;
let store;
let replica;
const DECK = { kind: "deck", name: "home" };
const open = () => store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations });

const snapshot = (version, cards, extra = []) => ({
  schema: label("reader"),
  version,
  tables: [
    { table: "cards", columns: READER_CARD_COLUMNS, ids: cards.map((row) => String(row[0])), rows: cards },
    { table: "card_tags", columns: ["card_id", "tag"], ids: ['["a","pet"]'], rows: [["a", "pet"]] },
    { table: "scores", columns: ["member", "week", "points"], ids: [], rows: [] },
    ...extra,
  ],
});

const delta = (from, to, tables, applied = []) => ({ t: "delta", from, to, tables, applied });
const upsert = (table, columns, rows, ids = rows.map((row) => String(row[0]))) => ({ table, upsert: { columns, ids, rows }, remove: [] });
const removal = (table, ids) => ({ table, upsert: { columns: [], ids: [], rows: [] }, remove: ids });
const visible = (version, table, rows) => ({ t: "visible", version, table, rows });

function applied(result) {
  if (result.status !== "applied") throw new Error(`Not applied: ${JSON.stringify(result)}`);
  return result;
}

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(async () => {
  disk = diskFiles(sqlite3);
  store = await ReplicaStore.open({ mode: "saved", sqlite3, files: disk.files }, storeConfig);
  replica = await open();
});

/** Closes the replica and opens it again from its saved bytes. */
async function reopen() {
  replica.close();
  replica = await open();
}

describe("snapshot", () => {
  it("replaces every listed table's rows and saves the label and version", async () => {
    expect(rowsOf(replica.db, "scores")).toEqual([["seed", 1, 0]]);
    expect(replica.applySnapshot(snapshot(7, [["a", "mia", "house", 0]]))).toEqual({
      status: "applied",
      version: 7,
      // The first one: every table it has, whatever the snapshot brings.
      tables: expect.arrayContaining(["cards", "card_tags", "scores", "card_comments"]),
    });
    // `secret` isn't sent to readers and takes its default. `hint` stays null.
    expect(rowsOf(replica.db, "cards")).toEqual([["a", "mia", "house", null, 0, ""]]);
    expect(rowsOf(replica.db, "card_tags")).toEqual([["a", "pet"]]);
    expect(rowsOf(replica.db, "scores")).toEqual([]);
    // A column the role isn't sent that is NOT NULL without a default is filled.
    replica.applyDelta(delta(7, 7, [upsert("scores", ["member", "week"], [["ivy", 2]], ['["ivy",2]'])]));
    expect(rowsOf(replica.db, "scores")).toEqual([["ivy", 2, 0]]);
    replica.applyDelta(delta(7, 7, [removal("scores", ['["ivy",2]'])]));

    expect(applied(replica.applySnapshot(snapshot(9, [["b", "mia", "car", 1]]))).tables).toEqual(["cards", "card_tags"]);
    expect(rowsOf(replica.db, "cards")).toEqual([["b", "mia", "car", null, 1, ""]]);

    // Emptied, it may have shown any of its tables before: one that comes back without rows counts too.
    replica.reset();
    expect(applied(replica.applySnapshot(snapshot(9, []))).tables).toEqual(expect.arrayContaining(["cards", "card_tags"]));
    replica.applySnapshot(snapshot(9, [["b", "mia", "car", 1]]));

    await reopen();
    expect(replica.label).toBe(label("reader"));
    expect([replica.version, replica.savedVersion]).toEqual([9, 9]);
    expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: label("reader"), version: 9, life: null });
  });

  it("replaces previously visible values with server masks even when columns change order", async () => {
    const columns = ["id", "hint", "body", "owner", "archived"];
    applied(
      replica.applySnapshot({
        schema: label("reader"),
        version: 1,
        tables: [{ table: "cards", columns, ids: ["a"], rows: [["a", "a hint", "house", "ivy", 0]] }],
      }),
    );
    expect(rowsOf(replica.db, "cards")).toEqual([["a", "ivy", "house", "a hint", 0, ""]]);
    const masked = upsert("cards", ["id", "archived", "body", "owner", "hint"], [["a", 1, "", "ivy", null]]);
    applied(replica.applyDelta(delta(1, 2, [masked])));
    applied(replica.applyDelta(delta(2, 3, [])));
    await reopen();
    expect(replica.savedVersion).toBe(2);
    expect(rowsOf(replica.db, "cards")).toEqual([["a", "ivy", "", null, 1, ""]]);
    store.close();
  });

  it("empties every table, listed or not, when the label names another role", () => {
    replica.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    replica.db.exec("INSERT INTO card_comments (id, card_id, body) VALUES (1, 'a', 'nice')");
    const editor = {
      schema: label("editor"),
      version: 4,
      tables: [{ table: "cards", columns: EDITOR_CARD_COLUMNS, ids: ["c"], rows: [["c", null, "sun", "bright", 0, "x"]] }],
    };
    expect(applied(replica.applySnapshot(editor)).tables.sort()).toEqual(["card_comments", "card_tags", "cards"]);
    expect(rowsOf(replica.db, "cards")).toEqual([["c", null, "sun", "bright", 0, "x"]]);
    expect(rowsOf(replica.db, "card_tags")).toEqual([]);
    expect(rowsOf(replica.db, "card_comments")).toEqual([]);
  });

  it("empties the replica instead of applying a snapshot built for another schema", async () => {
    replica.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    expect(replica.applySnapshot({ ...snapshot(5, [["b", null, "car", 0]]), schema: label("reader", OTHER_SCHEMA) })).toEqual({
      status: "schema-mismatch",
      schema: label("reader", OTHER_SCHEMA),
      expected: SCHEMA,
    });
    expect(rowsOf(replica.db, "cards")).toEqual([]);
    await reopen();
    expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: SCHEMA, version: null, life: null });
  });

  it("applies nothing when a table or column is unknown", () => {
    replica.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    expect(() => replica.applySnapshot(snapshot(4, [], [{ table: "_replica", columns: ["id"], ids: ["1"], rows: [[1]] }]))).toThrow(ReplicaTableError);
    expect(() => replica.applySnapshot(snapshot(4, [], [{ table: "cards", columns: ["id", "nope"], ids: ["x"], rows: [["x", 1]] }]))).toThrow(/no column "nope"/);
    expect(rowsOf(replica.db, "cards")).toEqual([["a", null, "house", null, 0, ""]]);
    expect(replica.version).toBe(3);
  });
});

describe("delta", () => {
  beforeEach(() => {
    replica.applySnapshot(
      snapshot(10, [
        ["a", "mia", "house", 0],
        ["b", "mia", "car", 0],
      ]),
    );
    replica.syncMessage();
  });

  it("removes, then upserts, and returns the person's applied mutations", () => {
    const result = replica.applyDelta(
      delta(
        10,
        11,
        [
          {
            table: "cards",
            upsert: {
              columns: READER_CARD_COLUMNS,
              ids: ["c", "a"],
              rows: [
                ["c", "mia", "sun", 0],
                ["a", "mia", "the house", 1],
              ],
            },
            remove: ["b"],
          },
        ],
        ["write-1"],
      ),
    );
    expect(result).toEqual({ status: "applied", applied: ["write-1"], version: 11, tables: ["cards"] });
    expect(rowsOf(replica.db, "cards").map((row) => row.slice(0, 5))).toEqual([
      ["a", "mia", "the house", null, 1],
      ["c", "mia", "sun", null, 0],
    ]);
  });

  it("is out of step when it doesn't start at the replica's version, and applies nothing", () => {
    expect(replica.applyDelta(delta(11, 12, [removal("cards", ["a"])]))).toEqual({ status: "out-of-step", from: 11, expected: 10 });
    expect(rowsOf(replica.db, "cards")).toHaveLength(2);
    expect(replica.version).toBe(10);
  });

  it("applies a delta with from equal to to (a split change's rest, a rows answer) whatever the version, without moving it", () => {
    expect(replica.applyDelta(delta(10, 11, [upsert("cards", READER_CARD_COLUMNS, [["c", null, "sun", 0]])])).status).toBe("applied");
    expect(replica.applyDelta(delta(11, 11, [upsert("cards", READER_CARD_COLUMNS, [["d", null, "town", 0]])], ["big"]))).toMatchObject({
      status: "applied",
      applied: ["big"],
      version: 11,
    });
    expect(replica.applyDelta(delta(4, 4, [upsert("cards", READER_CARD_COLUMNS, [["e", null, "ø", 0]])])).status).toBe("applied");
    expect(replica.version).toBe(11);
    expect(rowsOf(replica.db, "cards").map(([id]) => id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("ignores removals of rows the replica doesn't hold", () => {
    expect(replica.applyDelta(delta(10, 11, [removal("cards", ["zz", "b"])]))).toMatchObject({ status: "applied", tables: ["cards"] });
    expect(replica.applyDelta(delta(11, 12, [removal("cards", ["zz"])]))).toMatchObject({ status: "applied", tables: [] });
    expect(rowsOf(replica.db, "cards").map(([id]) => id)).toEqual(["a"]);
  });

  it("names rows by composite, integer and mixed keys as the object's change log does", () => {
    replica.applyDelta(
      delta(10, 11, [
        upsert(
          "card_tags",
          ["card_id", "tag"],
          [
            ["a", "home"],
            ["b", "road"],
          ],
          ['["a","home"]', '["b","road"]'],
        ),
        upsert(
          "card_comments",
          ["id", "card_id", "body"],
          [
            [1, "a", "nice"],
            [2, null, "good"],
          ],
        ),
        upsert(
          "scores",
          ["member", "week", "points"],
          [
            ["s1", 1, 5],
            ["s1", 2, 7],
          ],
          ['["s1",1]', '["s1",2]'],
        ),
      ]),
    );
    expect(
      replica.applyDelta(
        delta(11, 12, [
          removal("card_tags", ['["a","pet"]', '["b","road"]']),
          // An integer key arrives as text.
          removal("card_comments", ["1"]),
          removal("scores", ['["s1",2]', '["s1","2"]']),
        ]),
      ),
    ).toMatchObject({ status: "applied", tables: ["card_tags", "card_comments", "scores"] });
    expect(rowsOf(replica.db, "card_tags")).toEqual([["a", "home"]]);
    expect(rowsOf(replica.db, "card_comments")).toEqual([[2, null, "good"]]);
    expect(rowsOf(replica.db, "scores")).toEqual([["s1", 1, 5]]);
    // Upserting an integer-keyed row again replaces it rather than adding one.
    replica.applyDelta(delta(12, 13, [upsert("card_comments", ["id", "card_id", "body"], [[2, "a", "good enough"]])]));
    expect(rowsOf(replica.db, "card_comments")).toEqual([[2, "a", "good enough"]]);
  });

  it("drops a held row that clashes on a unique index with a row the object sends", () => {
    // b's body moves to c on the server; the replica hasn't heard b leave yet.
    replica.applyDelta(delta(10, 11, [upsert("cards", READER_CARD_COLUMNS, [["c", null, "car", 0]])]));
    expect(rowsOf(replica.db, "cards").map(([id, , body]) => [id, body])).toEqual([
      ["a", "house"],
      ["c", "car"],
    ]);
  });

  it("keeps every row of a unique index whose column the role isn't sent", async () => {
    // Readers get notes without entry_key: a shared filler would make one owner's notes clash, keeping only the last.
    const columns = ["id", "owner", "body"];
    replica.applySnapshot(
      snapshot(
        20,
        [],
        [
          {
            table: "notes",
            columns,
            ids: ["n2", "n1"],
            rows: [
              ["n2", "ivy", "Two"],
              ["n1", "ivy", "One"],
            ],
          },
        ],
      ),
    );
    replica.applyDelta(delta(20, 21, [upsert("notes", columns, [["n3", "ivy", "Three"]])]));
    replica.applyDelta(delta(21, 22, [upsert("notes", columns, [["n1", "ivy", "One again"]])]));
    expect(rowsOf(replica.db, "notes").map(([id, , , body]) => [id, body])).toEqual([
      ["n1", "One again"],
      ["n2", "Two"],
      ["n3", "Three"],
    ]);
    await reopen();
    expect(rowsOf(replica.db, "notes")).toHaveLength(3);
  });

  it("applies nothing of a delta that fails part-way", () => {
    expect(() => replica.applyDelta(delta(10, 11, [removal("cards", ["a"]), removal("nope", ["x"])]))).toThrow(ReplicaTableError);
    expect(rowsOf(replica.db, "cards")).toHaveLength(2);
    expect(replica.version).toBe(10);
  });

  it("saves the version a commit's last message is known to have come by: the from of the next delta", async () => {
    replica.applyDelta(delta(10, 11, [removal("cards", ["a"])]));
    expect([replica.version, replica.savedVersion]).toEqual([11, 10]);
    replica.applyDelta(delta(11, 12, []));
    expect([replica.version, replica.savedVersion]).toEqual([12, 11]);
    await reopen();
    // Rows as they were applied; the next sync replays from 11.
    expect(rowsOf(replica.db, "cards").map(([id]) => id)).toEqual(["b"]);
    expect(replica.syncMessage()).toMatchObject({ version: 11 });
    expect(replica.applyDelta(delta(11, 12, [removal("cards", ["a"])])).status).toBe("applied");
  });

  it("is out of step before the replica has a snapshot", async () => {
    replica.close();
    disk.files.remove(replica.path);
    replica = await open();
    expect(replica.applyDelta(delta(0, 1, []))).toEqual({ status: "out-of-step", from: 0, expected: null });
    expect(replica.applyVisible(visible(1, "cards", []))).toEqual({ status: "out-of-step", version: 1, expected: null });
  });
});

describe("format 2 recovery", () => {
  const first = delta(1, 2, [upsert("cards", ["id", "body", "archived", "owner"], [["b", "car", 0, "ivy"]])]);
  const tail = delta(2, 2, [upsert("cards", READER_CARD_COLUMNS, [["c", "ivy", "cat", 0]])]);
  const membership = visible(2, "cards", [
    ["b", 2],
    ["c", 2],
    ["d", 2],
  ]);
  const answer = delta(2, 2, [upsert("cards", READER_CARD_COLUMNS, [["d", "ivy", "fish", 0]])]);

  it.each(["split", "before-visible", "waiting-for-rows"])("converges after two restarts at %s", async (cut) => {
    replica.applySnapshot(snapshot(1, [["a", "ivy", "house", 0]]));
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: label("reader"), version: 1, life: null });
      applied(replica.receive(first));
      if (attempt === 2 || cut !== "split") {
        applied(replica.receive(tail));
        applied(replica.receive(tail));
        if (attempt === 2 || cut === "waiting-for-rows") {
          expect(applied(replica.applyVisible(membership)).rows).toEqual([{ t: "rows", table: "cards", ids: ["d"] }]);
        }
      }
      if (attempt < 2) await reopen();
    }
    applied(replica.receive(answer));
    applied(replica.receive(delta(2, 3, [])));
    expect([replica.pending, replica.savedVersion]).toEqual([0, 2]);
    await reopen();
    const fresh = await store.openReplica({ person: "mia", object: { ...DECK, name: "fresh" }, schemaVersion: SCHEMA, migrations });
    fresh.applySnapshot(
      snapshot(2, [
        ["b", "ivy", "car", 0],
        ["c", "ivy", "cat", 0],
        ["d", "ivy", "fish", 0],
      ]),
    );
    expect(replica.syncMessage()).toEqual(fresh.syncMessage());
    for (const table of ["cards", "card_tags", "scores"]) expect(rowsOf(replica.db, table)).toEqual(rowsOf(fresh.db, table));
    store.close();
  });

  it("rolls back both the SQL header and in-memory resume state on failure", async () => {
    replica.applySnapshot(snapshot(1, [["a", "ivy", "house", 0]]));
    applied(replica.receive(first));
    applied(replica.receive(tail));
    applied(replica.receive(membership));
    const before = rowsOf(replica.db, "cards");
    expect(() =>
      replica.inTransaction(() => {
        applied(replica.receive(answer));
        applied(replica.receive(delta(2, 3, [])));
        expect([replica.pending, replica.version, replica.savedVersion]).toEqual([0, 3, 2]);
        throw new Error("interrupted batch");
      }),
    ).toThrow("interrupted batch");
    expect([replica.pending, replica.version, replica.savedVersion]).toEqual([1, 2, 1]);
    expect(rowsOf(replica.db, "cards")).toEqual(before);
    expect(applied(replica.applyVisible(membership)).rows).toEqual([]);
    await reopen();
    expect(replica.syncMessage()).toMatchObject({ version: 1, schema: label("reader") });
    expect(rowsOf(replica.db, "cards")).toEqual(before);
    store.close();
  });
});

describe("visible", () => {
  beforeEach(() => {
    replica.applySnapshot(
      snapshot(10, [
        ["a", "mia", "house", 0],
        ["b", "mia", "car", 0],
      ]),
    );
    replica.syncMessage();
  });

  it("drops held rows not listed and asks for rows the replica lacks", () => {
    replica.applyDelta(delta(10, 11, []));
    const result = replica.applyVisible(
      visible(11, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 11],
      ]),
    );
    expect(result).toEqual({ status: "applied", version: 11, tables: [], rows: [{ t: "rows", table: "card_tags", ids: ['["c","shelter"]'] }] });
    expect(replica.applyVisible(visible(11, "cards", [["b", 3]]))).toEqual({ status: "applied", version: 11, tables: ["cards"], rows: [] });
    expect(rowsOf(replica.db, "cards").map(([id]) => id)).toEqual(["b"]);
  });

  it("asks again for a held row listed at a version past the list's own, and is whole once it came", () => {
    replica.applyDelta(delta(10, 11, []));
    const list = visible(11, "cards", [
      ["a", 12],
      ["b", 3],
    ]);
    expect(applied(replica.applyVisible(list)).rows).toEqual([{ t: "rows", table: "cards", ids: ["a"] }]);
    expect(replica.savedVersion).toBe(10);
    applied(replica.applyDelta(delta(11, 11, [upsert("cards", READER_CARD_COLUMNS, [["a", "mia", "hidden", 0]])])));
    expect(replica.pending).toBe(0);
    applied(replica.applyDelta(delta(11, 12, [])));
    expect(replica.savedVersion).toBe(11);
  });

  it("holds the saved version until every asked row has come, across reopening", async () => {
    replica.applyDelta(delta(10, 11, []));
    replica.applyDelta(delta(11, 12, []));
    expect(replica.savedVersion).toBe(11);
    replica.applyVisible(
      visible(12, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 12],
        ['["d","town"]', 12],
      ]),
    );
    expect(replica.pending).toBe(2);
    // A later commit moves what the rows show, not what is saved.
    replica.applyDelta(delta(12, 13, []));
    expect([replica.version, replica.savedVersion]).toEqual([13, 11]);
    // The rows answer, at the current version.
    replica.applyDelta(
      delta(13, 13, [{ table: "card_tags", upsert: { columns: ["card_id", "tag"], ids: ['["c","shelter"]'], rows: [["c", "shelter"]] }, remove: [] }]),
    );
    expect([replica.pending, replica.savedVersion]).toEqual([1, 11]);
    await reopen();
    // A replica closed with rows still out resumes from before the visible that asked for them.
    expect(replica.syncMessage()).toMatchObject({ version: 11 });
    expect(replica.pending).toBe(0);

    replica.applyDelta(delta(11, 12, []));
    replica.applyVisible(
      visible(12, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 12],
        ['["d","town"]', 12],
      ]),
    );
    // An asked ID the person may no longer hold comes back as a removal.
    replica.applyDelta(delta(12, 12, [{ table: "card_tags", upsert: { columns: ["card_id", "tag"], ids: [], rows: [] }, remove: ['["d","town"]'] }]));
    expect([replica.pending, replica.version, replica.savedVersion]).toEqual([0, 12, 11]);
    replica.applyDelta(delta(12, 13, []));
    expect(replica.savedVersion).toBe(12);
  });

  it("asks again for rows held from before a catch-up that went past the change log", () => {
    // The log no longer reaches 10: visible for every table, at 20, and no deltas.
    expect(
      applied(
        replica.applyVisible(
          visible(20, "cards", [
            ["a", 8],
            ["b", 15],
          ]),
        ),
      ).rows,
    ).toEqual([{ t: "rows", table: "cards", ids: ["b"] }]);
    // The second table is compared with 10 too, though the version already shows 20.
    expect(applied(replica.applyVisible(visible(20, "card_tags", [['["a","pet"]', 12]]))).rows).toEqual([{ t: "rows", table: "card_tags", ids: ['["a","pet"]'] }]);
    expect([replica.version, replica.savedVersion, replica.pending]).toEqual([20, 10, 2]);
    replica.applyDelta(delta(20, 20, [upsert("cards", READER_CARD_COLUMNS, [["b", "mia", "the car", 0]])]));
    replica.applyDelta(delta(20, 20, [upsert("card_tags", ["card_id", "tag"], [["a", "pet"]], ['["a","pet"]'])]));
    // The lists came in one go and every row asked for is here: the catch-up is whole.
    expect([replica.pending, replica.savedVersion]).toEqual([0, 20]);
    replica.applyDelta(delta(20, 21, []));
    expect(replica.savedVersion).toBe(20);
    // Back in step, held rows are current: only missing ones are asked for.
    expect(
      applied(
        replica.applyVisible(
          visible(21, "cards", [
            ["a", 21],
            ["b", 21],
            ["n", 21],
          ]),
        ),
      ).rows,
    ).toEqual([{ t: "rows", table: "cards", ids: ["n"] }]);
  });

  it("is whole after a catch-up past the change log that leaves nothing to ask for, once the object says that was all", () => {
    applied(replica.applyVisible(visible(20, "cards", [["a", 8]])));
    applied(replica.applyVisible(visible(20, "card_tags", [])));
    expect([replica.version, replica.savedVersion, replica.pending]).toEqual([20, 10, 0]);
    replica.applyDelta(delta(20, 20, []));
    expect(replica.savedVersion).toBe(20);
  });

  it("goes on waiting for a row asked for when a commit in between makes the one held look current", () => {
    expect(applied(replica.applyVisible(visible(20, "cards", [["a", 15]]))).rows).toEqual([{ t: "rows", table: "cards", ids: ["a"] }]);
    // Before the answer: a commit elsewhere, and the list of cards again since its rule reads what was written.
    replica.applyDelta(delta(20, 21, []));
    expect(applied(replica.applyVisible(visible(21, "cards", [["a", 15]]))).rows).toEqual([]);
    expect([replica.pending, replica.savedVersion]).toEqual([1, 10]);
    replica.applyDelta(delta(21, 21, [upsert("cards", READER_CARD_COLUMNS, [["a", "mia", "the new house", 0]])]));
    expect(replica.pending).toBe(0);
  });

  it("asks once for a row a later visible lists again, and splits long lists", () => {
    replica.applyDelta(delta(10, 11, []));
    expect(applied(replica.applyVisible(visible(11, "card_tags", [['["c","shelter"]', 11]]))).rows).toHaveLength(1);
    expect(
      applied(
        replica.applyVisible(
          visible(11, "card_tags", [
            ['["c","shelter"]', 11],
            ['["d","town"]', 11],
          ]),
        ),
      ).rows,
    ).toEqual([{ t: "rows", table: "card_tags", ids: ['["d","town"]'] }]);
    const many = Array.from({ length: MAX_SYNC_ROW_IDS + 10 }, (_, index) => [`n${index}`, 11]);
    const { rows } = applied(replica.applyVisible(visible(11, "cards", many)));
    expect(rows.map((message) => message.ids.length)).toEqual([MAX_SYNC_ROW_IDS, 10]);
    // Every held card was unlisted.
    expect(rowsOf(replica.db, "cards")).toEqual([]);
  });

  it("is out of step for an older version", () => {
    replica.applyDelta(delta(10, 11, []));
    expect(replica.applyVisible(visible(10, "cards", []))).toEqual({ status: "out-of-step", version: 10, expected: 11 });
    expect(rowsOf(replica.db, "cards")).toHaveLength(2);
  });

  it("starts again from the saved version on sync, forgetting rows asked on the old socket", () => {
    replica.applyDelta(delta(10, 11, []));
    replica.applyVisible(visible(11, "card_tags", [['["c","shelter"]', 11]]));
    expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: label("reader"), version: 10, life: null });
    expect([replica.version, replica.pending]).toEqual([10, 0]);
    expect(replica.receive(delta(10, 11, [])).status).toBe("applied");
  });
});
