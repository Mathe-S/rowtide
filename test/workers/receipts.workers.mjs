import { raiseVersion, recordReceipt, RECEIPT_KEEP_MS } from "@rowtide/sync/cloudflare";
import { appliedReceipts } from "../../src/cloudflare/receipts.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drain, EDITOR, label, READER, testObject } from "./support.mjs";

/**
 * A mutation's receipt and its write as one transaction, and a retry
 * answered from the receipt (`readReceipt`, `recordReceipt`), in the
 * examples' object: nothing is kept or sent when any part fails, and a
 * write whose reply was lost runs once.
 */

const object = testObject("sync-receipts");

const cards = () => object.inObject((state) => state.storage.sql.exec("SELECT id, owner FROM cards ORDER BY id, owner").toArray());
const receipts = () => object.inObject((state) => state.storage.sql.exec("SELECT caller, id FROM _mutations WHERE id LIKE 'w-%' ORDER BY caller").toArray());
const logged = () => object.inObject((state) => state.storage.sql.exec("SELECT count(*) AS n FROM _changes").one().n);

beforeEach(async () => {
  object.next();
  await object.setMember(EDITOR, "editor");
  await object.setMember(READER, "reader");
});

afterEach(() => {
  object.closeAll();
  vi.restoreAllMocks();
});

describe("a write that fails", () => {
  it("keeps nothing and sends nothing when the handler fails after its writes", async () => {
    const watcher = await object.synced(EDITOR, "editor");
    const [before, changes] = [await object.version(), await logged()];

    const answer = await object.call(EDITOR, "cards.fail", { id: "x" }, "w-fail");
    expect(answer).toMatchObject({ ok: false, error: { code: "conflict" } });

    expect(await cards()).toEqual([]);
    expect(await receipts()).toEqual([]);
    expect([await object.version(), await logged()]).toEqual([before, changes]);
    expect(await drain(watcher)).toEqual([]);

    // No receipt, so the same ID runs again and can succeed.
    expect(await object.call(EDITOR, "cards.add", { id: "x", body: "dog" }, "w-fail")).toMatchObject({ ok: true });
    expect(await cards()).toHaveLength(1);
  });

  it("keeps nothing and sends nothing when the receipt can't be recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const watcher = await object.synced(EDITOR, "editor");
    const [before, changes] = [await object.version(), await logged()];
    await object.inObject((state) =>
      state.storage.sql.exec("CREATE TRIGGER refuse_receipts BEFORE INSERT ON _mutations WHEN NEW.id LIKE 'w-%' BEGIN SELECT RAISE(ABORT, 'no receipts'); END"),
    );

    const answer = await object.call(EDITOR, "cards.add", { id: "x", body: "dog" }, "w-receipt");
    expect(answer).toMatchObject({ ok: false, error: { code: "internal" } });

    expect(await cards()).toEqual([]);
    expect(await receipts()).toEqual([]);
    expect([await object.version(), await logged()]).toEqual([before, changes]);
    expect(await drain(watcher)).toEqual([]);

    await object.inObject((state) => state.storage.sql.exec("DROP TRIGGER refuse_receipts"));
    expect(await object.call(EDITOR, "cards.add", { id: "x", body: "dog" }, "w-receipt")).toMatchObject({ ok: true });
    expect((await watcher.next("delta")).to).toBe(before + 1);
    expect(await cards()).toHaveLength(1);
  });

  it("refuses an ID longer than a device may ask about, before anything runs", async () => {
    const reader = await object.synced(READER, "reader");
    const id = "w-".padEnd(201, "x");
    reader.send({ t: "mut", id, method: "cards.add", args: { id: "a", body: "x" }, now: Date.now() });
    expect((await reader.next("error", id)).error).toEqual({ code: "invalid_args" });
    for (const other of [id, ""]) expect(await object.call(EDITOR, "cards.add", { id: "a", body: "x" }, other)).toEqual({ ok: false, error: { code: "invalid_args" }, ran: false });
    expect(await cards()).toEqual([]);
    expect(await receipts()).toEqual([]);
  });

  it("refuses before any write when the caller may not call the method", async () => {
    const before = await object.version();
    expect(await object.call("stranger", "cards.add", { id: "x", body: "dog" }, "w-refused")).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await cards()).toEqual([]);
    expect(await receipts()).toEqual([]);
    expect(await object.version()).toBe(before);
  });
});

