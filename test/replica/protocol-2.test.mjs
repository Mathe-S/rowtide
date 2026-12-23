import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReplicaStore, ReplicaWrites } from "../../src/browser/index.ts";
import { ANN, COLUMNS, delta, loadSqlite, migrations, NOW, runner, snapshot } from "../support/todo-list.mjs";

// What protocol 2 adds to a replica: the object's life, a table's list in
// parts, a list among some parents, and a snapshot in pages.

const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 3_600_000, loadSqlite };
const OPEN = { person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations };

let store;
let replica;
beforeEach(async () => {
  store = await ReplicaStore.open({ mode: "memory" }, CONFIG);
  replica = await store.openReplica(OPEN);
});
afterEach(() => store.close());

const reopen = async () => {
  replica.close();
  replica = await store.openReplica(OPEN);
};
const ids = () => replica.db.selectValues("SELECT id FROM items ORDER BY id");
const item = (id, owner = "ann", title = id) => [id, owner, title, 0, 1];
const visible = (version, rows, more = {}) => ({ t: "visible", table: "items", version, rows, ...more });
const stale = { status: "out-of-step" };

describe("the object's life", () => {
  it("comes with a snapshot, is saved, and goes with each sync", async () => {
    expect(replica.syncMessage()).toMatchObject({ protocol: 2, version: null, life: null });
    replica.applySnapshot({ ...snapshot(3), life: "first" });
    await reopen();
    expect(replica.life).toBe("first");
    expect(replica.syncMessage()).toMatchObject({ version: 3, life: "first" });
    replica.reset();
    expect(replica.syncMessage()).toMatchObject({ version: null, life: null });
  });

  it("is learnt from a catch-up by a replica from before there was one, and never replaced by one", async () => {
    replica.applySnapshot(snapshot(3));
    replica.applyDelta({ ...delta(3, 3, []), life: "first" });
    await reopen();
    expect(replica.life).toBe("first");
    replica.applyDelta({ ...delta(3, 3, []), life: "second" });
    expect(replica.life).toBe("first");
  });

  it("is kept with a write made in it, as is the schema version, but not given to one handed over", () => {
    replica.applySnapshot({ ...snapshot(3), life: "first" });
    const writes = new ReplicaWrites(replica);
    const write = (id) => ({ id, method: "items.add", args: { title: id }, now: NOW, caller: ANN });
    writes.write(runner, write("made"));
    writes.write(runner, write("handed"), { keep: true });
    writes.write(runner, { ...write("known"), life: "zero", schemaVersion: "v0" }, { keep: true });
    expect(replica.savedWrites.all().map(({ id, life, schemaVersion }) => [id, life, schemaVersion])).toEqual([
      ["made", "first", "v1"],
      ["handed", undefined, "v1"],
      ["known", "zero", "v0"],
    ]);
  });
});

describe("a catch-up in several deltas", () => {
  // Only its last delta moves the version, and the lists about all of it follow.
  it("is asked for from its beginning when the list after it never came", async () => {
    replica.applySnapshot(snapshot(3));
    replica.applyDelta(delta(3, 3, [item("a")]));
    replica.applyDelta(delta(3, 9, []));
    expect(replica.shown).toBe(9);
    await reopen();
    expect(replica.syncMessage()).toMatchObject({ version: 3 });
  });
});

