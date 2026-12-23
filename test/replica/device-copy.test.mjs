import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CopyStore, CopyTableError, rowIdSql } from "../../src/browser/index.ts";
import { MAX_SYNC_ROW_IDS } from "../../src/core/index.ts";
import { diskFiles, EDITOR_CARD_COLUMNS, label, migrations, OTHER_SCHEMA, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/copies.mjs";
import { loadSqlite, storeConfig } from "../support/replica/cards.mjs";

// Applying the server's sync messages to a replica, on real SQLite WebAssembly.

it("preserves the copy's trigger qualifiers and empty-key expression", () => {
  expect(rowIdSql([])).toBe("json_array()");
  expect(rowIdSql(["id"], "NEW")).toBe('CAST(NEW."id" AS TEXT)');
  expect(rowIdSql(["member", "week"], "OLD")).toBe('json_array(OLD."member", OLD."week")');
});

let sqlite3;
let disk;
let store;
let copy;
const DECK = { kind: "deck", name: "home" };
const open = () => store.openCopy({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations });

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
  store = await CopyStore.open({ mode: "saved", sqlite3, files: disk.files }, storeConfig);
  copy = await open();
});

/** Closes the copy and opens it again from its saved bytes. */
async function reopen() {
  copy.close();
  copy = await open();
}

