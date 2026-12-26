import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { APPLIED_WINDOW_MS, RECEIPT_KEEP_MS, ranges, readReceipt, recordReceipt, split, writeTooOld } from "../src/cloudflare/index.ts";
import { appliedReceipts, receiptsBetween } from "../src/cloudflare/receipts.ts";
import { MAX_MUTATION_ID_LENGTH } from "../src/core/index.ts";

// A Durable Object's `sql.exec` over an in-memory database.
function storage() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE _mutations (caller TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, version INTEGER, PRIMARY KEY (caller, id));
    CREATE INDEX _mutations_by_at ON _mutations (at);
    CREATE TABLE _changes (version INTEGER NOT NULL, at INTEGER NOT NULL);
  `);
  return {
    exec: (query, ...values) => {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...values) : (statement.run(...values), []);
      return { toArray: () => rows };
    },
  };
}

const DAY = 24 * 60 * 60_000;
const NOW = 1_800_000_000_000;

describe("mutation receipts", () => {
  it("answers a retry with the recorded value, for its caller only", () => {
    const sql = storage();
    expect(readReceipt(sql, "ada", "m1")).toBeUndefined();
    recordReceipt(sql, "ada", "m1", { id: "row" }, 4, NOW, DAY);
    recordReceipt(sql, "ada", "m2", null, null, NOW, DAY);
    expect(readReceipt(sql, "ada", "m1")).toEqual({ value: { id: "row" } });
    expect(readReceipt(sql, "ada", "m2")).toEqual({ value: null });
    expect(readReceipt(sql, "bo", "m1")).toBeUndefined();
    // Another caller's write under the same ID is its own.
    recordReceipt(sql, "bo", "m1", "theirs", 5, NOW, DAY);
    expect(readReceipt(sql, "ada", "m1")).toEqual({ value: { id: "row" } });
    expect(readReceipt(sql, "bo", "m1")).toEqual({ value: "theirs" });
  });

  it("refuses a second receipt for the same caller and ID", () => {
    const sql = storage();
    recordReceipt(sql, "ada", "m1", 1, 1, NOW, DAY);
    expect(() => recordReceipt(sql, "ada", "m1", 2, 2, NOW, DAY)).toThrow();
    expect(readReceipt(sql, "ada", "m1")).toEqual({ value: 1 });
  });

  it("refuses an ID no device could ask about", () => {
    const sql = storage();
    for (const id of ["", "x".repeat(MAX_MUTATION_ID_LENGTH + 1)]) expect(() => recordReceipt(sql, "ada", id, 1, 1, NOW, DAY)).toThrow("invalid_args");
    recordReceipt(sql, "ada", "x".repeat(MAX_MUTATION_ID_LENGTH), 1, 1, NOW, DAY);
  });

  it("drops receipts past their keep time as new ones are recorded", () => {
    const sql = storage();
    recordReceipt(sql, "ada", "old", 1, 1, NOW - 2 * DAY, DAY);
    recordReceipt(sql, "ada", "kept", 1, 2, NOW - DAY / 2, DAY);
    recordReceipt(sql, "ada", "new", 1, 3, NOW, DAY);
    expect(readReceipt(sql, "ada", "old")).toBeUndefined();
    expect(readReceipt(sql, "ada", "kept")).toBeDefined();
  });

  it("lists the caller's writes committed in a version range, in order, within the applied window", () => {
    const sql = storage();
    recordReceipt(sql, "ada", "before", 1, 2, NOW, DAY);
    recordReceipt(sql, "ada", "second", 1, 4, NOW, DAY);
    recordReceipt(sql, "ada", "first", 1, 3, NOW, DAY);
    recordReceipt(sql, "ada", "unversioned", 1, null, NOW, DAY);
    recordReceipt(sql, "ada", "after", 1, 6, NOW, DAY);
    recordReceipt(sql, "bo", "theirs", 1, 4, NOW, DAY);
    recordReceipt(sql, "ada", "long-ago", 1, 5, NOW - APPLIED_WINDOW_MS - 1, DAY);
    expect(appliedReceipts(sql, "ada", 2, 5, NOW)).toEqual(["first", "second"]);
    expect(appliedReceipts(sql, "bo", 2, 5, NOW)).toEqual(["theirs"]);
    // Everyone's at once for the sockets of a commit, one person's for their device.
    expect([...receiptsBetween(sql, 2, 5, NOW)]).toEqual([["ada", ["first", "second"]], ["bo", ["theirs"]]]);
    expect([...receiptsBetween(sql, 2, 5, NOW, "bo")]).toEqual([["bo", ["theirs"]]]);
    // Past the window it is no longer named, and still answers a retry.
    expect(readReceipt(sql, "ada", "long-ago")).toEqual({ value: 1 });
  });
});

describe("delta sizes", () => {
  it("splits a version range by whole versions and ends at the current one", () => {
    const counts = [
      { version: 2, n: 3 },
      { version: 3, n: 3 },
      { version: 5, n: 1 },
    ];
    expect(ranges(counts, 1, 7, 4)).toEqual([
      [1, 2],
      [2, 7],
    ]);
    expect(ranges(counts, 1, 7, 3)).toEqual([
      [1, 2],
      [2, 3],
      [3, 7],
    ]);
    expect(ranges([], 4, 4, 4)).toEqual([]);
    expect(ranges([], 4, 6, 4)).toEqual([[4, 6]]);
  });

  it("splits table changes into parts of at most the limit, always at least one", () => {
    const change = { table: "cards", upsert: { columns: ["id"], ids: ["a", "b", "c"], rows: [["a"], ["b"], ["c"]] }, remove: ["d", "e"] };
    const parts = split([change], 2);
    expect(parts.map((part) => part.map(({ upsert, remove }) => [upsert.ids, remove]))).toEqual([[[["a", "b"], []]], [[["c"], ["d"]]], [[[], ["e"]]]]);
    expect(split([], 2)).toEqual([[]]);
  });
});

describe("a write a device saved and sends days later", () => {
  const DAY = 24 * 60 * 60_000;

  it("is answered from its receipt while receipts are kept, and refused once its receipt may be gone", () => {
    const sql = storage();
    const madeAt = 1_000_000;
    // It ran a minute after it was made; the answer was lost with the browser.
    recordReceipt(sql, "ann", "w1", { ok: 1 }, 7, madeAt + 60_000, RECEIPT_KEEP_MS);
    const sixDaysOn = madeAt + 6 * DAY;
    expect(writeTooOld(madeAt, sixDaysOn)).toBe(false);
    expect(readReceipt(sql, "ann", "w1")).toEqual({ value: { ok: 1 } });
    // Later receipts prune it once it is past its keep time.
    const eightDaysOn = madeAt + 8 * DAY;
    recordReceipt(sql, "ann", "w2", null, 8, eightDaysOn, RECEIPT_KEEP_MS);
    expect(readReceipt(sql, "ann", "w1")).toBeUndefined();
    // Without the guard the repeat would run a second time.
    expect(writeTooOld(madeAt, eightDaysOn)).toBe(true);
  });

  it("lets through a write with no device time or a clock ahead, and follows the host's keep time", () => {
    expect(writeTooOld(undefined, 10 * DAY)).toBe(false);
    expect(writeTooOld(Number.NaN, 10 * DAY)).toBe(false);
    expect(writeTooOld(11 * DAY, 10 * DAY)).toBe(false);
    expect(writeTooOld(0, 2 * DAY, DAY)).toBe(true);
    expect(writeTooOld(0, DAY, DAY)).toBe(false);
  });
});
