import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COPY_FORMAT, copyPath, CopyStore, CopyWrites, LinkWrites, readHeader } from "../../src/browser/index.ts";
import { diskFiles } from "../support/copies.mjs";
import { failingDisk } from "../support/failing-disk.mjs";
import { ANN, delta, loadSqlite, migrations, NOW, runner, snapshot } from "../support/todo-list.mjs";

// A file that a later release made, as a page after a rollback meets it, or a
// tab left open across a deploy. waiting-writes-format4.sqlite3.gz is one of
// 0.3.0-beta.0 as published, made by `leave` below:
//
//   npm pack @rowtide/sync@0.3.0-beta.0 && tar -xzf rowtide-sync-0.3.0-beta.0.tgz -C /tmp
//   ROWTIDE_RECORD=test/replica/waiting-writes-format4 ROWTIDE_LATER=/tmp/package/dist npx vitest run test/replica/later-release.test.mjs
//
// With ROWTIDE_LATER alone, that release also opens what is left here.

const FIXTURE = new URL("waiting-writes-format4.sqlite3.gz", import.meta.url);
const RECORD = process.env.ROWTIDE_RECORD;
const later = process.env.ROWTIDE_LATER ? await import(pathToFileURL(`${process.env.ROWTIDE_LATER}/browser/index.js`).href) : null;

const DAY = 24 * 60 * 60_000;
const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 30 * DAY, loadSqlite };
const OBJECT = { kind: "list", name: "home" };
const OPEN = { person: "ann", object: OBJECT, schemaVersion: "v1", migrations };
const PATH = await copyPath(CONFIG.location, OPEN.person, OBJECT);
const titles = (copy) => Object.fromEntries(copy.db.selectArrays("SELECT id, title FROM items ORDER BY id"));
const ids = (copy) => copy.savedWrites.all().map(({ id }) => id);

const ADDED = { id: "w1", method: "items.add", args: { title: "tea" }, now: NOW + 1, caller: ANN };
const RENAMED = { id: "w2", method: "items.rename", args: { id: "a", title: "oat milk" }, now: NOW + 2, clockOffset: 40, caller: ANN };
const over = (id, outcome, error) => ({ id, method: "items.add", madeAt: NOW, endedAt: NOW, outcome, ...(error ? { error } : {}) });
const ENDED = [
  over("e1", "refused", { code: "forbidden" }),
  over("e2", "expired"),
  over("e3", "unknown"),
  over("e4", "unknown", { code: "too_large" }),
  over("e5", "unknown", { code: "too_old_schema" }),
];

/** The visit of 0.3 that left the file: a snapshot, two writes that wait, one of them sent, and writes that ended in each way. */
async function leave(files, sqlite3) {
  const store = await later.ReplicaStore.open({ mode: "saved", files, sqlite3, now: () => NOW }, CONFIG);
  const replica = await store.openReplica(OPEN);
  const writes = new later.ReplicaWrites(replica);
  writes.applySnapshot(runner, { ...snapshot(3), life: "first" });
  replica.rememberCaller(ANN, NOW);
  writes.write(runner, { ...ADDED, sent: false });
  writes.write(runner, { ...RENAMED, sent: false });
  writes.markSent(["w2"]);
  for (const outcome of ENDED) replica.savedWrites.end(outcome);
  store.close();
}

let sqlite3;
let store = null;
beforeEach(async () => void (sqlite3 = await loadSqlite()));
afterEach(() => store?.close());

/** The next visit of this release. */
async function visit(files, { now = NOW, ...input } = {}) {
  store?.close();
  store = null;
  store = await CopyStore.open({ mode: "saved", files, sqlite3, now: () => now }, CONFIG);
  let created;
  const copy = await store.openCopy({ ...OPEN, ...input, afterOpen: (_, opened) => (created = opened.created) });
  return { copy, writes: new CopyWrites(copy), created };
}