describe("a list in parts", () => {
  beforeEach(() => void replica.applySnapshot(snapshot(3)));

  it("drops and asks for nothing before its last part", () => {
    expect(replica.applyVisible(visible(5, [["b", 1]], { part: [1, 3] }))).toEqual({ status: "applied", version: 3, tables: [], rows: [] });
    expect([replica.listing, replica.whole, ids()]).toEqual([true, false, ["a", "b"]]);
    replica.applyVisible(visible(5, [["c", 4]], { part: [2, 3] }));
    expect(replica.applyVisible(visible(5, [["d", 5]], { part: [3, 3] }))).toEqual({
      status: "applied",
      version: 5,
      tables: ["items"],
      rows: [{ t: "rows", table: "items", ids: ["c", "d"] }],
    });
    expect([replica.listing, ids(), replica.savedVersion]).toEqual([false, ["b"], 3]);
    // The lists of a table fetched are saved as one state once their rows have come.
    replica.applyDelta(delta(5, 5, [item("c"), item("d")]));
    expect([ids(), replica.version]).toEqual([["b", "c", "d"], 5]);
  });

  it("is out of step with a part left out, a part of another list, or anything in between", () => {
    const first = visible(5, [["b", 1]], { part: [1, 3] });
    const wrong = [
      visible(5, [["d", 5]], { part: [3, 3] }),
      visible(6, [["c", 4]], { part: [2, 3] }),
      visible(5, [["c", 4]], { part: [2, 4] }),
      visible(5, [], { part: [1, 3] }),
      visible(5, []),
      delta(3, 5, []),
      delta(3, 3, []),
    ];
    for (const message of wrong) {
      replica.receive(first);
      expect(replica.receive(message)).toMatchObject(stale);
      expect(ids()).toEqual(["a", "b"]);
      expect(replica.syncMessage()).toMatchObject({ version: 3 });
    }
    expect(replica.applyVisible(visible(5, [["b", 1]], { part: [2, 3] }))).toMatchObject(stale);
  });

  it("is forgotten when the batch it came in rolls back", () => {
    expect(() =>
      replica.inTransaction(() => {
        replica.receive(visible(5, [["b", 1]], { part: [1, 2] }));
        throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    expect(replica.listing).toBe(false);
  });
});

describe("a list among some parents", () => {
  const among = (owners) => ({ among: { column: "owner", ids: owners } });
  beforeEach(() => void replica.applySnapshot({ ...snapshot(3), tables: [{ table: "items", columns: COLUMNS, ids: ["a", "b", "c"], rows: [item("a"), item("b", "bob"), item("c", "bob")] }] }));

  it("drops and asks for rows of those parents alone", () => {
    expect(replica.applyVisible(visible(3, [["c", 0], ["d", 0]], among(["bob"])))).toEqual({
      status: "applied",
      version: 3,
      tables: ["items"],
      rows: [{ t: "rows", table: "items", ids: ["d"] }],
    });
    expect(ids()).toEqual(["a", "c"]);
    // What one list asked for stays asked for by the next, about others.
    expect(replica.applyVisible(visible(3, [["a", 0]], among(["ann"]))).rows).toEqual([]);
    expect(replica.pending).toBe(1);
    replica.applyDelta(delta(3, 3, [item("d", "bob")]));
    expect([replica.pending, ids(), replica.whole]).toEqual([0, ["a", "c", "d"], true]);
  });

  it("drops nothing among no parents, and comes only at the replica's version", () => {
    replica.applyVisible(visible(3, [], among([])));
    expect(ids()).toEqual(["a", "b", "c"]);
    expect(replica.applyVisible(visible(4, [], among(["bob"])))).toMatchObject(stale);
    expect(() => replica.applyVisible(visible(3, [], { among: { column: "parent", ids: ["x"] } }))).toThrow(/by a column it lacks/);
    expect(ids()).toEqual(["a", "b", "c"]);
  });
});

describe("a snapshot in pages", () => {
  const start = { schema: "v1:member", version: 5, life: "first" };
  const page = (...rows) => ({ table: "items", columns: COLUMNS, ids: rows.map((row) => row[0]), rows });

  it("shows its rows once the replica has reached the version of its last page", async () => {
    replica.applySnapshot(snapshot(3));
    expect(replica.beginSnapshot(start)).toBeNull();
    expect([replica.shown, replica.version, ids()]).toEqual([null, null, []]);
    replica.addPage(page(item("a")));
    replica.addPage(page(item("c")));
    replica.endSnapshot({ version: 7 });
    expect([replica.shown, replica.version, replica.savedVersion, replica.whole]).toEqual([null, 5, 5, false]);
    // Also in the next browser.
    await reopen();
    expect([replica.shown, replica.version, replica.life]).toEqual([null, 5, "first"]);
    replica.applyDelta(delta(5, 6, [], [], ["a"]));
    expect(replica.shown).toBeNull();
    // Reached, with a row still on its way.
    replica.applyVisible(visible(7, [["c", 5], ["d", 7]]));
    expect(replica.shown).toBeNull();
    replica.applyDelta(delta(7, 7, [item("d")]));
    replica.applyDelta(delta(7, 7, []));
    expect([replica.shown, replica.whole, ids()]).toEqual([7, true, ["c", "d"]]);
    replica.applyDelta(delta(7, 8, []));
    expect(replica.shown).toBe(8);
  });

  it("shows them at once when nothing changed meanwhile", () => {
    replica.beginSnapshot(start);
    replica.addPage(page(item("a")));
    replica.endSnapshot({ version: 5 });
    expect([replica.shown, replica.whole]).toEqual([5, true]);
  });

  it("starts again after a page lost halfway, with the writes that waited", async () => {
    replica.applySnapshot(snapshot(3));
    const writes = new ReplicaWrites(replica);
    writes.write(runner, { id: "w1", method: "items.add", args: { title: "tea" }, now: NOW, caller: ANN });
    writes.beginSnapshot(start);
    replica.addPage(page(item("c")));
    await reopen();
    expect(replica.syncMessage()).toMatchObject({ schema: "v1", version: null, life: null });
    const next = new ReplicaWrites(replica);
    next.replace(runner, [], { adopt: true });
    next.beginSnapshot(start);
    expect(ids()).toEqual([]);
    replica.addPage(page(item("a")));
    next.endSnapshot(runner, { version: 5 });
    expect([ids(), next.ids]).toEqual([["a", "w1"], ["w1"]]);
  });

  it("leaves no rows for the role of a whole one that comes after it was cut off", () => {
    replica.beginSnapshot({ ...start, schema: "v1:owner" });
    replica.addPage({ table: "audit", columns: ["id", "note"], ids: ["1"], rows: [[1, "for owners"]] });
    replica.applySnapshot(snapshot(6));
    expect([ids(), replica.db.selectValue("SELECT count(*) FROM audit")]).toEqual([["a", "b"], 0]);
  });

  it("isn't begun for another schema, and takes no page or end on its own", () => {
    replica.applySnapshot(snapshot(3));
    expect(() => replica.addPage(page())).toThrow(/didn't start/);
    expect(() => replica.endSnapshot({ version: 5 })).toThrow(/didn't start/);
    expect(replica.beginSnapshot({ ...start, schema: "v2:member" })).toEqual({ status: "schema-mismatch", schema: "v2:member", expected: "v1" });
    expect(ids()).toEqual([]);
  });
});
