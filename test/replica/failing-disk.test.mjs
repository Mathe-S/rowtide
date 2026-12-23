import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as now from "../../src/browser/index.ts";
import { savepoint, transaction } from "../../src/browser/transactions.ts";
import { failingDisk } from "../support/failing-disk.mjs";
import { ANN, delta, loadSqlite, migrations, NOW, runner, snapshot } from "../support/todo-list.mjs";

// What a disk that fails under SQLite, or a worker killed at any moment, leaves of a replica and of the writes that wait in it.

const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 1000, loadSqlite };
const OPEN = { person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations };
const write = (id, method = "items.add", args = { title: id }) => ({ id, method, args, now: NOW, caller: ANN });
const waiting = (replica) => replica.savedWrites.all().map(({ id }) => id);

let sqlite3;
let disk;
let files;
let store = null;
beforeEach(async () => {
  sqlite3 = await loadSqlite();
  disk = failingDisk(sqlite3);
  files = disk.files("/lists/", ".db");
});
afterEach(() => {
  disk.state.hook = null;
  leave();
});

const leave = () => {
  store?.close();
  store = null;
};
const storeOf = async (build = now) => (store = await build.ReplicaStore.open({ mode: "saved", files, sqlite3 }, CONFIG));
async function visit(build = now, input = {}) {
  leave();
  return (await storeOf(build)).openReplica({ ...OPEN, ...input });
}

/** The `after`th write to the disk fails, and `times` in all. Returns whether it came to that. */
function failing(after, times = 1) {
  let count = 0;
  disk.state.hook = (op) => {
    if (op === "write" && count++ >= after && count <= after + times) throw new Error("the disk failed");
  };
  return () => count > after;
}

describe("a transaction the disk fails in", () => {
  it("throws what the disk said, takes everything back and leaves the database to work with", async () => {
    const db = await files.open("/lists/x.db");
    db.exec("CREATE TABLE t (x)");
    for (const within of [transaction, savepoint]) {
      failing(0);
      expect(() => within(sqlite3, db, () => db.exec("INSERT INTO t VALUES (1)"))).toThrow(expect.objectContaining({ resultCode: sqlite3.capi.SQLITE_IOERR }));
      disk.state.hook = null;
      expect(() => within(sqlite3, db, () => {
        db.exec("INSERT INTO t VALUES (2)");
        throw new Error("not the disk");
      })).toThrow("not the disk");
      expect(db.selectValue("SELECT count(*) FROM t")).toBe(0);
      within(sqlite3, db, () => within === savepoint && within(sqlite3, db, () => db.exec("INSERT INTO t VALUES (3)")));
    }
    expect(db.selectValues("SELECT x FROM t")).toEqual([3]);
    db.close();
  });
});

describe("a replica in use", () => {
  const steps = [
    (writes) => writes.applySnapshot(runner, snapshot(3)),
    (writes) => writes.write(runner, write("w1")),
    (writes) => writes.write(runner, write("w2", "items.rename", { id: "a", title: "oat milk" })),
    (writes) => writes.markSent(["w1"]),
    (writes) => writes.drain(runner, [delta(3, 4, [["c", "bob", "jam", 0, 4]])]),
    (writes) => writes.drain(runner, [delta(4, 5, [["w1", "ann", "w1", 0, NOW]], ["w1"])]),
    (writes) => writes.write(runner, write("w3", "items.remove", { id: "w1" })),
    (writes) => writes.drain(runner, [{ t: "refused", id: "w2", error: { code: "conflict" } }]),
    (writes) => writes.drain(runner, [{ t: "visible", table: "items", version: 5, rows: [["a", 3], ["w1", 5], ["d", 5]] }]),
    (writes) => writes.drain(runner, [delta(5, 5, [["d", "bob", "dill", 0, 5]])]),
    (writes) => writes.drain(runner, [delta(5, 6, [], ["w3"], ["w1"])]),
    (_, replica) => replica.savedWrites.clearEnded(["w2"]),
  ];
  const rows = (replica) => replica.db.selectArrays("SELECT * FROM items ORDER BY id");

  /** A whole visit in which one write to the disk fails and its step is tried again. */
  async function use(failAt) {
    leave();
    disk.state.files = new Map();
    const replica = await visit();
    const writes = new now.ReplicaWrites(replica);
    const state = () => [writes.ids, replica.version, replica.savedVersion, replica.pending];
    let count = 0;
    let failed = 0;
    disk.state.hook = () => {
      if (count++ === failAt) throw new Error("the disk failed");
    };
    for (const step of steps) {
      for (;;) {
        const was = state();
        try {
          step(writes, replica);
          break;
        } catch (error) {
          failed++;
          expect(error).toMatchObject({ resultCode: sqlite3.capi.SQLITE_IOERR });
          expect([failAt, ...state()]).toEqual([failAt, ...was]);
        }
      }
      expect(waiting(replica)).toEqual(writes.ids);
    }
    const found = [rows(replica), ...state(), replica.savedWrites.ended(), replica.undo.writes()];
    disk.state.hook = null;
    const next = await visit();
    new now.ReplicaWrites(next).replace(runner, [], { adopt: true });
    return { found, next: rows(next), failed, count };
  }

  it("goes on as if nothing had happened after any one write to the disk that failed", async () => {
    const whole = await use(-1);
    expect(whole.next).toEqual(whole.found[0]);
    let failed = 0;
    for (let at = 0; at < whole.count; at++) {
      const visited = await use(at);
      expect([at, visited.found, visited.next]).toEqual([at, whole.found, whole.next]);
      failed += visited.failed;
    }
    expect(failed).toBeGreaterThan(10);
  }, 60_000);
});