if (RECORD) {
  it("records a file of the later release", async () => {
    const { files, disk } = diskFiles(sqlite3);
    await leave(files, sqlite3);
    writeFileSync(`${RECORD}.sqlite3.gz`, gzipSync(disk.get(PATH)), { flag: "wx" });
  });
} else {
  const bytes = () => Uint8Array.from(gunzipSync(readFileSync(FIXTURE)));
  const left = () => {
    const held = diskFiles(sqlite3);
    held.disk.set(PATH, bytes());
    return held;
  };

  describe("a file of a later release", () => {
    it("is one that the later release made", async () => {
      const { files } = left();
      const db = await files.open(PATH);
      expect(Number(db.selectValue("PRAGMA user_version"))).toBe(4);
      expect(db.selectArrays("SELECT id, schema_version, life, sent FROM _pending ORDER BY seq")).toEqual([
        ["w1", "v1", "first", 0],
        ["w2", "v1", "first", 1],
      ]);
      expect(db.selectArrays("SELECT id, outcome FROM _pending_ended ORDER BY id")).toEqual(ENDED.map(({ id, outcome }) => [id, outcome]));
      files.close(PATH, db);
    });

    it("is built again as this format with the writes that waited, which are sent and run over the next snapshot", async () => {
      const { files } = left();
      const { copy, writes, created } = await visit(files);
      expect([created, copy.version, copy.label, titles(copy)]).toEqual([true, null, null, {}]);
      expect(readHeader(copy.db)).toMatchObject({ person: "ann", object: "list/home", schemaVersion: "v1", usedAt: NOW });
      expect(Number(copy.db.selectValue("PRAGMA user_version"))).toBe(COPY_FORMAT);
      expect(copy.db.selectValues("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '\\_%' ESCAPE '\\' ORDER BY name")).toEqual([
        "_copy",
        "_pending",
        "_pending_ended",
        "_undo",
        "_undo_state",
      ]);

      const opened = writes.replace(runner, [], { adopt: true });
      expect(opened.writes).toEqual([ADDED, RENAMED]);
      const sent = [];
      const host = { send: (message) => sent.push(message) > 0, socketOpen: () => true, notify() {}, tell: () => true };
      const waiting = new LinkWrites("list/home", host);
      waiting.adopt(opened.writes);
      waiting.flush();
      expect(sent).toEqual([ADDED, RENAMED].map(({ id, method, args, now }) => ({ t: "mut", id, method, args, now })));

      writes.applySnapshot(runner, snapshot(4));
      expect(titles(copy)).toEqual({ a: "oat milk", b: "eggs", w1: "tea" });
      const rows = [["w1", "ann", "tea", 0, NOW + 1], ["a", "ann", "oat milk", 0, 1]];
      expect(writes.drain(runner, [delta(4, 5, rows, ["w1", "w2"])]).settled).toHaveLength(2);
      expect([ids(copy), titles(copy)]).toEqual([[], { a: "oat milk", b: "eggs", w1: "tea" }]);
    });

    it("gives its ended writes, one the object may have run as expired or too large rather than refused", async () => {
      const { copy } = await visit(left().files);
      expect(copy.savedWrites.ended()).toEqual([over("e1", "refused", { code: "forbidden" }), over("e2", "expired"), over("e3", "expired"), over("e4", "too-large"), over("e5", "expired")]);
    });

    it("gives its writes to a copy of another schema too, and so does one of a release after that", async () => {
      expect(ids((await visit(left().files, { schemaVersion: "v2" })).copy)).toEqual(["w1", "w2"]);
      const { files } = left();
      const db = await files.open(PATH);
      // As a release might: another format, another column, another table.
      db.exec("PRAGMA user_version = 5; ALTER TABLE _pending ADD COLUMN news TEXT; ALTER TABLE _replica ADD COLUMN news TEXT; CREATE TABLE _news (id TEXT)");
      files.close(PATH, db);
      expect(ids((await visit(files)).copy)).toEqual(["w1", "w2"]);
    });

    it("gives nothing to another person", async () => {
      const { files, disk } = left();
      disk.set(await copyPath(CONFIG.location, "bob", OBJECT), bytes());
      const { copy } = await visit(files, { person: "bob" });
      expect([copy.person, ids(copy), copy.savedWrites.ended()]).toEqual(["bob", [], []]);
    });

    it("isn't deleted as unused before its time", async () => {
      const { files } = left();
      for (const [days, held] of [[29, [PATH]], [31, []]]) {
        (await CopyStore.open({ mode: "saved", files, sqlite3, now: () => NOW + days * DAY }, CONFIG)).close();
        expect([days, files.list()]).toEqual([days, held]);
      }
    });

    it("keeps its writes when the disk fails as it is built again, at any write to it", async () => {
      const disk = failingDisk(sqlite3);
      const files = disk.files("/lists/", ".db");
      let after = 0;
      for (let reached = true; reached; after++) {
        disk.state.files = new Map([[PATH, bytes()]]);
        store = await CopyStore.open({ mode: "saved", files, sqlite3, now: () => NOW }, CONFIG);
        let count = 0;
        disk.state.hook = () => {
          if (count++ >= after) throw new Error("the disk failed");
        };
        await store.openCopy(OPEN).catch(() => null);
        reached = count > after;
        disk.state.hook = null;
        const { copy } = await visit(files);
        expect([after, ids(copy), copy.savedWrites.ended().length]).toEqual([after, ["w1", "w2"], ENDED.length]);
        store.close();
        store = null;
      }
      expect(after).toBeGreaterThan(5);
    });

    it.runIf(later)("is taken over by that release again, with what was written here", async () => {
      const { files } = left();
      const { writes } = await visit(files);
      writes.replace(runner, [], { adopt: true });
      writes.applySnapshot(runner, snapshot(4));
      writes.write(runner, { ...ADDED, id: "w3", args: { title: "salt" } });
      store.close();
      store = await later.ReplicaStore.open({ mode: "saved", files, sqlite3, now: () => NOW }, CONFIG);
      let created;
      const replica = await store.openReplica({ ...OPEN, afterOpen: (_, opened) => (created = opened.created) });
      expect([created, replica.version, Number(replica.db.selectValue("PRAGMA user_version"))]).toEqual([false, 4, 4]);
      const { writes: taken, ended } = new later.ReplicaWrites(replica).replace(runner, [], { adopt: true });
      expect(taken.map(({ id }) => id)).toEqual(["w1", "w2", "w3"]);
      expect(ended.map(({ id, outcome }) => [id, outcome])).toEqual([["e1", "refused"], ["e2", "expired"], ["e3", "expired"], ["e4", "unknown"], ["e5", "expired"]]);
      expect(titles(replica)).toEqual({ a: "oat milk", b: "eggs", w1: "tea", w3: "salt" });
    });
  });
}
