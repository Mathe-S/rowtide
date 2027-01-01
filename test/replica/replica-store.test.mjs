import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NoMoreFilesError, ReplicaClosedError, ReplicaMigrationError, ReplicaStore, ReplicaWrites, replicaPath, personFolder } from "../../src/browser/index.ts";
import { readHeader } from "../../src/browser/replica.ts";
import { diskFiles, label, migrations, OTHER_SCHEMA, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/replicas.mjs";
import { LOCATION, loadSqlite, storeConfig, UNUSED_MS } from "../support/replica/cards.mjs";

// Opening, building and wiping replicas on real SQLite WebAssembly.

let sqlite3;
let disk;
let clock;
const START = Date.UTC(2026, 10, 14, 12);
const DAY = 24 * 60 * 60_000;
const DECK = { kind: "deck", name: "home-deck" };
const PROFILE = { kind: "profile", name: "mia" };
const pathOf = (person, object = DECK) => replicaPath(LOCATION, person, object);
const folderOf = (person) => personFolder(LOCATION, person);

const storeOn = (files = disk.files) => ReplicaStore.open({ mode: "saved", sqlite3, files, now: () => clock }, storeConfig);
const openAs = (store, person, object = DECK, schemaVersion = SCHEMA, afterOpen) => store.openReplica({ person, object, schemaVersion, migrations, afterOpen });

const snapshot = {
  schema: label("reader"),
  version: 5,
  tables: [{ table: "cards", columns: READER_CARD_COLUMNS, ids: ["a"], rows: [["a", "mia", "house", 0]] }],
};

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(() => {
  disk = diskFiles(sqlite3);
  clock = START;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** SQLite warns as it fails to read a file that isn't a database; the tests below make such files on purpose. */
const quietSqlite = () => vi.spyOn(sqlite3.config, "warn").mockImplementation(() => undefined);

describe("file names", () => {
  it("never share a file between two people, nor hold an email or an object's name", async () => {
    const first = await pathOf("ivy@example.com");
    const second = await pathOf("noah@example.com");
    expect(first).not.toBe(second);
    expect(first).toMatch(/^\/replicas\/[0-9a-f]{32}\/deck-[0-9a-f]{32}\.sqlite3$/);
    expect(first).not.toMatch(/ivy|example|home/);
    expect(first.startsWith(await folderOf("ivy@example.com"))).toBe(true);
    expect(await pathOf("ivy@example.com", PROFILE)).not.toBe(first);
    await expect(pathOf("ivy@example.com", { kind: "../x", name: "y" })).rejects.toThrow(/can't name a replica/);
  });

  it("keep two people's replicas of one object apart on one device", async () => {
    const store = await storeOn();
    const ivy = await openAs(store, "ivy");
    ivy.applySnapshot(snapshot);
    const noah = await openAs(store, "noah");
    expect(noah.path).not.toBe(ivy.path);
    expect([noah.label, rowsOf(noah.db, "cards")]).toEqual([null, []]);
  });
});

describe("opening", () => {
  it("builds a replica with the object's migrations and a header, with foreign keys off", async () => {
    const store = await storeOn();
    const opened = vi.fn();
    const replica = await openAs(store, "mia", DECK, SCHEMA, opened);
    expect(opened).toHaveBeenCalledWith(replica, { created: true });
    expect(readHeader(replica.db)).toEqual({
      person: "mia",
      object: "deck/home-deck",
      schemaVersion: SCHEMA,
      label: null,
      version: null,
      life: null,
      wholeAt: null,
      createdAt: START,
      usedAt: START,
    });
    expect(replica.db.selectValues("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name")).toEqual([
      "_pending",
      "_pending_ended",
      "_replica",
      "_scopes",
      "_undo",
      "_undo_state",
      "card_comments",
      "card_tags",
      "cards",
      "notes",
      "scores",
    ]);
    // Three undo triggers per table.
    expect(replica.db.selectValue("SELECT count(*) FROM sqlite_schema WHERE type = 'trigger' AND substr(name, 1, 6) = '_undo_'")).toBe(15);
    expect(replica.db.selectValue("PRAGMA recursive_triggers")).toBe(1);
    // The migration turned them on again; a replica lacks parent rows.
    expect(replica.db.selectValue("PRAGMA foreign_keys")).toBe(0);
    replica.db.exec("INSERT INTO card_tags (card_id, tag) VALUES ('no such card', 'x')");
    expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: SCHEMA, version: null, life: null });
  });

  it("opens a saved replica as it was, runs no migration and marks it used", async () => {
    let store = await storeOn();
    let replica = await openAs(store, "mia");
    replica.applySnapshot(snapshot);
    replica.db.exec("DELETE FROM scores");
    store.close();
    expect(disk.openNow()).toEqual([]);

    clock = START + 3 * DAY;
    store = await storeOn();
    const opened = vi.fn();
    replica = await openAs(store, "mia", DECK, SCHEMA, opened);
    expect(opened).toHaveBeenCalledWith(replica, { created: false });
    // The migration's seed row would be back had it run again.
    expect(rowsOf(replica.db, "scores")).toEqual([]);
    expect(rowsOf(replica.db, "cards")).toHaveLength(1);
    expect(readHeader(replica.db)).toMatchObject({ label: label("reader"), version: 5, createdAt: START, usedAt: START + 3 * DAY });
    expect(replica.db.selectValue("PRAGMA foreign_keys")).toBe(0);
  });

  it("returns the replica already open", async () => {
    const store = await storeOn();
    const [first, second] = await Promise.all([openAs(store, "mia"), openAs(store, "mia")]);
    expect(second).toBe(first);
    expect(await openAs(store, "mia")).toBe(first);
  });

  it("deletes and rebuilds a replica built by code with another schema version", async () => {
    let store = await storeOn();
    (await openAs(store, "mia")).applySnapshot(snapshot);
    store.close();
    store = await storeOn();
    const opened = vi.fn();
    const replica = await openAs(store, "mia", DECK, OTHER_SCHEMA, opened);
    expect(opened).toHaveBeenCalledWith(replica, { created: true });
    expect([replica.label, replica.schemaVersion, rowsOf(replica.db, "cards")]).toEqual([null, OTHER_SCHEMA, []]);
  });

  it.each([
    ["the pool's files", (files) => files],
    ["files of someone's own, which needn't have all of its functions", ({ peek: _, openAnew: __, ...files }) => files],
  ])("never reads another person's replica as this person's, nor a file that isn't a replica, over %s", async (_name, over) => {
    quietSqlite();
    let store = await storeOn(over(disk.files));
    (await openAs(store, "ivy")).applySnapshot(snapshot);
    store.close();
    disk.disk.set(await pathOf("noah"), disk.disk.get(await pathOf("ivy")));
    disk.disk.set(await pathOf("other"), new TextEncoder().encode("not a database, just some bytes long enough to look like a header".repeat(10)));

    store = await storeOn(over(disk.files));
    const noah = await openAs(store, "noah");
    expect([noah.person, noah.label, rowsOf(noah.db, "cards")]).toEqual(["noah", null, []]);
    const other = await openAs(store, "other");
    expect(readHeader(other.db)?.person).toBe("other");
  });

  /** Fails the first `times` statements of files opened from here on, or only read, that match. */
  function failing(matches, times = 1) {
    let left = times;
    const { open, peek } = disk.files;
    const fails = (db) => {
      for (const method of ["exec", "selectValue", "selectArray", "selectArrays", "selectObject", "selectObjects"]) {
        const run = db[method].bind(db);
        db[method] = (statement, ...rest) => {
          const sql = typeof statement === "string" ? statement : statement.sql;
          if (left > 0 && matches.test(sql)) {
            left--;
            throw new sqlite3.SQLite3Error(sqlite3.capi.SQLITE_IOERR, "disk I/O error");
          }
          return run(statement, ...rest);
        };
      }
      return db;
    };
    disk.files.open = async (path) => fails(await open(path));
    disk.files.peek = (path) => fails(peek(path));
    return () => left;
  }

  async function savedWithWrite() {
    const store = await storeOn();
    const replica = await openAs(store, "mia");
    replica.applySnapshot(snapshot);
    replica.savedWrites.add({ id: "w1", method: "cards.create", args: {}, now: clock, caller: null });
    store.close();
  }

  it("closes the file when it fails to open, so the next try can", async () => {
    await savedWithWrite();
    const store = await storeOn();
    failing(/used_at = /);
    await expect(openAs(store, "mia")).rejects.toThrow("disk I/O error");
    expect(disk.openNow()).toEqual([]);
    expect((await openAs(store, "mia")).version).toBe(5);
  });

  it("keeps a replica the disk fails to read, with the writes it saved, and builds it again only when that goes on", async () => {
    await savedWithWrite();
    let left = failing(/sqlite_schema|_replica/, 2);
    // Neither the store as it opens nor the replica's own opening takes it for a file that isn't a replica.
    const store = await storeOn();
    expect(left()).toBe(1);
    await expect(openAs(store, "mia")).rejects.toThrow("disk I/O error");
    const replica = await openAs(store, "mia");
    expect([replica.version, replica.savedWrites.all().map((write) => write.id)]).toEqual([5, ["w1"]]);
    replica.close();
    left = failing(/sqlite_schema|_replica/, 3);
    for (let turn = 0; turn < 2; turn++) await expect(openAs(store, "mia")).rejects.toThrow("disk I/O error");
    expect((await openAs(store, "mia")).version).toBe(null);
  });

  it("keeps the replica of the release before, with the writes it saved, until the next is built whole", async () => {
    await savedWithWrite();
    // At its removal, in the middle of the migrations, and as the writes go in.
    for (const at of [/DROP TABLE/, /CREATE TABLE `card_tags`/, /INTO _pending/]) {
      const store = await storeOn();
      const left = failing(at);
      await expect(openAs(store, "mia", DECK, OTHER_SCHEMA), String(at)).rejects.toThrow("disk I/O error");
      expect([left(), disk.openNow()]).toEqual([0, []]);
      const before = await openAs(store, "mia");
      expect([before.version, before.savedWrites.all().map((write) => write.id)]).toEqual([5, ["w1"]]);
      store.close();
    }
    const store = await storeOn();
    const next = await openAs(store, "mia", DECK, OTHER_SCHEMA);
    expect([next.version, next.schemaVersion, rowsOf(next.db, "cards"), next.savedWrites.all().map((write) => write.id)]).toEqual([null, OTHER_SCHEMA, [], ["w1"]]);
    expect(next.db.selectValue("SELECT count(*) FROM sqlite_schema WHERE type = 'trigger' AND substr(name, 1, 6) = '_undo_'")).toBe(15);
  });

  it("leaves no file behind when a migration fails", async () => {
    const store = await storeOn();
    const broken = { journal: { entries: [{ idx: 0, tag: "0000_broken" }] }, migrations: { m0000: "CREATE TABLE x (" } };
    await expect(store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations: broken })).rejects.toThrow(ReplicaMigrationError);
    expect(disk.disk.size).toBe(0);
  });
});

