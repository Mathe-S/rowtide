import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ReplicaHolder, ReplicaStore, ReplicaWrites } from "../../src/browser/index.ts";
import { diskFiles, label, migrations, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/replicas.mjs";
import { cardsRunner as runner, loadSqlite, MIA, storeConfig } from "../support/replica/cards.mjs";

// Instant writes in a replica: the undo log, the rebase, confirming in place,
// and the holder undoing leftovers and running the hub's writes when it
// opens a replica. Cases test/writes.test.mjs already has stay there.

const DECK = { kind: "deck", name: "home" };
const NOW = Date.UTC(2026, 10, 14, 9);

const snapshot = (version) => ({
  schema: label("reader"),
  version,
  tables: [
    {
      table: "cards",
      columns: READER_CARD_COLUMNS,
      ids: ["a", "b", "c"],
      rows: [
        ["a", "mia", "house", 0],
        ["b", "mia", "car", 0],
        ["c", "noah", "cat", 0],
      ],
    },
    { table: "card_tags", columns: ["card_id", "tag"], ids: [], rows: [] },
  ],
});

/** A delta of `cards` rows (as the server has them now) and removals. */
const delta = (from, to, rows, applied = [], remove = []) => ({
  t: "delta",
  from,
  to,
  tables: [{ table: "cards", upsert: { columns: READER_CARD_COLUMNS, ids: rows.map((row) => String(row[0])), rows }, remove }],
  applied,
});

let counter = 0;
const write = (method, args) => ({ id: `w${++counter}`, method, args, now: NOW + counter, caller: MIA });
const setBody = (id, body) => write("cards.setBody", { id, body });
const NEW_CARD = "6f1c1f0e-8d8a-4a8e-9a43-5a1c2f3d4e5f";

let sqlite3;
let disk;
let store;
let replica;
let writes;

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(async () => {
  disk = diskFiles(sqlite3);
  store = await ReplicaStore.open({ mode: "saved", sqlite3, files: disk.files }, storeConfig);
  replica = await store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations });
  replica.applySnapshot(snapshot(1));
  writes = new ReplicaWrites(replica);
});

const cards = () => rowsOf(replica.db, "cards").map((row) => row.slice(0, 3));
const run = (given) => writes.write(runner, given);
const drain = (...items) => writes.drain(runner, items);

