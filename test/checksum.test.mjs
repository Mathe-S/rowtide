import initialize from "@sqlite.org/sqlite-wasm";
import { expect, it } from "vitest";
import { bindAll } from "../src/browser/replica-tables.ts";
import { Checksum, checksumOf } from "../src/core/index.ts";

// Both sides of a check: the object sums the values a message holds, the device what its own SQLite gives back for them.

const values = ["", "text", "1", "null", "æøå 🎈", "a\ud800b", "line\nbreak", null, 0, 1, -1, 1.5, 0.1 + 0.2, 1e21, 5e-324, 2 ** 53, 2 ** 63, -(2 ** 70), -0, true, false];

it("is the same for values as sent and as read back from SQLite", async () => {
  const sqlite3 = await initialize();
  const db = new sqlite3.oo1.DB(":memory:");
  db.exec("CREATE TABLE x (id TEXT PRIMARY KEY, any, whole INTEGER, part REAL, words TEXT)");
  const rows = values.map((value) => [value, typeof value === "number" ? Math.trunc(value % 1e9) : null, typeof value === "number" ? value : null, String(value)]);
  const ids = rows.map((_, index) => `row-${index}`);
  const insert = db.prepare("INSERT INTO x VALUES (?, ?, ?, ?, ?)");
  rows.forEach((row, index) => {
    bindAll(sqlite3, insert, [ids[index], ...row]);
    insert.stepReset();
  });
  insert.finalize();
  // sqlite-wasm's own bind makes another number of it.
  expect(db.selectValues("SELECT part FROM x WHERE any = 1e21 OR any = 9223372036854775808.0 ORDER BY 1")).toEqual([2 ** 63, 1e21]);
  const sum = new Checksum();
  // In another order than they were sent.
  for (const [id, ...row] of db.selectArrays("SELECT id, any, whole, part, words FROM x ORDER BY id DESC")) sum.add(id, row);
  expect(sum.value).toEqual(checksumOf(ids, JSON.parse(JSON.stringify(rows))));
  db.close();
});

it("differs for each row, ID or value that differs", () => {
  const sums = [[["a"], [["x"]]], [["b"], [["x"]]], [["a"], [[""]]], [["a"], [[null]]], [["a"], [["null"]]], [["a"], [["1"]]], [["a"], [["x", ""]]], [["a", "b"], [["x"], ["x"]]], [["ax"], [[""]]], [[], []]];
  const hashes = sums.map(([ids, rows]) => checksumOf(ids, rows)).map(({ count, hash }) => `${count} ${hash}`);
  expect(new Set(hashes).size).toBe(sums.length);
  // A column's affinity may turn one into the other.
  expect(checksumOf(["a"], [[1]])).toEqual(checksumOf(["a"], [["1"]]));
  // Two swapped values aren't the same rows.
  expect(checksumOf(["a", "b"], [["x"], ["y"]])).not.toEqual(checksumOf(["a", "b"], [["y"], ["x"]]));
});