describe("snapshot", () => {
  it("replaces every listed table's rows and saves the label and version", async () => {
    expect(rowsOf(copy.db, "scores")).toEqual([["seed", 1, 0]]);
    expect(copy.applySnapshot(snapshot(7, [["a", "mia", "house", 0]]))).toEqual({
      status: "applied",
      version: 7,
      tables: ["cards", "card_tags", "scores"],
    });
    // `secret` isn't sent to readers and takes its default. `hint` stays null.
    expect(rowsOf(copy.db, "cards")).toEqual([["a", "mia", "house", null, 0, ""]]);
    expect(rowsOf(copy.db, "card_tags")).toEqual([["a", "pet"]]);
    expect(rowsOf(copy.db, "scores")).toEqual([]);
    // A column the role isn't sent that is NOT NULL without a default is filled.
    copy.applyDelta(delta(7, 7, [upsert("scores", ["member", "week"], [["ivy", 2]], ['["ivy",2]'])]));
    expect(rowsOf(copy.db, "scores")).toEqual([["ivy", 2, 0]]);
    copy.applyDelta(delta(7, 7, [removal("scores", ['["ivy",2]'])]));

    expect(applied(copy.applySnapshot(snapshot(9, [["b", "mia", "car", 1]]))).tables).toEqual(["cards", "card_tags"]);
    expect(rowsOf(copy.db, "cards")).toEqual([["b", "mia", "car", null, 1, ""]]);

    await reopen();
    expect(copy.label).toBe(label("reader"));
    expect([copy.version, copy.savedVersion]).toEqual([9, 9]);
    expect(copy.syncMessage()).toEqual({ t: "sync", protocol: 1, schema: label("reader"), version: 9 });
  });

  it("replaces previously visible values with server masks even when columns change order", async () => {
    const columns = ["id", "hint", "body", "owner", "archived"];
    applied(
      copy.applySnapshot({
        schema: label("reader"),
        version: 1,
        tables: [{ table: "cards", columns, ids: ["a"], rows: [["a", "a hint", "house", "ivy", 0]] }],
      }),
    );
    expect(rowsOf(copy.db, "cards")).toEqual([["a", "ivy", "house", "a hint", 0, ""]]);
    const masked = upsert("cards", ["id", "archived", "body", "owner", "hint"], [["a", 1, "", "ivy", null]]);
    applied(copy.applyDelta(delta(1, 2, [masked])));
    applied(copy.applyDelta(delta(2, 3, [])));
    await reopen();
    expect(copy.savedVersion).toBe(2);
    expect(rowsOf(copy.db, "cards")).toEqual([["a", "ivy", "", null, 1, ""]]);
    store.close();
  });

  it("asks for a catch-up in several deltas from its beginning when the list after it never came", async () => {
    applied(copy.applySnapshot(snapshot(3, [["a", null, "house", 0]])));
    // Only the last delta moves the version, and the lists about all of them follow it.
    applied(copy.applyDelta(delta(3, 3, [upsert("cards", READER_CARD_COLUMNS, [["b", null, "sun", 0]])])));
    applied(copy.applyDelta(delta(3, 9, [])));
    expect(copy.version).toBe(9);
    await reopen();
    expect(copy.syncMessage()).toMatchObject({ version: 3 });
  });

  it("empties every table, listed or not, when the label names another role", () => {
    copy.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    copy.db.exec("INSERT INTO card_comments (id, card_id, body) VALUES (1, 'a', 'nice')");
    const editor = {
      schema: label("editor"),
      version: 4,
      tables: [{ table: "cards", columns: EDITOR_CARD_COLUMNS, ids: ["c"], rows: [["c", null, "sun", "bright", 0, "x"]] }],
    };
    expect(applied(copy.applySnapshot(editor)).tables.sort()).toEqual(["card_comments", "card_tags", "cards"]);
    expect(rowsOf(copy.db, "cards")).toEqual([["c", null, "sun", "bright", 0, "x"]]);
    expect(rowsOf(copy.db, "card_tags")).toEqual([]);
    expect(rowsOf(copy.db, "card_comments")).toEqual([]);
  });

  it("empties the copy instead of applying a snapshot built for another schema", async () => {
    copy.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    expect(copy.applySnapshot({ ...snapshot(5, [["b", null, "car", 0]]), schema: label("reader", OTHER_SCHEMA) })).toEqual({
      status: "schema-mismatch",
      schema: label("reader", OTHER_SCHEMA),
      expected: SCHEMA,
    });
    expect(rowsOf(copy.db, "cards")).toEqual([]);
    await reopen();
    expect(copy.syncMessage()).toEqual({ t: "sync", protocol: 1, schema: SCHEMA, version: null });
  });

  it("applies nothing when a table or column is unknown", () => {
    copy.applySnapshot(snapshot(3, [["a", null, "house", 0]]));
    expect(() => copy.applySnapshot(snapshot(4, [], [{ table: "_copy", columns: ["id"], ids: ["1"], rows: [[1]] }]))).toThrow(CopyTableError);
    expect(() => copy.applySnapshot(snapshot(4, [], [{ table: "cards", columns: ["id", "nope"], ids: ["x"], rows: [["x", 1]] }]))).toThrow(/no column "nope"/);
    expect(rowsOf(copy.db, "cards")).toEqual([["a", null, "house", null, 0, ""]]);
    expect(copy.version).toBe(3);
  });
});

