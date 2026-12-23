import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as now from "../../src/browser/index.ts";
import { browser as before } from "../support/previous.mjs";
import { diskFiles } from "../support/replicas.mjs";
import { ANN, delta, loadSqlite, migrations, NOW, runner, snapshot } from "../support/todo-list.mjs";

// One browser's saved replica across a deploy, with the release before
// (0.2.0-beta.2, format 3) as it was published: its files and its writes are
// real, not made to look so. Files of format 2 are in baseline.test.mjs.

const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 3_600_000, loadSqlite };
const OPEN = { person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations };
const write = (id, title = id) => ({ id, method: "items.add", args: { title }, now: NOW, caller: ANN });
const titles = (replica) => replica.db.selectValues("SELECT title FROM items ORDER BY id");

let sqlite3;
let disk;
let store = null;
beforeEach(async () => {
  sqlite3 = await loadSqlite();
  disk = diskFiles(sqlite3);
});
afterEach(() => store?.close());

/** The next visit, with one build's code. */
async function visit(build, schemaVersion = "v1", its = migrations) {
  store?.close();
  store = await build.ReplicaStore.open({ mode: "saved", files: disk.files, sqlite3 }, CONFIG);
  let created;
  const replica = await store.openReplica({ ...OPEN, schemaVersion, migrations: its, afterOpen: (_, opened) => (created = opened.created) });
  return { replica, writes: new build.ReplicaWrites(replica), created: () => created };
}

async function leftBehind(its = migrations) {
  const { replica, writes } = await visit(before, "v1", its);
  replica.applySnapshot(snapshot(3));
  writes.write(runner, write("w1", "tea"));
  writes.write(runner, { ...write("w2", "salt"), clockOffset: 40 });
  replica.savedWrites.end({ id: "w0", method: "items.add", madeAt: NOW, endedAt: NOW, outcome: "refused", error: { code: "conflict" } });
  expect(Number(replica.db.selectValue("PRAGMA user_version"))).toBe(3);
}