describe("a write whose reply was lost", () => {
  it("runs once when the device comes back and sends it again", async () => {
    const from = await object.version();
    const first = await object.open(EDITOR);
    first.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    await first.next("delta");
    first.send({ t: "mut", id: "w-lost", method: "cards.add", args: { id: "x", body: "dog" } });
    // Committed (its delta arrived); the socket goes before the device reads the confirmation.
    expect((await first.next("delta")).applied).toEqual(["w-lost"]);
    first.close();

    const back = await object.open(EDITOR);
    back.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    expect((await back.next("delta")).applied).toEqual(["w-lost"]);
    // The rest of the catch-up (tables that depend on cards).
    await drain(back);
    const at = await object.version();
    back.send({ t: "mut", id: "w-lost", method: "cards.add", args: { id: "x", body: "dog" } });
    expect(await back.next("mutResult", "w-lost")).toMatchObject({ value: null, version: at });

    // One card, one receipt, no second commit and no second delta.
    expect(await cards()).toHaveLength(1);
    expect(await receipts()).toHaveLength(1);
    expect(await object.version()).toBe(at);
    expect(await drain(back)).toEqual([]);
  });

  it("answers a retry with the first result, even with other arguments", async () => {
    const first = await object.call(EDITOR, "notes.add", { body: "one" }, "w-note");
    const again = await object.call(EDITOR, "notes.add", { body: "two" }, "w-note");
    expect(first.ok && again.ok && again.value === first.value).toBe(true);
    expect(await object.inObject((state) => state.storage.sql.exec("SELECT body FROM notes").toArray())).toEqual([{ body: "one" }]);
  });

  it("runs another person's write with the same ID as their own", async () => {
    expect(await object.call(EDITOR, "cards.add", { id: "t", body: "dog" }, "w-shared")).toMatchObject({ ok: true });
    expect(await object.call(READER, "cards.add", { id: "s", body: "cat" }, "w-shared")).toMatchObject({ ok: true });
    expect(await cards()).toEqual([
      { id: "s", owner: READER },
      { id: "t", owner: EDITOR },
    ]);
    expect((await receipts()).map((receipt) => receipt.caller).sort()).toEqual([EDITOR, READER].sort());
  });

  it("says whether a write ran to the person who made it, and to no one else", async () => {
    await object.call(EDITOR, "cards.add", { id: "t", body: "dog" }, "w-ran");
    const [mine, theirs] = [await object.synced(EDITOR, "editor"), await object.synced(READER, "reader")];
    for (const socket of [mine, theirs]) for (const id of ["w-ran", "w-never"]) socket.send({ t: "outcome", id });
    const answers = async (socket) => (await drain(socket)).filter((message) => message.t === "outcome").map(({ id, ran }) => [id, ran]);
    expect(await answers(mine)).toEqual([["w-ran", true], ["w-never", false]]);
    expect(await answers(theirs)).toEqual([["w-ran", false], ["w-never", false]]);
    for (const id of [undefined, 7, "", "x".repeat(201)]) mine.send({ t: "outcome", id });
    expect((await drain(mine)).filter((message) => message.t === "outcome")).toEqual([]);
  });

  it("still answers from the receipt after deltas stop naming it", async () => {
    const from = await object.version();
    expect(await object.call(EDITOR, "cards.add", { id: "x", body: "dog" }, "w-old")).toMatchObject({ ok: true });
    // Two hours on: past the hour a delta looks back for applied writes, within the days a receipt is kept.
    await object.inObject((state) => state.storage.sql.exec("UPDATE _mutations SET at = at - ? WHERE id = 'w-old'", 2 * 60 * 60_000));

    const back = await object.open(EDITOR);
    back.send({ t: "sync", protocol: 1, schema: label("editor"), version: from });
    const delta = await back.next("delta");
    expect(delta.applied).toEqual([]);
    expect(delta.tables.map((change) => change.table)).toEqual(["cards"]);

    const at = await object.version();
    expect(await object.call(EDITOR, "cards.add", { id: "x", body: "dog" }, "w-old")).toMatchObject({ ok: true, value: null });
    expect(await cards()).toHaveLength(1);
    expect(await object.version()).toBe(at);
  });

  it("never lists a write recorded without a version as applied", async () => {
    // A host that raises the version only for writes to ruled tables records the others with none.
    const listed = await object.inObject((state) => {
      const { sql } = state.storage;
      const now = Date.now();
      const from = raiseVersion(sql, now) - 1;
      recordReceipt(sql, READER, "w-versioned", null, from + 1, now, RECEIPT_KEEP_MS);
      recordReceipt(sql, READER, "w-unversioned", null, null, now, RECEIPT_KEEP_MS);
      return appliedReceipts(sql, READER, from, from + 1, now);
    });
    expect(listed).toEqual(["w-versioned"]);
  });
});