describe("delta", () => {
  beforeEach(() => {
    copy.applySnapshot(
      snapshot(10, [
        ["a", "mia", "house", 0],
        ["b", "mia", "car", 0],
      ]),
    );
    copy.syncMessage();
  });

  it("removes, then upserts, and returns the person's applied mutations", () => {
    const result = copy.applyDelta(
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
    expect(rowsOf(copy.db, "cards").map((row) => row.slice(0, 5))).toEqual([
      ["a", "mia", "the house", null, 1],
      ["c", "mia", "sun", null, 0],
    ]);
  });

  it("is out of step when it doesn't start at the copy's version, and applies nothing", () => {
    expect(copy.applyDelta(delta(11, 12, [removal("cards", ["a"])]))).toEqual({ status: "out-of-step", from: 11, expected: 10 });
    expect(rowsOf(copy.db, "cards")).toHaveLength(2);
    expect(copy.version).toBe(10);
  });

  it("applies a delta with from equal to to (a split change's rest, a rows answer) whatever the version, without moving it", () => {
    expect(copy.applyDelta(delta(10, 11, [upsert("cards", READER_CARD_COLUMNS, [["c", null, "sun", 0]])])).status).toBe("applied");
    expect(copy.applyDelta(delta(11, 11, [upsert("cards", READER_CARD_COLUMNS, [["d", null, "town", 0]])], ["big"]))).toMatchObject({
      status: "applied",
      applied: ["big"],
      version: 11,
    });
    expect(copy.applyDelta(delta(4, 4, [upsert("cards", READER_CARD_COLUMNS, [["e", null, "ø", 0]])])).status).toBe("applied");
    expect(copy.version).toBe(11);
    expect(rowsOf(copy.db, "cards").map(([id]) => id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("ignores removals of rows the copy doesn't hold", () => {
    expect(copy.applyDelta(delta(10, 11, [removal("cards", ["zz", "b"])]))).toMatchObject({ status: "applied", tables: ["cards"] });
    expect(copy.applyDelta(delta(11, 12, [removal("cards", ["zz"])]))).toMatchObject({ status: "applied", tables: [] });
    expect(rowsOf(copy.db, "cards").map(([id]) => id)).toEqual(["a"]);
  });

  it("names rows by composite, integer and mixed keys as the object's change log does", () => {
    copy.applyDelta(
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
      copy.applyDelta(
        delta(11, 12, [
          removal("card_tags", ['["a","pet"]', '["b","road"]']),
          // An integer key arrives as text.
          removal("card_comments", ["1"]),
          removal("scores", ['["s1",2]', '["s1","2"]']),
        ]),
      ),
    ).toMatchObject({ status: "applied", tables: ["card_tags", "card_comments", "scores"] });
    expect(rowsOf(copy.db, "card_tags")).toEqual([["a", "home"]]);
    expect(rowsOf(copy.db, "card_comments")).toEqual([[2, null, "good"]]);
    expect(rowsOf(copy.db, "scores")).toEqual([["s1", 1, 5]]);
    // Upserting an integer-keyed row again replaces it rather than adding one.
    copy.applyDelta(delta(12, 13, [upsert("card_comments", ["id", "card_id", "body"], [[2, "a", "good enough"]])]));
    expect(rowsOf(copy.db, "card_comments")).toEqual([[2, "a", "good enough"]]);
  });

  it("drops a held row that clashes on a unique index with a row the object sends", () => {
    // b's body moves to c on the server; the copy hasn't heard b leave yet.
    copy.applyDelta(delta(10, 11, [upsert("cards", READER_CARD_COLUMNS, [["c", null, "car", 0]])]));
    expect(rowsOf(copy.db, "cards").map(([id, , body]) => [id, body])).toEqual([
      ["a", "house"],
      ["c", "car"],
    ]);
  });

  it("keeps every row of a unique index whose column the role isn't sent", async () => {
    // Readers get notes without entry_key: a shared filler would make one owner's notes clash, keeping only the last.
    const columns = ["id", "owner", "body"];
    copy.applySnapshot(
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
    copy.applyDelta(delta(20, 21, [upsert("notes", columns, [["n3", "ivy", "Three"]])]));
    copy.applyDelta(delta(21, 22, [upsert("notes", columns, [["n1", "ivy", "One again"]])]));
    expect(rowsOf(copy.db, "notes").map(([id, , , body]) => [id, body])).toEqual([
      ["n1", "One again"],
      ["n2", "Two"],
      ["n3", "Three"],
    ]);
    await reopen();
    expect(rowsOf(copy.db, "notes")).toHaveLength(3);
  });

  it("applies nothing of a delta that fails part-way", () => {
    expect(() => copy.applyDelta(delta(10, 11, [removal("cards", ["a"]), removal("nope", ["x"])]))).toThrow(CopyTableError);
    expect(rowsOf(copy.db, "cards")).toHaveLength(2);
    expect(copy.version).toBe(10);
  });

  it("saves the version a commit's last message is known to have come by: the from of the next delta", async () => {
    copy.applyDelta(delta(10, 11, [removal("cards", ["a"])]));
    expect([copy.version, copy.savedVersion]).toEqual([11, 10]);
    copy.applyDelta(delta(11, 12, []));
    expect([copy.version, copy.savedVersion]).toEqual([12, 11]);
    await reopen();
    // Rows as they were applied; the next sync replays from 11.
    expect(rowsOf(copy.db, "cards").map(([id]) => id)).toEqual(["b"]);
    expect(copy.syncMessage()).toMatchObject({ version: 11 });
    expect(copy.applyDelta(delta(11, 12, [removal("cards", ["a"])])).status).toBe("applied");
  });

  it("is out of step before the copy has a snapshot", async () => {
    copy.close();
    disk.files.remove(copy.path);
    copy = await open();
    expect(copy.applyDelta(delta(0, 1, []))).toEqual({ status: "out-of-step", from: 0, expected: null });
    expect(copy.applyVisible(visible(1, "cards", []))).toEqual({ status: "out-of-step", version: 1, expected: null });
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
    copy.applySnapshot(snapshot(1, [["a", "ivy", "house", 0]]));
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(copy.syncMessage()).toEqual({ t: "sync", protocol: 1, schema: label("reader"), version: 1 });
      applied(copy.receive(first));
      if (attempt === 2 || cut !== "split") {
        applied(copy.receive(tail));
        applied(copy.receive(tail));
        if (attempt === 2 || cut === "waiting-for-rows") {
          expect(applied(copy.applyVisible(membership)).rows).toEqual([{ t: "rows", table: "cards", ids: ["d"] }]);
        }
      }
      if (attempt < 2) await reopen();
    }
    applied(copy.receive(answer));
    applied(copy.receive(delta(2, 3, [])));
    expect([copy.pending, copy.savedVersion]).toEqual([0, 2]);
    await reopen();
    const fresh = await store.openCopy({ person: "mia", object: { ...DECK, name: "fresh" }, schemaVersion: SCHEMA, migrations });
    fresh.applySnapshot(
      snapshot(2, [
        ["b", "ivy", "car", 0],
        ["c", "ivy", "cat", 0],
        ["d", "ivy", "fish", 0],
      ]),
    );
    expect(copy.syncMessage()).toEqual(fresh.syncMessage());
    for (const table of ["cards", "card_tags", "scores"]) expect(rowsOf(copy.db, table)).toEqual(rowsOf(fresh.db, table));
    store.close();
  });

  it("rolls back both the SQL header and in-memory resume state on failure", async () => {
    copy.applySnapshot(snapshot(1, [["a", "ivy", "house", 0]]));
    applied(copy.receive(first));
    applied(copy.receive(tail));
    applied(copy.receive(membership));
    const before = rowsOf(copy.db, "cards");
    expect(() =>
      copy.inTransaction(() => {
        applied(copy.receive(answer));
        applied(copy.receive(delta(2, 3, [])));
        expect([copy.pending, copy.version, copy.savedVersion]).toEqual([0, 3, 2]);
        throw new Error("interrupted batch");
      }),
    ).toThrow("interrupted batch");
    expect([copy.pending, copy.version, copy.savedVersion]).toEqual([1, 2, 1]);
    expect(rowsOf(copy.db, "cards")).toEqual(before);
    expect(applied(copy.applyVisible(membership)).rows).toEqual([]);
    await reopen();
    expect(copy.syncMessage()).toMatchObject({ version: 1, schema: label("reader") });
    expect(rowsOf(copy.db, "cards")).toEqual(before);
    store.close();
  });
});

describe("visible", () => {
  beforeEach(() => {
    copy.applySnapshot(
      snapshot(10, [
        ["a", "mia", "house", 0],
        ["b", "mia", "car", 0],
      ]),
    );
    copy.syncMessage();
  });

  it("drops held rows not listed and asks for rows the copy lacks", () => {
    copy.applyDelta(delta(10, 11, []));
    const result = copy.applyVisible(
      visible(11, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 11],
      ]),
    );
    expect(result).toEqual({ status: "applied", version: 11, tables: [], rows: [{ t: "rows", table: "card_tags", ids: ['["c","shelter"]'] }] });
    expect(copy.applyVisible(visible(11, "cards", [["b", 3]]))).toEqual({ status: "applied", version: 11, tables: ["cards"], rows: [] });
    expect(rowsOf(copy.db, "cards").map(([id]) => id)).toEqual(["b"]);
  });

  it("asks again for a held row listed at a version past the list's own, and is whole once it came", () => {
    copy.applyDelta(delta(10, 11, []));
    const list = visible(11, "cards", [
      ["a", 12],
      ["b", 3],
    ]);
    expect(copy.applyVisible(list).rows).toEqual([{ t: "rows", table: "cards", ids: ["a"] }]);
    expect(copy.savedVersion).toBe(10);
    copy.applyDelta(delta(11, 11, [{ table: "cards", upsert: { columns: ["id", "owner", "body", "archived"], ids: ["a"], rows: [["a", "mia", "hidden", 0]] }, remove: [] }]));
    expect(copy.pending).toBe(0);
    copy.applyDelta(delta(11, 12, []));
    expect(copy.savedVersion).toBe(11);
  });

  it("holds the saved version until every asked row has come, across reopening", async () => {
    copy.applyDelta(delta(10, 11, []));
    copy.applyDelta(delta(11, 12, []));
    expect(copy.savedVersion).toBe(11);
    copy.applyVisible(
      visible(12, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 12],
        ['["d","town"]', 12],
      ]),
    );
    expect(copy.pending).toBe(2);
    // A later commit moves what the rows show, not what is saved.
    copy.applyDelta(delta(12, 13, []));
    expect([copy.version, copy.savedVersion]).toEqual([13, 11]);
    // The rows answer, at the current version.
    copy.applyDelta(
      delta(13, 13, [{ table: "card_tags", upsert: { columns: ["card_id", "tag"], ids: ['["c","shelter"]'], rows: [["c", "shelter"]] }, remove: [] }]),
    );
    expect([copy.pending, copy.savedVersion]).toEqual([1, 11]);
    await reopen();
    // A copy closed with rows still out resumes from before the visible that asked for them.
    expect(copy.syncMessage()).toMatchObject({ version: 11 });
    expect(copy.pending).toBe(0);

    copy.applyDelta(delta(11, 12, []));
    copy.applyVisible(
      visible(12, "card_tags", [
        ['["a","pet"]', 4],
        ['["c","shelter"]', 12],
        ['["d","town"]', 12],
      ]),
    );
    // An asked ID the person may no longer hold comes back as a removal.
    copy.applyDelta(delta(12, 12, [{ table: "card_tags", upsert: { columns: ["card_id", "tag"], ids: [], rows: [] }, remove: ['["d","town"]'] }]));
    expect([copy.pending, copy.version, copy.savedVersion]).toEqual([0, 12, 11]);
    copy.applyDelta(delta(12, 13, []));
    expect(copy.savedVersion).toBe(12);
  });

  it("asks again for rows held from before a catch-up that went past the change log", () => {
    // The log no longer reaches 10: visible for every table, at 20, and no deltas.
    expect(
      applied(
        copy.applyVisible(
          visible(20, "cards", [
            ["a", 8],
            ["b", 15],
          ]),
        ),
      ).rows,
    ).toEqual([{ t: "rows", table: "cards", ids: ["b"] }]);
    // The second table is compared with 10 too, though the version already shows 20.
    expect(applied(copy.applyVisible(visible(20, "card_tags", [['["a","pet"]', 12]]))).rows).toEqual([{ t: "rows", table: "card_tags", ids: ['["a","pet"]'] }]);
    expect([copy.version, copy.savedVersion, copy.pending]).toEqual([20, 10, 2]);
    copy.applyDelta(delta(20, 20, [upsert("cards", READER_CARD_COLUMNS, [["b", "mia", "the car", 0]])]));
    copy.applyDelta(delta(20, 20, [upsert("card_tags", ["card_id", "tag"], [["a", "pet"]], ['["a","pet"]'])]));
    // The lists came in one go and every row asked for is here: the catch-up is whole.
    expect([copy.pending, copy.savedVersion]).toEqual([0, 20]);
    copy.applyDelta(delta(20, 21, []));
    expect(copy.savedVersion).toBe(20);
    // Back in step, held rows are current: only missing ones are asked for.
    expect(
      applied(
        copy.applyVisible(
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
    applied(copy.applyVisible(visible(20, "cards", [["a", 8]])));
    applied(copy.applyVisible(visible(20, "card_tags", [])));
    expect([copy.version, copy.savedVersion, copy.pending]).toEqual([20, 10, 0]);
    copy.applyDelta(delta(20, 20, []));
    expect(copy.savedVersion).toBe(20);
  });

  it("goes on waiting for a row asked for when a commit in between makes the one held look current", () => {
    expect(applied(copy.applyVisible(visible(20, "cards", [["a", 15]]))).rows).toEqual([{ t: "rows", table: "cards", ids: ["a"] }]);
    // Before the answer: a commit elsewhere, and the list of cards again since its rule reads what was written.
    copy.applyDelta(delta(20, 21, []));
    expect(applied(copy.applyVisible(visible(21, "cards", [["a", 15]]))).rows).toEqual([]);
    expect([copy.pending, copy.savedVersion]).toEqual([1, 10]);
    copy.applyDelta(delta(21, 21, [upsert("cards", READER_CARD_COLUMNS, [["a", "mia", "the new house", 0]])]));
    expect(copy.pending).toBe(0);
  });

  it("asks once for a row a later visible lists again, and splits long lists", () => {
    copy.applyDelta(delta(10, 11, []));
    expect(applied(copy.applyVisible(visible(11, "card_tags", [['["c","shelter"]', 11]]))).rows).toHaveLength(1);
    expect(
      applied(
        copy.applyVisible(
          visible(11, "card_tags", [
            ['["c","shelter"]', 11],
            ['["d","town"]', 11],
          ]),
        ),
      ).rows,
    ).toEqual([{ t: "rows", table: "card_tags", ids: ['["d","town"]'] }]);
    const many = Array.from({ length: MAX_SYNC_ROW_IDS + 10 }, (_, index) => [`n${index}`, 11]);
    const { rows } = applied(copy.applyVisible(visible(11, "cards", many)));
    expect(rows.map((message) => message.ids.length)).toEqual([MAX_SYNC_ROW_IDS, 10]);
    // Every held card was unlisted.
    expect(rowsOf(copy.db, "cards")).toEqual([]);
  });

  it("is out of step for an older version", () => {
    copy.applyDelta(delta(10, 11, []));
    expect(copy.applyVisible(visible(10, "cards", []))).toEqual({ status: "out-of-step", version: 10, expected: 11 });
    expect(rowsOf(copy.db, "cards")).toHaveLength(2);
  });

  it("starts again from the saved version on sync, forgetting rows asked on the old socket", () => {
    copy.applyDelta(delta(10, 11, []));
    copy.applyVisible(visible(11, "card_tags", [['["c","shelter"]', 11]]));
    expect(copy.syncMessage()).toEqual({ t: "sync", protocol: 1, schema: label("reader"), version: 10 });
    expect([copy.version, copy.pending]).toEqual([10, 0]);
    expect(copy.receive(delta(10, 11, [])).status).toBe("applied");
  });
});
