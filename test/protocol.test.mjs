import { describe, expect, it } from "vitest";
import { isSyncSnapshot, MAX_SYNC_ROW_IDS, parseSyncClientMessage, rowIdSql, SYNC_PROTOCOL } from "../src/core/index.ts";

describe("v1 requests", () => {
  const sync = { t: "sync", protocol: 1, schema: "6.29ef6bb0776b02a8:member", version: null };
  const rows = { t: "rows", table: "card_tags", ids: ['["a","dyr"]', "b"] };

  it("keeps the original version and limits", () => {
    expect(SYNC_PROTOCOL).toBe(1);
    expect(MAX_SYNC_ROW_IDS).toBe(5000);
    expect(parseSyncClientMessage({ ...sync, extra: "ignored" })).toEqual(sync);
    expect(parseSyncClientMessage({ ...rows, ids: [...rows.ids, "b"], extra: 3 })).toEqual(rows);
    const id = "x".repeat(1000);
    expect(parseSyncClientMessage({ ...rows, ids: Array(5000).fill(id) }).ids).toEqual([id]);
  });

  it("takes any table's name, and every ID a list may name", () => {
    const message = { t: "rows", table: "order lines", ids: ["", "x".repeat(1_001)] };
    expect(parseSyncClientMessage(message)).toEqual(message);
  });

  it.each([0, 1, 2, Number.MAX_SAFE_INTEGER])("leaves protocol %i for negotiation by the server", (protocol) => {
    const message = { ...sync, protocol, version: 0 };
    expect(parseSyncClientMessage(message)).toEqual(message);
  });

  it.each([
    [{ ...sync, protocol: -1 }, "bad protocol"],
    [{ ...sync, protocol: 1.5 }, "bad protocol"],
    [{ ...sync, schema: "v".repeat(201) }, "bad schema"],
    [{ ...sync, version: undefined }, "bad version"],
    [{ ...sync, version: Number.MAX_SAFE_INTEGER + 1 }, "bad version"],
    [{ ...rows, table: 3 }, "bad table"],
    [{ ...rows, ids: Array(5001).fill("a") }, "bad ids"],
    [{ ...rows, ids: ["a", 1] }, "bad ids"],
    [{ t: "mut" }, "not a sync message"],
  ])("preserves refusal %#", (input, message) => {
    expect(() => parseSyncClientMessage(input)).toThrow(new Error(message));
  });
});

it("checks the snapshot envelope at the same boundary as the holder", () => {
  const snapshot = { schema: "1:owner", version: 0, tables: [] };
  expect(isSyncSnapshot(snapshot)).toBe(true);
  expect(isSyncSnapshot({ ...snapshot, version: "0" })).toBe(false);
  expect(isSyncSnapshot({ ...snapshot, tables: {} })).toBe(false);
  expect(isSyncSnapshot(null)).toBe(false);
});

it("keeps SQLite row identifiers stable for single and ordered composite keys", () => {
  expect(rowIdSql(["id"])).toBe('CAST("id" AS TEXT)');
  expect(rowIdSql(['k"1', "k2"], "OLD.")).toBe('json_array(OLD."k""1", OLD."k2")');
  expect(() => rowIdSql([])).toThrow("A row ID needs a key");
});
