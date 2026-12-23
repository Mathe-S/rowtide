import { describe, expect, it } from "vitest";
import { acceptsPages, isSyncSnapshot, MAX_SYNC_ROW_IDS, parseSyncClientMessage, rowIdSql, SNAPSHOT_PAGES, SYNC_PROTOCOL } from "../src/core/index.ts";

describe("requests", () => {
  const sync = { t: "sync", protocol: 1, schema: "6.29ef6bb0776b02a8:member", version: null };
  const rows = { t: "rows", table: "card_tags", ids: ['["a","dyr"]', "b"] };

  it("keeps protocol 1's messages and limits", () => {
    expect(SYNC_PROTOCOL).toBe(2);
    expect(MAX_SYNC_ROW_IDS).toBe(5000);
    expect(parseSyncClientMessage({ ...sync, extra: "ignored" })).toEqual(sync);
    expect(parseSyncClientMessage({ ...rows, ids: [...rows.ids, "b"], extra: 3 })).toEqual(rows);
    expect(parseSyncClientMessage({ ...rows, ids: Array(5000).fill("b") }).ids).toEqual(["b"]);
  });

  it("may ask for any row an object lists, however long its ID, of a table of any name", () => {
    const any = { t: "rows", table: "order-items", ids: ["x".repeat(100_000), ""] };
    expect(parseSyncClientMessage(any)).toEqual(any);
  });

  it.each([0, 1, 3, Number.MAX_SAFE_INTEGER])("leaves protocol %i for negotiation by the server", (protocol) => {
    const message = { ...sync, protocol, version: 0 };
    expect(parseSyncClientMessage(message)).toEqual(message);
  });

  it.each([
    [{ ...sync, protocol: -1 }, "bad protocol"],
    [{ ...sync, protocol: 1.5 }, "bad protocol"],
    [{ ...sync, schema: "v".repeat(201) }, "bad schema"],
    [{ ...sync, version: undefined }, "bad version"],
    [{ ...sync, version: Number.MAX_SAFE_INTEGER + 1 }, "bad version"],
    [{ ...rows, table: 7 }, "bad table"],
    [{ ...rows, ids: Array(5001).fill("a") }, "bad ids"],
    [{ ...rows, ids: ["a", 7] }, "bad ids"],
    [{ t: "mut" }, "not a sync message"],
    [{ ...sync, protocol: 2 }, "bad sync number"],
    [{ ...sync, n: -1 }, "bad sync number"],
    [{ ...sync, life: 7 }, "bad life"],
    [{ ...sync, life: "a b" }, "bad life"],
    [{ ...sync, scopes: {} }, "bad scopes"],
    [{ ...sync, scopes: Array(101).fill({ scope: "month", args: null }) }, "bad scopes"],
    [{ ...sync, scopes: [{ scope: "month", args: "x".repeat(100) }] }, "bad scope"],
    [{ t: "follow", scope: "_month" }, "bad scope"],
  ])("preserves refusal %#", (input, message) => {
    expect(() => parseSyncClientMessage(input)).toThrow(new Error(message));
  });
});

describe("protocol 2's requests", () => {
  const sync = { t: "sync", protocol: 2, schema: "6.29ef6bb0776b02a8:member", version: 4, n: 1 };

  it("carry the sync's number, the object's life and the parts held", () => {
    for (const message of [{ ...sync, life: null }, { ...sync, life: "0af3" }, { ...sync, scopes: [{ scope: "month", args: { of: "2026-12" } }] }])
      expect(parseSyncClientMessage({ ...message, extra: 1 })).toEqual(message);
    expect(parseSyncClientMessage({ t: "follow", scope: "month", extra: 1 })).toEqual({ t: "follow", scope: "month", args: null });
  });
});

it("knows a request for a snapshot in pages by its Accept header", () => {
  expect(acceptsPages(`${SNAPSHOT_PAGES}, application/json`)).toBe(true);
  expect(acceptsPages("application/json;pages=1")).toBe(true);
  for (const other of [null, undefined, "", "*/*", "application/json", "application/json; pages=2"]) expect(acceptsPages(other)).toBe(false);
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