describe("wiping", () => {
  it("deletes one replica, closing it", async () => {
    const store = await storeOn();
    const replica = await openAs(store, "mia");
    replica.applySnapshot(snapshot);
    const profile = await openAs(store, "mia", PROFILE);
    expect(await store.wipeReplica("mia", DECK)).toBe(true);
    expect(replica.closed).toBe(true);
    expect(() => replica.syncMessage()).toThrow(ReplicaClosedError);
    expect(disk.files.list()).toEqual([profile.path]);
    expect(await store.wipeReplica("mia", DECK)).toBe(false);
    const again = await openAs(store, "mia");
    expect([again.label, rowsOf(again.db, "cards")]).toEqual([null, []]);
  });

  it("deletes every replica of one person on sign-out, and only theirs", async () => {
    const store = await storeOn();
    const deck = await openAs(store, "ivy");
    await openAs(store, "ivy", PROFILE);
    const noah = await openAs(store, "noah");
    expect(await store.wipePerson("ivy")).toBe(2);
    expect(deck.closed).toBe(true);
    expect(noah.closed).toBe(false);
    expect(disk.files.list()).toEqual([noah.path]);
    expect(await store.wipeAll()).toBe(1);
    expect(noah.closed).toBe(true);
    expect(disk.files.list()).toEqual([]);
  });

  it("deletes replicas unused for the host's period when a store opens, and unreadable files", async () => {
    quietSqlite();
    let store = await storeOn();
    await openAs(store, "old");
    clock = START + 2 * DAY;
    await openAs(store, "recent");
    store.close();
    disk.disk.set(`${await folderOf("broken")}deck-0.sqlite3`, new TextEncoder().encode("x".repeat(600)));

    clock = START + UNUSED_MS + DAY;
    store = await storeOn();
    expect(disk.files.list()).toEqual([await pathOf("recent")]);
    // Open replicas are in use: never wiped as unused.
    const recent = await openAs(store, "recent");
    clock += UNUSED_MS * 2;
    expect(await store.wipeUnused()).toBe(0);
    expect(recent.closed).toBe(false);
  });

  it("counts a write, and opening it again, as use of a replica that has been open for long", async () => {
    let store = await storeOn();
    const written = await openAs(store, "writer");
    await openAs(store, "reader");
    await openAs(store, "neither");
    clock += UNUSED_MS;
    new ReplicaWrites(written).write(null, { id: "w1", method: "cards.create", args: {}, now: clock, caller: null }, { keep: true });
    await openAs(store, "reader");
    store.close();
    clock += DAY;
    store = await storeOn();
    expect(disk.files.list().sort()).toEqual([await pathOf("writer"), await pathOf("reader")].sort());
    expect(await store.writesSaved("writer", DECK)).toEqual(["w1"]);
  });

  it("deletes none to make room for one that was being opened as the store closed", async () => {
    const store = await storeOn();
    (await openAs(store, "mia")).close();
    let refuse;
    const asked = new Promise((resolve) => {
      disk.files.open = () => new Promise((_, reject) => resolve((refuse = () => reject(new NoMoreFilesError()))));
    });
    const opening = openAs(store, "noah");
    await asked;
    store.close();
    refuse();
    await expect(opening).rejects.toThrow("no more files");
    expect([...disk.disk.keys()]).toEqual([await pathOf("mia")]);
  });

  it("refuses work once the store is closed, which closes its replicas and releases the files", async () => {
    const store = await storeOn();
    const replica = await openAs(store, "mia");
    store.close();
    expect(replica.closed).toBe(true);
    expect(disk.openNow()).toEqual([]);
    await expect(openAs(store, "mia")).rejects.toThrow(/closed/);
  });
});

