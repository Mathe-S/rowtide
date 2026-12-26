import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_WRITE_BYTES, SCHEMA_RETRY_MS } from "../../src/browser/index.ts";
import { createHub, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture } from "../support/transport/fixture.mjs";
import { ORIGIN, PERSON, until } from "../support/transport/test-hub.mjs";

// What is too large to send, and a replica compared with the object's rows.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["b", PERSON, "car", 0],
]);
const body = async (on, id) => (await on.query("cards.get", { id })).value?.body ?? null;
/** The hub again, with a limit of its own. */
const limited = (maxWriteBytes, deps = {}) => {
  f.hub.close();
  f.hub = createHub({ app: { maxWriteBytes }, origin: ORIGIN, openSocket: f.server.openSocket, random: () => 0, testHooks: true, locks: f.locks, ...deps });
};
const checked = (on) => on.messages.filter((message) => message.t === "checked");

describe("a write too large to send", () => {
  it("isn't run in the replica, and those after it go out", async () => {
    const on = await f.ready();
    const large = "x".repeat(DEFAULT_MAX_WRITE_BYTES);
    expect(await on.write("cards.setBody", { id: "a", body: large }, "w-large")).toEqual({ local: false, reason: "too-large" });
    expect(await body(on, "a")).toBe("house");
    expect(await on.write("cards.setBody", { id: "a", body: "next" }, "w-next")).toMatchObject({ local: true });
    await until(() => expect(on.settled("w-next")).toMatchObject({ outcome: "confirmed" }));
    expect(f.muts().map(({ id }) => id)).toEqual(["w-next"]);
  });

  it("counts bytes, as the host sets them", async () => {
    limited(250);
    const on = await f.ready();
    expect(await on.write("cards.setBody", { id: "a", body: "a".repeat(80) })).toMatchObject({ local: true });
    expect(await on.write("cards.setBody", { id: "a", body: "\u00f8".repeat(80) })).toEqual({ local: false, reason: "too-large" });
  });

  it("ends as a late outcome when it was saved under a higher limit, and doesn't hold up the others", async () => {
    const first = await f.ready();
    f.drop();
    expect(await first.write("cards.setBody", { id: "a", body: "y".repeat(180) }, "w-saved")).toMatchObject({ local: true });
    expect(await first.write("cards.setBody", { id: "b", body: "car!" }, "w-small")).toMatchObject({ local: true });
    f.disk.files.release();
    f.server.add(f.board);
    limited(200);
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(on.late()).toMatchObject([{ id: "w-saved", method: "cards.setBody", outcome: "refused", error: { code: "too_large" } }]));
    await until(() => expect(f.board.ran).toEqual(["w-small"]));
    expect(await body(on, "a")).toBe("house");
    expect(await body(on, "b")).toBe("car!");
  });
});

describe("a row the object can't send", () => {
  it("stops the replica with a reason, keeps what it holds, and tries again later", async () => {
    const on = await f.ready();
    fakeClock();
    f.board.broadcast({ t: "error", error: { code: "too_large" } });
    await until(() => expect(on.status()?.phase).toBe("too-large"));
    f.board.commit({ upsert: [["a", PERSON, "smaller", 0]] });
    const syncs = f.syncs().length;
    await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS - 5_000);
    expect(f.syncs()).toHaveLength(syncs);
    await vi.advanceTimersByTimeAsync(10_000);
    await f.current(on);
    // From what it held: no snapshot was fetched again.
    expect([await body(on, "a"), f.board.snapshots]).toEqual(["smaller", 1]);
  });
});

describe("the writes of a replica that stopped for one", () => {
  const stop = async (on) => {
    f.board.broadcast({ t: "error", error: { code: "too_large" } });
    await until(() => expect(on.status()?.phase).toBe("too-large"));
  };

  it("are confirmed where the object had answered, and kept where it hadn't", async () => {
    const on = await f.ready();
    // It ran and was answered, but its delta didn't come.
    const [{ connection }] = f.server.openSockets(f.board);
    f.board.holdMutations = true;
    expect(await on.write("cards.setBody", { id: "a", body: "ran" }, "w-ran")).toMatchObject({ local: true });
    expect(await on.write("cards.setBody", { id: "b", body: "unknown" }, "w-unknown")).toMatchObject({ local: true });
    await until(() => expect(f.board.held).toHaveLength(2));
    connection.send({ t: "mutResult", id: "w-ran", value: null, version: 9 });
    await stop(on);
    expect(on.settled("w-ran")).toMatchObject({ outcome: "confirmed" });
    expect(on.settled("w-unknown")).toEqual({ t: "settled", object: "board/home", id: "w-unknown", outcome: "kept" });
  });

  it("go out again after the wait when no tab heard how they ended", async () => {
    const maker = f.tab();
    const holder = f.holder();
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    maker.open();
    await f.current(maker);
    f.board.holdMutations = true;
    expect(await maker.write("cards.setBody", { id: "a", body: "kept" }, "w-kept")).toMatchObject({ local: true });
    await until(() => expect(f.board.held).toHaveLength(1));
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${maker.id}`);
    fakeClock();
    await stop(on);
    f.board.held = [];
    f.board.holdMutations = false;
    await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS + 5_000);
    await until(() => expect(f.board.ran).toEqual(["w-kept"]));
    await until(async () => expect((await on.inspect()).writes).toEqual([]));
    expect(await body(on, "a")).toBe("kept");
  });
});

describe("a replica compared with the object's rows", () => {
  it("says it holds the same, with its own waiting writes left out", async () => {
    f.board.checks = true;
    f.board.holdMutations = true;
    const on = f.tab();
    f.hold(on);
    on.open();
    await f.current(on);
    expect(await on.write("cards.setBody", { id: "a", body: "waits" })).toMatchObject({ local: true });
    await until(() => expect(checked(on).at(-1)).toMatchObject({ object: "board/home", version: 1, mismatches: [] }));
    expect((await on.inspect()).link.counters).toMatchObject({ checks: 1, mismatches: 0, snapshots: 1, failures: 0 });
    expect(await body(on, "a")).toBe("waits");
  });

  it("names the table and the counts when it differs, and fetches the replica again, once", async () => {
    f.board.checks = true;
    f.board.misread = true;
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(checked(on)).toHaveLength(2));
    await f.current(on);
    // It still differs after a snapshot: told again, but not fetched for ever.
    expect(checked(on).map(({ mismatches }) => mismatches)).toEqual([[{ table: "cards", server: 3, replica: 2 }], [{ table: "cards", server: 3, replica: 2 }]]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.board.snapshots).toBe(2);
    expect((await on.inspect()).link.counters).toMatchObject({ checks: 2, mismatches: 2, resets: 1 });
  });

  it("is fetched again for a later difference, once it had been the same", async () => {
    f.board.checks = true;
    f.board.misread = 1;
    const on = f.tab();
    f.hold(on);
    on.open();
    // The first check differs; the one after the snapshot doesn't.
    await until(() => expect(checked(on).map(({ mismatches }) => mismatches.length)).toEqual([1, 0]));
    const before = f.board.snapshots;
    f.board.misread = 1;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(f.board.snapshots).toBe(before + 1), 3_000);
  });
});