describe("a replica the release before left", () => {
  it("is upgraded in place, with its rows, its version and the writes that waited", async () => {
    await leftBehind();
    const { replica, writes, created } = await visit(now);
    expect(created()).toBe(false);
    expect(Number(replica.db.selectValue("PRAGMA user_version"))).toBe(now.REPLICA_FORMAT);
    expect([replica.label, replica.version, replica.shown, replica.life]).toEqual(["v1:member", 3, 3, null]);
    expect(titles(replica)).toEqual(["milk", "eggs", "tea", "salt"]);
    // What they were made for is known: the replica's schema. Which life of the object isn't.
    const { writes: taken, ended } = writes.replace(runner, [], { adopt: true });
    expect(taken).toEqual([
      { ...write("w1", "tea"), schemaVersion: "v1" },
      { ...write("w2", "salt"), schemaVersion: "v1", clockOffset: 40 },
    ]);
    expect(ended).toMatchObject([{ id: "w0", outcome: "refused", error: { code: "conflict" } }]);
    // They are sent, confirmed and gone.
    writes.drain(runner, [delta(3, 4, [["w1", "ann", "tea", 0, NOW]], ["w1"])]);
    writes.drain(runner, [delta(4, 5, [["w2", "ann", "SALT", 0, NOW]], ["w2"])]);
    expect([replica.savedWrites.all(), titles(replica), replica.version]).toEqual([[], ["milk", "eggs", "tea", "SALT"], 5]);
  });

  it("hands its writes to the replica built for a new schema, with the schema they were made for", async () => {
    await leftBehind();
    const { replica, created } = await visit(now, "v2");
    expect([created(), replica.version]).toEqual([true, null]);
    expect(replica.savedWrites.all().map(({ id, schemaVersion }) => [id, schemaVersion])).toEqual([
      ["w1", "v1"],
      ["w2", "v1"],
    ]);
  });

  it("adds what 0.3.0-alpha.0 left out of its own format", async () => {
    await leftBehind();
    const { replica } = await visit(now);
    replica.db.exec("ALTER TABLE _pending DROP COLUMN sent; ALTER TABLE _replica DROP COLUMN caller; ALTER TABLE _replica DROP COLUMN caller_at");
    const next = await visit(now);
    expect([next.created(), titles(next.replica), next.replica.lastCaller()]).toEqual([false, ["milk", "eggs", "tea", "salt"], null]);
    // Whether they were sent isn't known.
    expect(next.replica.savedWrites.all().map(({ id, sent }) => [id, sent])).toEqual([["w1", undefined], ["w2", undefined]]);
    next.replica.rememberCaller(ANN, NOW);
    next.writes.write(runner, { ...write("w3"), sent: false });
    const last = await visit(now);
    expect([last.replica.lastCaller(), last.replica.savedWrites.all().at(-1).sent]).toEqual([{ caller: ANN, at: NOW }, false]);
  });

  it("upgrades whole or not at all", async () => {
    await leftBehind();
    store.close();
    const { open } = disk.files;
    let left = 3;
    disk.files.open = async (path) => {
      const db = await open(path);
      const exec = db.exec.bind(db);
      db.exec = (...args) => {
        if (/ALTER TABLE|CREATE TABLE/.test(String(args[0]?.sql ?? args[0])) && left > 0 && --left === 0) throw new sqlite3.SQLite3Error(sqlite3.capi.SQLITE_IOERR, "disk I/O error");
        return exec(...args);
      };
      return db;
    };
    await expect(visit(now)).rejects.toThrow("disk I/O error");
    const { replica } = await visit(now);
    expect([titles(replica), replica.savedWrites.all().length]).toEqual([["milk", "eggs", "tea", "salt"], 2]);
  });

  it("is upgraded though the migrations left a view of a table that is gone", async () => {
    const withView = {
      journal: { entries: [...migrations.journal.entries, { idx: 1, tag: "0001_view" }] },
      migrations: { ...migrations.migrations, m0001: "CREATE VIEW open_jobs AS SELECT * FROM _jobs" },
    };
    await leftBehind(withView);
    const { replica, created } = await visit(now, "v1", withView);
    expect([created(), titles(replica), replica.savedWrites.all().length]).toEqual([false, ["milk", "eggs", "tea", "salt"], 2]);
  });

  it("is built again with its writes when SQLite can't upgrade it", async () => {
    await leftBehind();
    const { replica: held } = await visit(before);
    held.db.exec("CREATE TABLE _scopes (another TEXT)");
    const { replica, writes, created } = await visit(now);
    expect([created(), replica.version, titles(replica)]).toEqual([true, null, []]);
    const { writes: taken, ended } = writes.replace(runner, [], { adopt: true });
    expect([taken.map(({ id, schemaVersion }) => [id, schemaVersion]), ended.length]).toEqual([[["w1", "v1"], ["w2", "v1"]], 1]);
  });

  it("made by a later release is built again with the writes that waited, for a tab left open across a deploy", async () => {
    const { replica: ahead, writes: made } = await visit(now);
    ahead.applySnapshot(snapshot(3));
    made.write(runner, write("w1", "tea"));
    // As a release might: another format, another column, another table.
    ahead.db.exec(`PRAGMA user_version = ${now.REPLICA_FORMAT + 1}`);
    ahead.db.exec("ALTER TABLE _pending ADD COLUMN news TEXT; ALTER TABLE _replica RENAME COLUMN whole_at TO whole; ALTER TABLE _replica ADD COLUMN whole_at INTEGER; CREATE TABLE _news (id TEXT)");
    const { replica, writes, created } = await visit(now);
    expect([created(), replica.version, titles(replica), Number(replica.db.selectValue("PRAGMA user_version"))]).toEqual([true, null, [], now.REPLICA_FORMAT]);
    const { writes: taken } = writes.replace(runner, [], { adopt: true });
    expect(taken.map(({ id }) => id)).toEqual(["w1"]);
    replica.applySnapshot(snapshot(4));
  });

  it("is built again by that release after a rollback, without the writes that waited", async () => {
    await leftBehind();
    await visit(now);
    const { replica, created } = await visit(before);
    // docs/recovery.md says so.
    expect([created(), replica.version, replica.savedWrites.all()]).toEqual([true, null, []]);
    replica.applySnapshot(snapshot(6));
    expect((await visit(now)).replica.version).toBe(6);
  });
});