describe("files", () => {
  /** sqlite3 with the SAH pool and `getDirectory` watched; neither may be reached by a memory store. */
  function watched(directory) {
    const install = vi.fn(() => Promise.reject(new Error("no pool in Node")));
    const getDirectory = vi.fn(directory);
    vi.stubGlobal("navigator", { storage: { getDirectory } });
    return { engine: { ...sqlite3, installOpfsSAHPoolVfs: install }, install, getDirectory };
  }

  it("never touch the file system in memory mode", async () => {
    const { engine, install, getDirectory } = watched(async () => ({}));
    const store = await ReplicaStore.open({ mode: "memory", sqlite3: engine }, storeConfig);
    expect([store.saved, store.fallback]).toEqual([false, null]);
    const replica = await store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations });
    replica.applySnapshot(snapshot);
    replica.close();
    // Kept in memory while the store lives.
    expect(rowsOf((await store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations })).db, "cards")).toHaveLength(1);
    await store.wipePerson("mia");
    store.close();
    expect(install).not.toHaveBeenCalled();
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it("fall back to memory where getDirectory throws (Safari private browsing), and outside a browser", async () => {
    const { engine, install } = watched(() => Promise.reject(Object.assign(new Error("transient"), { name: "UnknownError" })));
    const store = await ReplicaStore.open({ mode: "saved", sqlite3: engine }, storeConfig);
    expect([store.saved, store.fallback]).toEqual([false, "private file system refused: UnknownError"]);
    expect(install).not.toHaveBeenCalled();
    (await store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations })).applySnapshot(snapshot);
    store.close();

    vi.unstubAllGlobals();
    vi.stubGlobal("navigator", {});
    expect((await ReplicaStore.open({ mode: "saved", sqlite3: engine }, storeConfig)).fallback).toBe("no private file system");
    expect((await ReplicaStore.open({ mode: "saved", sqlite3 }, storeConfig)).fallback).toBe("no SAH pool in this build");
  });

  it("open saved replicas in the SAH pool with exclusive locking and WAL, and delete their journals with them", async () => {
    const names = new Set();
    const statements = [];
    let capacity = 0;
    const pool = {
      isPaused: vi.fn(() => true),
      unpauseVfs: vi.fn(async () => pool),
      pauseVfs: vi.fn(() => pool),
      getFileNames: () => [...names],
      getFileCount: () => names.size,
      getCapacity: () => capacity,
      reserveMinimumCapacity: vi.fn(async (minimum) => (capacity = Math.max(capacity, minimum))),
      unlink: vi.fn((name) => names.delete(name)),
      OpfsSAHPoolDb: function OpfsSAHPoolDb(path) {
        names.add(path);
        names.add(`${path}-wal`);
        const db = new sqlite3.oo1.DB(":memory:", "c");
        const exec = db.exec.bind(db);
        db.exec = (sql) => {
          if (typeof sql === "string" && sql.startsWith("PRAGMA")) statements.push(sql);
          return exec(sql);
        };
        return db;
      },
    };
    const { engine, install } = watched(async () => ({}));
    install.mockResolvedValue(pool);

    const store = await ReplicaStore.open({ mode: "saved", sqlite3: engine }, storeConfig);
    expect(store.saved).toBe(true);
    expect(install).toHaveBeenCalledWith({ name: LOCATION.poolName, initialCapacity: 8, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true });
    expect(pool.unpauseVfs).toHaveBeenCalled();
    const replica = await store.openReplica({ person: "mia", object: DECK, schemaVersion: SCHEMA, migrations });
    expect(statements.slice(0, 3)).toEqual(["PRAGMA locking_mode = EXCLUSIVE", "PRAGMA journal_mode = WAL", "PRAGMA foreign_keys = OFF"]);
    expect(pool.reserveMinimumCapacity).toHaveBeenCalledWith(2);
    expect(await store.wipeReplica("mia", DECK)).toBe(true);
    expect(replica.closed).toBe(true);
    expect(pool.unlink).toHaveBeenCalledWith(replica.path);
    expect(pool.unlink).toHaveBeenCalledWith(`${replica.path}-wal`);
    expect(names.size).toBe(0);
    store.close();
    expect(pool.pauseVfs).toHaveBeenCalled();
  });
});