/** Counts changes to `cards` from here on, recorded or not. */
function watchCards() {
  replica.db.exec("CREATE TEMP TABLE IF NOT EXISTS seen (n INTEGER NOT NULL); DELETE FROM seen; INSERT INTO seen VALUES (0)");
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    replica.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS seen_${event} AFTER ${event} ON main.cards BEGIN UPDATE seen SET n = n + 1; END`);
  }
  return () => Number(replica.db.selectValue("SELECT n FROM seen"));
}

describe("the undo log", () => {
  it("records an instant write's changes, and nothing while deltas apply", () => {
    const rename = setBody("a", "house!");
    expect(run(rename)).toEqual({ local: true, value: { id: "a", body: "house!", changedAt: rename.now }, tables: ["cards"], changedRows: expect.any(Object) });
    expect(replica.undo.writes()).toEqual([rename.id]);
    expect(replica.db.selectArrays("SELECT write_id, tbl, op, pk FROM _undo")).toEqual([[rename.id, "cards", "u", "a"]]);
    replica.applyDelta(delta(1, 2, [["b", "mia", "car!", 0]]));
    expect(replica.db.selectValue("SELECT count(*) FROM _undo")).toBe(1);
    expect(replica.db.selectValue("SELECT count(*) FROM _undo_state")).toBe(0);
  });

  it("undoes inserts, updates and deletes newest first, on text, integer and composite keys", () => {
    replica.db.exec("INSERT INTO scores VALUES ('seed', 1, 0)");
    const before = ["cards", "card_tags", "card_comments", "scores"].map((table) => rowsOf(replica.db, table));
    replica.db.transaction(() =>
      replica.undo.record("raw", () => {
        replica.db.exec("INSERT INTO card_comments (id, card_id, body) VALUES (7, 'a', 'Good')");
        replica.db.exec("UPDATE card_comments SET body = 'Fine' WHERE id = 7");
        replica.db.exec("INSERT INTO scores VALUES ('ivy', 3, 10)");
        replica.db.exec("UPDATE scores SET week = 4, points = 11 WHERE member = 'ivy'");
        replica.db.exec("DELETE FROM scores WHERE member = 'seed'");
        replica.db.exec("INSERT INTO card_tags VALUES ('a', 'pet')");
        replica.db.exec("UPDATE cards SET body = 'house!', archived = 1 WHERE id = 'a'");
        replica.db.exec("DELETE FROM cards WHERE id = 'b'");
        // A replaced row fires its delete trigger too (recursive triggers), so it comes back.
        replica.db.exec("INSERT OR REPLACE INTO cards (id, owner, body, archived) VALUES ('c', 'noah', 'cat!', 0)");
      }),
    );
    expect(replica.db.selectValues("SELECT DISTINCT pk FROM _undo WHERE tbl = 'scores' ORDER BY pk")).toEqual(['["ivy",3]', '["ivy",4]', '["seed",1]']);
    replica.db.transaction(() => replica.undo.undoAll());
    expect(["cards", "card_tags", "card_comments", "scores"].map((table) => rowsOf(replica.db, table))).toEqual(before);
    expect(replica.undo.writes()).toEqual([]);
  });

  it("opens a replica whose schema has a table with no primary key, leaving that table out", async () => {
    // No rule can name its rows, so no replica holds any.
    const keyless = {
      journal: { entries: [...migrations.journal.entries, { idx: 2, tag: "0002_daily_use" }] },
      migrations: { ...migrations.migrations, m0002: "CREATE TABLE `daily_use` (`day` text NOT NULL, `uses` integer NOT NULL);" },
    };
    const other = await store.openReplica({ person: "mia", object: { kind: "deck", name: "keyless" }, schemaVersion: `${SCHEMA}-keyless`, migrations: keyless });
    const triggers = (table) => other.db.selectValue("SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", [table]);
    expect(triggers("daily_use")).toBe(0);
    expect(triggers("cards")).toBe(3);
  });

  it("refuses to undo a row that isn't as the write left it", () => {
    run(setBody("a", "house!"));
    replica.db.exec("DELETE FROM cards WHERE id = 'a'");
    expect(() => replica.db.transaction(() => replica.undo.undoAll())).toThrow(/wasn't as the write left it/);
  });
});

describe("rebase", () => {
  it("ends a write that a delta it can't take says ran, once the replica reaches that version", () => {
    const first = setBody("a", "house!");
    run(first);
    // The delta before it is missing.
    const missed = { ...delta(2, 3, [["a", "mia", "house!", 0]]), applied: [first.id] };
    expect(drain(missed)).toMatchObject({ status: "out-of-step", settled: [] });
    expect(cards()).toContainEqual(["a", "mia", "house!"]);
    expect(writes.ids).toEqual([first.id]);
    // The catch-up says nothing of writes.
    expect(drain(delta(1, 3, [["a", "mia", "house!", 0]]))).toMatchObject({ status: "applied", settled: [{ id: first.id, ok: true }] });
    expect([writes.ids, replica.savedWrites.all()]).toEqual([[], []]);
  });

  it("runs pending writes again over a delta between them and ends in the object's state", () => {
    const first = setBody("a", "house!");
    const second = write("cards.create", { id: NEW_CARD, body: " new " });
    run(first);
    expect(run(second)).toEqual({ local: true, value: { id: NEW_CARD, createdAt: second.now }, tables: ["cards"], changedRows: expect.any(Object) });
    const result = drain(delta(1, 2, [["b", "mia", "car?", 0]]));
    expect(result).toMatchObject({ status: "applied", version: 2, deltas: true, inPlace: false, settled: [] });
    expect(result.tables).toEqual(["cards"]);
    expect(cards()).toEqual([
      [NEW_CARD, "mia", "new"],
      ["a", "mia", "house!"],
      ["b", "mia", "car?"],
      ["c", "noah", "cat"],
    ]);
    expect(replica.undo.writes()).toEqual([first.id, second.id]);

    // The server runs both: one delta confirms them with its rows, which match the replica's.
    const confirmed = drain(
      delta(
        2,
        4,
        [
          ["a", "mia", "house!", 0],
          [NEW_CARD, "mia", "new", 0],
        ],
        [first.id, second.id],
      ),
    );
    expect(confirmed).toMatchObject({
      inPlace: true,
      settled: [
        { id: first.id, ok: true },
        { id: second.id, ok: true },
      ],
      version: 4,
    });
    expect(writes.ids).toEqual([]);
    expect(replica.undo.writes()).toEqual([]);
  });
});

describe("confirm in place", () => {
  it("drops the confirmed writes' undo entries and changes nothing else", () => {
    const first = setBody("a", "house!");
    const second = setBody("b", "car!");
    run(first);
    run(second);
    const changes = watchCards();
    const result = drain(delta(1, 2, [["a", "mia", "house!", 0]], [first.id]), { t: "answered", id: first.id, version: 2 });
    expect(result).toEqual({
      status: "applied",
      version: 2,
      tables: [],
      rows: [],
      deltas: true,
      settled: [{ id: first.id, ok: true }],
      ended: [],
      inPlace: true,
    });
    expect(changes()).toBe(0);
    expect(replica.undo.writes()).toEqual([second.id]);
    expect(writes.ids).toEqual([second.id]);
    expect([replica.version, replica.savedVersion]).toEqual([2, 1]);
  });

  it("rebases instead when the confirmed writes aren't the oldest, a row differs, or a later write changed a carried row", () => {
    const first = setBody("a", "house!");
    const second = setBody("a", "house?");
    run(first);
    run(second);
    // The delta carries `a` as the first write left it, which the second changed.
    expect(drain(delta(1, 2, [["a", "mia", "house!", 0]], [first.id])).inPlace).toBe(false);
    expect(cards()[0]).toEqual(["a", "mia", "house?"]);
    expect(drain(delta(2, 3, [["a", "mia", "house?", 0]], [second.id])).inPlace).toBe(true);

    const third = setBody("b", "car!");
    const fourth = setBody("c", "x"); // refused: not mia's card
    run(third);
    run(fourth);
    expect(writes.ids).toEqual([third.id]);
    // It doesn't carry every row the write changed.
    expect(drain(delta(3, 4, [], [third.id])).inPlace).toBe(false);
    expect(cards()[1]).toEqual(["b", "mia", "car"]);
  });
});

describe("a write taken back", () => {
  it("is gone, or still there when the disk refused, whichever statement it refused", () => {
    const kept = setBody("b", "car!");
    const exec = replica.db.exec;
    let refused = 0;
    for (let after = 0; ; after++) {
      // A step it couldn't undo emptied the replica for a snapshot.
      if (replica.label === null) replica.applySnapshot(snapshot(1));
      const taken = setBody("a", `house ${after}`);
      if (after === 0) run(kept);
      run(taken);
      let left = after;
      replica.db.exec = function (...args) {
        // Undoing is what's left when a statement fails.
        const text = String(typeof args[0] === "string" ? args[0] : args[0]?.sql);
        if (!/^\s*ROLLBACK/i.test(text) && left-- === 0) throw new Error("disk I/O error");
        return exec.apply(this, args);
      };
      let failed = false;
      try {
        writes.forget(runner, [taken.id]);
      } catch {
        failed = true;
      } finally {
        replica.db.exec = exec;
      }
      const listed = failed ? [kept.id, taken.id] : [kept.id];
      expect([after, writes.ids, replica.savedWrites.all().map(({ id }) => id)]).toEqual([after, listed, listed]);
      if (left >= 0) break;
      if (failed) {
        refused++;
        writes.forget(runner, [taken.id]);
      }
    }
    expect(refused).toBeGreaterThan(5);
  });
});

describe("the holder", () => {
  const served = snapshot(1);
  const spec = { ...DECK, schemaVersion: SCHEMA, migrations };
  const holderOn = () =>
    new ReplicaHolder({
      openStore: (mode) => ReplicaStore.open({ mode, sqlite3, files: disk.files }, storeConfig),
      fetch: async () => Response.json(served),
      loadRunner: async () => runner,
    });

  it("undoes what a worker that died left in the undo log, and runs the hub's writes again, before handing out the replica", async () => {
    replica.close();
    store.close();
    const first = holderOn();
    const opened = await first.open({ person: "mia", object: spec, mode: "saved" });
    const rename = setBody("a", "house!");
    expect(await first.write({ id: opened.id, write: rename })).toMatchObject({ local: true, value: { body: "house!" } });
    // The worker ends with the write waiting: the file keeps it and its undo entry.
    await first.close();

    const second = holderOn();
    const reopened = await second.open({ person: "mia", object: spec, mode: "saved" });
    expect(second.inspect({ id: reopened.id })).toMatchObject({ writes: [], version: 1 });
    expect(await second.query({ id: reopened.id, method: "cards.get", args: { id: "a" }, caller: MIA })).toMatchObject({ local: true, value: { body: "house" } });
    await second.close();

    // A hand-over: the hub's waiting writes run again in the new holder's replica.
    const third = holderOn();
    const handed = await third.open({ person: "mia", object: spec, mode: "saved", writes: [rename] });
    expect(third.inspect({ id: handed.id }).writes).toEqual([rename.id]);
    expect(await third.query({ id: handed.id, method: "cards.get", args: { id: "a" }, caller: MIA })).toMatchObject({ local: true, value: { body: "house!" } });
    const result = await third.drain({ id: handed.id, items: [delta(1, 2, [["a", "mia", "house!", 0]], [rename.id])] });
    expect(result).toMatchObject({ inPlace: true, settled: [{ id: rename.id, ok: true }] });
    await third.close();
  });

  it("runs a write listed before anyone could say who made it, once a token names the person", async () => {
    replica.close();
    store.close();
    const holder = holderOn();
    const rename = { ...setBody("a", "house!"), caller: null };
    const { id } = await holder.open({ person: "mia", object: spec, mode: "saved", writes: [rename], adopt: true });
    const read = async () => (await holder.query({ id, method: "cards.get", args: { id: "a" }, caller: MIA })).value.body;
    expect(await read()).toBe("house");
    expect(await holder.remember({ id, caller: MIA, at: NOW })).toEqual(["cards"]);
    expect(await read()).toBe("house!");
    // The next token finds nothing left to run.
    expect(await holder.remember({ id, caller: MIA, at: NOW + 1 })).toEqual([]);
    await holder.close();
  });
});
