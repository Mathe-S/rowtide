import { describe, expect, it, vi } from "vitest";
import { IDLE_CLOSE_MS, SCHEMA_RETRY_MS } from "../../src/browser/index.ts";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, OTHER, PERSON, tabSync, until } from "../support/transport/test-hub.mjs";

// Instant writes through the hub: a tab's write runs in the holder's replica,
// waits in the object's link, goes out as `mut` and settles from the
// object's deltas, answers and refusals, across lost replies, drops,
// hand-overs and the drop limits. Real holders on real SQLite WebAssembly
// with the test device code; `FakeObject` runs the same mutations over its
// rows.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["b", PERSON, "car", 0],
  ["c", OTHER, "cat", 0],
]);
const NEW_CARD = "0b6d4a52-5f7e-4c1b-9a1e-3c2d1e0f9a8b";

const body = async (on, id) => (await on.query("cards.get", { id })).value?.body ?? null;
const objectBodies = () => [...f.board.cards.values()].map((row) => [row[0], row[2]]).sort();
/** A clock that runs on its own and that a test can move on (backoff, the idle close, the drop limits). */
const fakeClock = () => vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1 });

describe("an instant write", () => {
  it("runs in the replica, goes out with the device's clock, and a delta confirms it in place", async () => {
    f.board.clockAhead = 60_000;
    const on = await f.ready();
    const answer = await on.write("cards.setBody", { id: "a", body: "house!" }, "w1");
    expect(answer).toMatchObject({ local: true, value: { id: "a", body: "house!" } });
    const now = answer.now;
    expect(Math.abs(now - (Date.now() + 60_000))).toBeLessThan(2_000);
    // The object hasn't written anything yet: reads that went to it don't ask again.
    expect(on.changes().find((change) => change.version === 1 && change.tables.length > 0 && change.notice?.length === 0)).toMatchObject({
      tables: ["cards"],
      version: 1,
      notice: [],
    });
    await until(() => expect(on.settled("w1")).toEqual({ t: "settled", object: "board/home", id: "w1", outcome: "confirmed" }));
    expect(f.muts()).toEqual([{ t: "mut", id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" }, now }]);
    expect(await on.inspect()).toMatchObject({ writes: [], version: 2, link: { pending: [] } });
    expect(on.writes()).toEqual({ t: "writes", object: "board/home", pending: 0, lost: false });
    expect(await body(on, "a")).toBe("house!");
    // Confirmed in place: the delta changed no rows, so no tables are named, but reads that went to the object hear its commit.
    expect(on.changes().filter((change) => change.version === 2)).toEqual([{ t: "changed", object: "board/home", tables: [], version: 2, notice: ["cards"] }]);
  });

  it("refused in the replica, or not runnable there, is never sent", async () => {
    const on = await f.ready();
    expect(await on.write("cards.setBody", { id: "c", body: "cat!" })).toMatchObject({ local: true, error: { code: "forbidden" } });
    expect(await on.write("cards.add", { id: "x", body: "new" })).toEqual({ local: false, reason: "no-method" });
    expect(await on.write("comments.write", { id: 3, cardId: "a", body: "Nice" })).toEqual({ local: false, reason: "unruled" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.muts()).toEqual([]);
  });

  it("isn't ready before the replica has rows", async () => {
    const on = f.tab();
    on.open();
    expect(await on.write("cards.setBody", { id: "a", body: "house!" })).toEqual({ local: false, reason: "not-ready" });
  });
});

describe("the object's answers", () => {
  it("a refusal rolls the write back and tells the tab", async () => {
    f.board.refuse.add("cards.setBody");
    const on = await f.ready();
    expect(await on.write("cards.setBody", { id: "a", body: "house!" }, "w1")).toMatchObject({ local: true });
    await until(() => expect(on.settled("w1")).toEqual({ t: "settled", object: "board/home", id: "w1", outcome: "refused", error: { code: "forbidden" } }));
    expect(await body(on, "a")).toBe("house");
    expect(await on.inspect()).toMatchObject({ writes: [], link: { pending: [] } });
    // Its tab heard of it: nothing is kept for a later visit.
    expect(on.late() ?? []).toEqual([]);
  });

  it("doesn't send a refused write again on a new socket while the replica still has to undo it", async () => {
    const holder = f.holder();
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const drain = holder.drain.bind(holder);
    let failing = true;
    holder.drain = (args) => {
      if (failing) throw new Error("disk I/O error");
      return drain(args);
    };
    f.board.refuse.add("cards.setBody");
    await on.write("cards.setBody", { id: "a", body: "house!" }, "w1");
    await until(() => expect(f.muts()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // By the time the next socket opens, the object would take it.
    f.board.refuse.clear();
    f.drop()();
    await until(() => expect(f.board.sockets).toBe(2), 3_000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    failing = false;
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "refused" }), 3_000);
    expect(f.muts()).toHaveLength(1);
    expect(f.board.ran).toEqual([]);
    await until(async () => expect(await body(on, "a")).toBe("house"), 3_000);
  });

  it("a retry after a lost reply writes once", async () => {
    const on = await f.ready();
    f.board.loseNextReply = true;
    expect(await on.write("cards.create", { id: NEW_CARD, body: "new" }, "w1")).toMatchObject({ local: true });
    // The object committed it, but the socket dropped before its delta and answer: a new socket sends it again.
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" }));
    expect(f.board.sockets).toBe(2);
    expect(f.muts().map((message) => message.id)).toEqual(["w1", "w1"]);
    expect(f.board.ran).toEqual(["w1"]);
    expect(await body(on, NEW_CARD)).toBe("new");
    expect(await on.inspect()).toMatchObject({ writes: [], link: { pending: [] } });
  });

  it("a delta between two pending writes ends in the object's state", async () => {
    const on = await f.ready();
    f.board.holdMutations = true;
    await on.write("cards.setBody", { id: "a", body: "house!" }, "w1");
    await on.write("cards.create", { id: NEW_CARD, body: "new" }, "w2");
    f.board.commit({ upsert: [["b", PERSON, "car?", 0]] });
    await until(() => expect(on.status()?.version).toBe(2));
    expect([await body(on, "a"), await body(on, "b"), await body(on, NEW_CARD)]).toEqual(["house!", "car?", "new"]);
    expect((await on.inspect()).writes).toEqual(["w1", "w2"]);
    f.board.release();
    await until(() => expect(on.settled("w2")).toMatchObject({ outcome: "confirmed" }));
    expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" });
    expect(objectBodies()).toEqual([
      [NEW_CARD, "new"],
      ["a", "house!"],
      ["b", "car?"],
      ["c", "cat"],
    ]);
    const mine = await on.query("cards.mine");
    expect(mine.value.map((card) => [card.id, card.body])).toEqual([
      [NEW_CARD, "new"],
      ["a", "house!"],
      ["b", "car?"],
    ]);
    expect(await on.inspect()).toMatchObject({ writes: [], link: { pending: [] } });
  });
});

describe("a drop", () => {
  it("keeps writes in the replica and sends them on reconnect, in order, under their first IDs", async () => {
    const on = await f.ready();
    const back = f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    for (const [id, card, text] of [
      ["w1", "a", "house!"],
      ["w2", "b", "car!"],
      ["w3", "a", "house?"],
    ]) {
      expect(await on.write("cards.setBody", { id: card, body: text }, id)).toMatchObject({ local: true });
    }
    expect(f.muts()).toEqual([]);
    expect(await body(on, "a")).toBe("house?");
    expect(on.writes()).toMatchObject({ pending: 3, lost: false });
    back();
    await until(() => expect(on.settled("w3")).toMatchObject({ outcome: "confirmed" }), 6_000);
    expect(f.muts().map((message) => message.id)).toEqual(["w1", "w2", "w3"]);
    expect(f.board.ran).toEqual(["w1", "w2", "w3"]);
    expect(objectBodies()).toEqual([
      ["a", "house?"],
      ["b", "car!"],
      ["c", "cat"],
    ]);
    expect(on.writes()).toMatchObject({ pending: 0, lost: false });
  });

  it("past the drop limits is lost: new writes aren't run, waiting ones still go, and it clears on reconnect", async () => {
    f.restart({ writeLimits: { writes: 2, ms: 60_000 } });
    const on = await f.ready();
    const back = f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    expect(await on.write("cards.setBody", { id: "a", body: "1" }, "w1")).toMatchObject({ local: true });
    expect(await on.write("cards.setBody", { id: "a", body: "2" }, "w2")).toMatchObject({ local: true });
    expect(await on.write("cards.setBody", { id: "a", body: "3" }, "w3")).toEqual({ local: false, reason: "lost" });
    expect(on.writes()).toEqual({ t: "writes", object: "board/home", pending: 2, lost: true });
    expect((await on.inspect()).link.lost).toBe(true);
    back();
    await until(() => expect(on.settled("w2")).toMatchObject({ outcome: "confirmed" }), 6_000);
    expect(on.writes()).toMatchObject({ pending: 0, lost: false });
    expect(f.board.ran).toEqual(["w1", "w2"]);
  });
});

describe("a hand-over", () => {
  it("runs the pending writes again in the next holder's replica, before it reads", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    await until(() => expect(second.status()).toEqual({ phase: "current", version: 1 }));
    f.board.holdMutations = true;
    await first.write("cards.setBody", { id: "a", body: "house!" }, "w1");
    // The holder tab closes: its worker ends and the files keep the write and its undo entry.
    f.disk.files.release();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.state()?.holder).toBe(false));
    f.hold(second);
    await until(() => expect(second.status()?.phase).toBe("current"));
    expect(await second.inspect()).toMatchObject({ writes: ["w1"], link: { pending: ["w1"], sockets: 1 } });
    expect(await body(second, "a")).toBe("house!");
    f.board.release();
    await until(async () => expect((await second.inspect()).link.pending).toEqual([]));
    expect(await second.inspect()).toMatchObject({ writes: [] });
    expect(await body(second, "a")).toBe("house!");
  });
});

describe("a write whose tab closes at once", () => {
  /** The holding tab and another on the board. The first posts a write and closes before the hub has answered. */
  async function scene(given = f.holder()) {
    const first = f.tab();
    const second = f.tab();
    f.hold(first, given);
    first.open();
    second.open();
    await until(() => expect(second.status()).toEqual({ phase: "current", version: 1 }));
    const post = (method, args, id) =>
      first.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id, method, args } });
    const close = () => {
      first.send({ t: "bye" });
      // Its worker ends with it.
      f.disk.files.release();
    };
    return { first, second, post, close };
  }

  it("goes to the object though that tab held the copies, once, and shows in the next holder's copy", async () => {
    const { second, post, close } = await scene();
    f.board.holdMutations = true;
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    close();
    await until(() => expect(f.muts()).toMatchObject([{ id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" } }]));
    f.hold(second);
    await until(() => expect(second.status()?.phase).toBe("current"));
    expect(await body(second, "a")).toBe("house!");
    f.board.release();
    await until(async () => expect(await second.inspect()).toMatchObject({ writes: [], link: { pending: [] } }));
    expect(f.board.ran).toEqual(["w1"]);
    expect(f.muts()).toHaveLength(1);
    expect(await body(second, "a")).toBe("house!");
  });

  it("goes when the holder had begun to run it, and saved it", async () => {
    // The answer never comes: the worker ended after its commit.
    const given = f.holder();
    const handlers = given.handlers();
    let saved = false;
    given.handlers = () => ({
      ...handlers,
      write: async (args) => {
        await handlers.write(args);
        saved = true;
        return new Promise(() => undefined);
      },
    });
    const { second, post, close } = await scene(given);
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    await until(() => expect(saved).toBe(true));
    close();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    f.hold(second);
    await until(() => expect(second.status()?.phase).toBe("current"));
    await until(async () => expect(await second.inspect()).toMatchObject({ writes: [], link: { pending: [] } }));
    expect(f.board.ran).toEqual(["w1"]);
    expect(await body(second, "a")).toBe("house!");
  });

  it("goes too when the hub hears that the tab closed before it hears of the write", async () => {
    const { first, second, post } = await scene();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.state()?.holder).toBe(false));
    f.disk.files.release();
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(objectBodies()).toContainEqual(["a", "house!"]);
  });

  it("goes out once the network is back, though no tab has the object open any more", async () => {
    const { first, second, post } = await scene();
    const other = boardSpec("other");
    f.server.add(new FakeObject(other.kind, other.name, []));
    second.open(other);
    second.close();
    const back = f.drop();
    await until(() => expect(first.status()?.phase).toBe("retrying"));
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.state()?.holder).toBe(false));
    f.disk.files.release();
    // The link had given up its next try with the last tab that wanted it.
    await new Promise((resolve) => setTimeout(resolve, 600));
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    back();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
  });

  it("goes out when the socket had dropped with nothing left to send, while the replica was still running it", async () => {
    const given = f.holder();
    const handlers = given.handlers();
    let runs;
    const gate = new Promise((resolve) => (runs = resolve));
    let begun = false;
    given.handlers = () => ({
      ...handlers,
      write: async (args) => {
        begun = true;
        await gate;
        return handlers.write(args);
      },
    });
    const { first, second, post } = await scene(given);
    // The tab that holds the replicas stays, and no longer has the object open.
    second.close();
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    first.close();
    await until(() => expect(begun).toBe(true));
    f.drop()();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.server.openSockets(f.board)).toEqual([]);
    runs();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
  });

  it("goes out when the replica ran it after the link had given up its next try, and no tab opens the object again", async () => {
    fakeClock();
    const { first, second, post } = await scene();
    second.close();
    const back = f.drop();
    await until(() => expect(first.status()?.phase).toBe("retrying"));
    first.close();
    await vi.advanceTimersByTimeAsync(2_000);
    back();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.server.openSockets(f.board)).toEqual([]);
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    await until(() => expect(f.board.ran).toEqual(["w1"]));
  });

  it("isn't run as the person who signed in meanwhile", async () => {
    const { first, post } = await scene();
    const other = f.tab(OTHER);
    other.open();
    await until(() => expect(first.state()?.ended).toBe("replaced"));
    // The holding tab serves the next person, so nothing but the hub's check stands in the way.
    await until(() => expect(other.status()?.phase).toBe("current"));
    post("cards.setBody", { id: "c", body: "cat!" }, "w1");
    first.send({ t: "bye" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.muts()).toEqual([]);
    expect(objectBodies()).toContainEqual(["c", "cat"]);
  });

  it("is told to the other tabs as a late outcome when the object refuses it", async () => {
    const { second, post, close } = await scene();
    // Someone else's card.
    post("cards.setBody", { id: "c", body: "cat!" }, "w1");
    close();
    f.hold(second);
    await until(() => expect(second.late()).toMatchObject([{ id: "w1", method: "cards.setBody", error: { code: "forbidden" } }]));
    expect(objectBodies()).toContainEqual(["c", "cat"]);
  });

  it("is told as refused too when the next copy was already opening as the hub took it", async () => {
    const { second, post, close } = await scene();
    const next = f.holder();
    const handlers = next.handlers();
    let opened = null;
    let answer = () => {};
    const gate = new Promise((resolve) => {
      answer = resolve;
    });
    next.handlers = () => ({
      ...handlers,
      open: async (args) => {
        opened = await handlers.open(args);
        await gate;
        return opened;
      },
    });
    close();
    f.hold(second, next);
    await until(() => expect(opened).toMatchObject({ writes: [] }));
    post("cards.setBody", { id: "c", body: "cat!" }, "w1");
    await until(() => expect(f.muts()).toHaveLength(1));
    answer();
    await until(() => expect(second.late()).toMatchObject([{ id: "w1", error: { code: "forbidden" } }]));
    expect(await second.inspect()).toMatchObject({ writes: [], link: { pending: [] } });
  });

  it("shows in a replica that was already opening as the hub took it", async () => {
    const { second, post, close } = await scene();
    const next = f.holder();
    const handlers = next.handlers();
    let opened = null;
    let answer = () => {};
    const gate = new Promise((resolve) => {
      answer = resolve;
    });
    next.handlers = () => ({
      ...handlers,
      open: async (args) => {
        opened = await handlers.open(args);
        await gate;
        return opened;
      },
    });
    f.board.holdMutations = true;
    close();
    f.hold(second, next);
    await until(() => expect(opened).toMatchObject({ writes: [] }));
    post("cards.setBody", { id: "a", body: "house!" }, "w1");
    await until(() => expect(f.muts()).toHaveLength(1));
    answer();
    await until(async () => expect(await body(second, "a")).toBe("house!"));
    f.board.release();
    await until(async () => expect(await second.inspect()).toMatchObject({ writes: [], link: { pending: [] } }));
    expect(f.board.ran).toEqual(["w1"]);
  });

  it("is told as refused though the replica couldn't list it", async () => {
    const { second, post, close } = await scene();
    const next = f.holder();
    const handlers = next.handlers();
    let opened = null;
    let answer = () => {};
    const gate = new Promise((resolve) => {
      answer = resolve;
    });
    next.handlers = () => ({
      ...handlers,
      open: async (args) => {
        opened = await handlers.open(args);
        await gate;
        return opened;
      },
      // Its disk fails as it is given the write.
      write: () => Promise.reject(new Error("disk I/O error")),
    });
    close();
    f.hold(second, next);
    await until(() => expect(opened).toMatchObject({ writes: [] }));
    post("cards.setBody", { id: "c", body: "cat!" }, "w1");
    await until(() => expect(f.muts()).toHaveLength(1));
    answer();
    await until(() => expect(second.late()).toMatchObject([{ id: "w1", method: "cards.setBody", error: { code: "forbidden" } }]));
    expect(objectBodies()).toContainEqual(["c", "cat"]);
  });

  it("isn't taken when the tab is there to send it another way", async () => {
    const { first, second, post } = await scene();
    post("cards.add", { id: "x", body: "new" }, "w1");
    await until(() => expect(first.messages.find((message) => message.t === "answer" && message.id === 900)?.value).toEqual({ local: false, reason: "no-method" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.muts()).toEqual([]);
    expect((await second.inspect()).link.pending).toEqual([]);
  });
});

describe("writes that outlive their tab", () => {
  /** One tab holds the replicas with nothing open; another opens the board and writes. */
  async function writer() {
    f.hold(f.tab());
    const on = f.tab();
    on.open();
    await f.current(on);
    return on;
  }

  it("keep the link open past the idle close after their tab closed, go to the object, and then the link closes", async () => {
    fakeClock();
    const on = await writer();
    f.board.holdMutations = true;
    expect(await on.write("cards.setBody", { id: "a", body: "house!" }, "w1")).toMatchObject({ local: true });
    await until(() => expect(f.muts().map((message) => message.id)).toEqual(["w1"]));
    // The tab closes with its write still waiting for the object.
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${on.id}`);
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
    expect(f.server.openSockets(f.board)).toHaveLength(1);
    f.board.release();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(objectBodies()).toContainEqual(["a", "house!"]);
    // Settled: nothing keeps the link any more.
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(0));
  });

  it("are sent after a drop though no tab has the object open any more", async () => {
    fakeClock();
    const on = await writer();
    const back = f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    expect(await on.write("cards.setBody", { id: "b", body: "car!" }, "w1")).toMatchObject({ local: true });
    on.close();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
    expect(on.settled("w1")).toBeUndefined();
    back();
    await until(async () => {
      await vi.advanceTimersByTimeAsync(100);
      expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" });
    }, 6_000);
    expect(f.board.ran).toEqual(["w1"]);
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(0));
  });

  it("past the drop limits with no tab left on the object, are kept by a replica that saves them and the link closes", async () => {
    f.restart({ writeLimits: { writes: 200, ms: 30_000 } });
    fakeClock();
    const on = await writer();
    f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    expect(await on.write("cards.setBody", { id: "a", body: "house!" }, "w1")).toMatchObject({ local: true });
    on.close();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
    expect(on.settled("w1")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => expect(on.settled("w1")).toEqual({ t: "settled", object: "board/home", id: "w1", outcome: "kept" }));
    // Closed for good: the object coming back gets no socket and no write.
    const sockets = f.board.sockets;
    f.server.add(f.board);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.board.sockets).toBe(sockets);
    expect(f.board.ran).toEqual([]);
  });

  /** The board's writer offline, with one write waiting. */
  async function offlineWriter(app) {
    f.restart({ app });
    fakeClock();
    const on = await writer();
    const back = f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    expect(await on.write("cards.setBody", { id: "a", body: "house!" }, "w1")).toMatchObject({ local: true });
    return { on, back };
  }

  it("wait as long as the device is offline in a saved replica, and go when the object is back", async () => {
    const { on, back } = await offlineWriter();
    on.close();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(on.settled("w1")).toBeUndefined();
    back();
    await until(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" });
    }, 120_000);
    expect(f.board.ran).toEqual(["w1"]);
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(0));
  });

  it("wait in a saved replica past the host's count too: only new ones are refused", async () => {
    const { on, back } = await offlineWriter({ savedWrites: { maxWaiting: 1 } });
    expect(await on.write("cards.setBody", { id: "b", body: "car!" }, "w2")).toEqual({ local: false, reason: "lost" });
    on.close();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(on.settled("w1")).toBeUndefined();
    back();
    await until(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" });
    }, 120_000);
  });

  it("still close 10 s after the last tab lets go when none wait", async () => {
    fakeClock();
    const on = await writer();
    on.close();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1_000);
    expect(f.server.openSockets(f.board)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(0));
  });
});

describe("a hub that restarted while the device was offline", () => {
  it("doesn't give the connection up after two minutes once a saved replica is open", async () => {
    const first = f.tab();
    const holder = f.hold(first);
    first.open();
    await f.current(first);
    f.hub.close();
    await holder.close();
    f.server.objects.delete(f.board.path);
    fakeClock();
    f.restart({ online: () => false });
    const on = f.tab();
    on.open();
    // The tab hands its write over before any tab holds the replicas.
    on.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" }, now: Date.now() } });
    await until(() => expect(on.writes()).toMatchObject({ pending: 1 }));
    await vi.advanceTimersByTimeAsync(30_000);
    f.hold(on);
    await until(() => expect(on.status()?.version).toBe(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(on.writes()).toMatchObject({ pending: 1, lost: false });
    expect(await on.write("cards.setBody", { id: "b", body: "car!" }, "w2")).toMatchObject({ local: true });
  });

  it("takes the connection as lost again only while no saved replica is open", async () => {
    f.server.objects.delete(f.board.path);
    fakeClock();
    f.restart({ online: () => false });
    const on = f.tab();
    on.open();
    on.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" }, now: Date.now() } });
    await until(() => expect(on.writes()).toMatchObject({ pending: 1 }));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await until(() => expect(on.writes()).toMatchObject({ lost: true }));
    f.hold(on);
    await until(() => expect(on.writes()).toMatchObject({ pending: 1, lost: false }));
  });
});

describe("the tab API", () => {
  it("writes in the replica, counts waiting writes for the leave warning, and settles", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    expect(replica.instant).toEqual(["cards.create", "cards.setBody", "comments.write"]);
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));

    f.board.holdMutations = true;
    const written = await replica.write("cards.setBody", { id: "a", body: "house!" });
    if (!written.local || !("value" in written)) throw new Error(`Not written: ${JSON.stringify(written)}`);
    expect(written.value).toMatchObject({ id: "a", body: "house!" });
    expect(await replica.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house!" } });
    await until(() => expect(sync.state).toMatchObject({ pendingWrites: 1, lost: false }));
    f.board.release();
    expect(await written.settled).toEqual({ outcome: "confirmed" });
    await until(() => expect(sync.state.pendingWrites).toBe(0));

    f.board.refuse.add("cards.setBody");
    const refused = await replica.write("cards.setBody", { id: "b", body: "car!" });
    if (!refused.local || !("value" in refused)) throw new Error("Not written");
    expect(await refused.settled).toEqual({ outcome: "refused", error: { code: "forbidden" } });
    expect(await replica.query("cards.get", { id: "b" })).toMatchObject({ local: true, value: { body: "car" } });
    // The tab heard of it: it isn't listed as late.
    expect(replica.lateOutcomes).toEqual([]);
    await sync.stop();
  });
});

describe("writes that wait during a deploy", () => {
  const OLDER = "1.00000000000000cc";
  /** A write made offline; then the socket is back, to an object with this schema. */
  async function madeOffline(on, schema) {
    const back = f.drop();
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    expect(await on.write("cards.setBody", { id: "a", body: "offline" }, "w1")).toMatchObject({ local: true });
    f.board.schema = schema;
    return back;
  }

  it("don't go to an object the deploy hasn't reached, and go once it has", async () => {
    fakeClock();
    const on = await f.ready();
    const { schema } = f.board;
    (await madeOffline(on, OLDER))();
    await until(() => expect(on.status()?.phase).toBe("schema-mismatch"));
    expect(on.settled("w1")).toMatchObject({ outcome: "kept" });
    expect(f.muts()).toEqual([]);
    f.board.schema = schema;
    await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS);
    await until(() => expect(f.muts().map(({ id }) => id)).toEqual(["w1"]));
    await until(async () => expect(await body(on, "a")).toBe("offline"));
    expect((await on.inspect()).writes).toEqual([]);
  });

  it("don't go in the next visit either, and go in the one after the deploy", async () => {
    const { schema } = f.board;
    const back = await madeOffline(await f.ready(), OLDER);
    const visit = () => {
      f.hub.close();
      f.disk.files.release();
      f.restart();
      const on = f.tab();
      f.hold(on);
      on.open();
      return on;
    };
    back();
    const during = visit();
    await until(() => expect(during.status()?.phase).toBe("schema-mismatch"));
    expect(f.muts()).toEqual([]);
    f.board.schema = schema;
    const after = visit();
    await until(() => expect(f.muts().map(({ id }) => id)).toEqual(["w1"]));
    await until(async () => expect(await body(after, "a")).toBe("offline"));
  });
});
