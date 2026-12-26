import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deviceStorage } from "../../src/browser/wasm-storage.ts";
import { loadSqlite } from "../support/replica/cards.mjs";

// The replica's storage shape (the server's `ctx.storage`), over real SQLite WebAssembly in memory.

let sqlite3;
let db;
let storage;

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(() => {
  db = new sqlite3.oo1.DB(":memory:", "c");
  storage = deviceStorage(sqlite3, db);
  storage.sql.exec("CREATE TABLE words (id INTEGER PRIMARY KEY, text TEXT NOT NULL, audio BLOB)");
  storage.sql.exec("INSERT INTO words (id, text) VALUES (?, ?), (?, ?)", 1, "house", 2, "car");
});

describe("exec", () => {
  it("reads rows as objects, as arrays and one at a time", () => {
    const cursor = storage.sql.exec("SELECT id, text FROM words ORDER BY id");
    expect(cursor.columnNames).toEqual(["id", "text"]);
    expect(cursor.next()).toEqual({ done: false, value: { id: 1, text: "house" } });
    expect(cursor.toArray()).toEqual([{ id: 2, text: "car" }]);
    expect(storage.sql.exec("SELECT id, text FROM words ORDER BY id").raw().toArray()).toEqual([
      [1, "house"],
      [2, "car"],
    ]);
    expect([...storage.sql.exec("SELECT text FROM words ORDER BY id")]).toEqual([{ text: "house" }, { text: "car" }]);
    expect(storage.sql.exec("SELECT text FROM words WHERE id = ?", 2).one()).toEqual({ text: "car" });
    expect(() => storage.sql.exec("SELECT text FROM words").one()).toThrow(/exactly one/);
    expect(() => storage.sql.exec("SELECT text FROM words WHERE id = 9").one()).toThrow(/no results/);
    expect(storage.sql.databaseSize).toBeGreaterThan(0);
  });

  it("runs writes without result columns and counts the rows written", () => {
    const cursor = storage.sql.exec("UPDATE words SET text = upper(text)");
    expect(cursor.columnNames).toEqual([]);
    expect(cursor.rowsWritten).toBe(2);
    expect(cursor.toArray()).toEqual([]);
    expect(storage.sql.exec("INSERT INTO words (id, text) VALUES (3, 'sun') RETURNING id").toArray()).toEqual([{ id: 3 }]);
  });

  it("stores and returns BLOBs as ArrayBuffer, as the object's storage does", () => {
    storage.sql.exec("UPDATE words SET audio = ? WHERE id = 1", new Uint8Array([1, 2, 3]).buffer);
    const { audio } = storage.sql.exec("SELECT audio FROM words WHERE id = 1").one();
    expect(audio).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(audio)]).toEqual([1, 2, 3]);
  });

  it("runs every statement of a string and returns the last one's rows, refusing bindings across several", () => {
    const cursor = storage.sql.exec("INSERT INTO words (id, text) VALUES (5, 'town'); SELECT count(*) AS n FROM words; -- done\n");
    expect(cursor.toArray()).toEqual([{ n: 3 }]);
    // Refused before anything runs.
    expect(() => storage.sql.exec("DELETE FROM words WHERE id = ?; SELECT 2", 5)).toThrow(/one statement/);
    expect(storage.sql.exec("SELECT count(*) AS n FROM words").one()).toEqual({ n: 3 });
  });
});

describe("transactionSync", () => {
  const count = () => storage.sql.exec("SELECT count(*) AS n FROM words").one().n;

  it("commits what the closure wrote and returns its result", () => {
    expect(storage.transactionSync(() => storage.sql.exec("DELETE FROM words WHERE id = 1").rowsWritten)).toBe(1);
    expect(count()).toBe(1);
  });

  it("rolls back everything when the closure throws, nested or inside the replica's own transaction", () => {
    expect(() =>
      storage.transactionSync(() => {
        storage.sql.exec("DELETE FROM words");
        storage.transactionSync(() => storage.sql.exec("INSERT INTO words (id, text) VALUES (9, 'ø')"));
        throw new Error("refused");
      }),
    ).toThrow("refused");
    expect(count()).toBe(2);

    db.exec("BEGIN");
    storage.sql.exec("DELETE FROM words WHERE id = 1");
    expect(() =>
      storage.transactionSync(() => {
        storage.sql.exec("DELETE FROM words");
        throw new Error("refused");
      }),
    ).toThrow("refused");
    db.exec("COMMIT");
    expect(count()).toBe(1);
  });
});
