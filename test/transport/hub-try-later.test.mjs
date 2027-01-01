import { describe, expect, it } from "vitest";
import { CLOSE_TRY_LATER } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { until } from "../support/transport/test-hub.mjs";

// An object that can't do anything for a while, as past the account's
// spending limit: it closes the socket with a code that says so
// (`LinkWire.close.tryLater`), and answers nothing that would end a write.

const f = hubFixture();
const body = async (on, id) => (await on.query("cards.get", { id })).value?.body;
const setBody = (on, id, text, write) => on.write("cards.setBody", { id, body: text }, write);
const phases = (on, from = 0) => on.messages.slice(from).filter(({ t }) => t === "status").map(({ status }) => status.phase);
/** The reconnects are half a minute apart after some tries. */
const LONG = 90_000;
/** The device tries this many times more: seconds apart after the first. */
const tries = (more, from = f.board.sockets) => untilRetried(() => expect(f.board.sockets).toBeGreaterThanOrEqual(from + more), LONG);
const closeNow = () => f.server.openSockets(f.board)[0].connection.close(CLOSE_TRY_LATER, "try again later");

/** A later page, with the files of the one before. */
async function visit(restart = f.restart) {
  f.hub.close();
  f.disk.files.release();
  restart();
  const on = f.tab();
  f.hold(on);
  on.open();
  await until(() => expect(on.status()?.version).toBe(1));
  return on;
}

describe("a write that the object couldn't run", () => {
  it("waits, and goes again in its place once the object can", async () => {
    fakeClock();
    const on = await f.ready();
    f.board.storageRefuses = true;
    for (const [id, text] of [["w1", "one"], ["w2", "two"], ["w3", "three"]]) expect(await setBody(on, "a", text, id)).toMatchObject({ local: true });
    await tries(3);
    expect([f.board.ran, on.settled("w1"), on.writes()]).toEqual([[], undefined, expect.objectContaining({ pending: 3, lost: false })]);
    expect(await body(on, "a")).toBe("three");

    f.board.storageRefuses = false;
    await untilRetried(() => expect(f.board.ran).toEqual(["w1", "w2", "w3"]), LONG);
    await until(() => expect(["w1", "w2", "w3"].map((id) => on.settled(id)?.outcome)).toEqual(["confirmed", "confirmed", "confirmed"]));
    expect(f.board.cards.get("a")[2]).toBe("three");
  });

  it("waits over a visit too", async () => {
    fakeClock();
    const on = await f.ready();
    f.board.storageRefuses = true;
    await setBody(on, "a", "kept", "w1");
    await tries(1);
    const later = await visit();
    expect(await body(later, "a")).toBe("kept");
    await tries(2);
    f.board.storageRefuses = false;
    await untilRetried(() => expect(f.board.ran).toEqual(["w1"]), LONG);
    expect(later.late() ?? []).toEqual([]);
  });
});

describe("the replica meanwhile", () => {
  /** A hub whose server always answers, for an object that may not. While `opens` is false, no socket opens. */
  function hub() {
    const state = { opens: true };
    f.restart({
      app: { reachable: async () => true },
      openSocket: async (...args) => {
        if (!state.opens) throw new Error("refused");
        return f.server.openSocket(...args);
      },
      behindMs: 50,
    });
    return state;
  }

  it("stands in for the object, for reads and for new writes", async () => {
    fakeClock();
    hub();
    const on = await f.ready();
    const from = on.messages.length;
    f.board.storageRefuses = true;
    await setBody(on, "a", "one", "w1");
    // Far longer apart than a replica without its object waits before it reads as stalled.
    await tries(3);
    expect(phases(on, from)).toContain("retrying");
    expect(phases(on, from)).not.toContain("stalled");
    expect(await body(on, "a")).toBe("one");
    expect(await setBody(on, "b", "two", "w2")).toMatchObject({ local: true });
    f.board.storageRefuses = false;
    await untilRetried(() => expect(f.board.ran).toEqual(["w1", "w2"]), LONG);
    await f.current(on);
  });

  it("does so while the next socket is open, and the tab that holds it is too busy to ask", async () => {
    fakeClock();
    hub();
    const holder = f.holder();
    const handlers = holder.handlers.bind(holder);
    let busy = 0;
    holder.handlers = () => {
      const { syncMessage, ...others } = handlers();
      return { ...others, syncMessage: async (args) => (await new Promise((resolve) => setTimeout(resolve, busy)), syncMessage(args)) };
    };
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const from = on.messages.length;
    busy = 2_000;
    f.board.storageRefuses = true;
    closeNow();
    await tries(3);
    expect(phases(on, from)).not.toContain("stalled");
    expect(await body(on, "a")).toBe("house");
  });

  it("does so for a page opened while it lasts", async () => {
    fakeClock();
    await f.ready();
    f.board.storageRefuses = true;
    const on = await visit(hub);
    await tries(3);
    expect(phases(on)).not.toContain("stalled");
    expect(await body(on, "a")).toBe("house");
  });

  it("no longer does once sockets fail for another reason", async () => {
    fakeClock();
    const state = hub();
    const on = await f.ready();
    state.opens = false;
    closeNow();
    await untilRetried(() => expect(on.status()?.phase).toBe("stalled"), LONG);
    state.opens = true;
    await untilRetried(() => expect(on.status()).toEqual({ phase: "current", version: f.board.version }), LONG);
  });

  it("no longer does once the object has answered", async () => {
    fakeClock();
    hub();
    const on = await f.ready();
    closeNow();
    await tries(1);
    await f.current(on);
    // It is there from now on, and has trouble with this replica alone.
    const receive = f.board.receive.bind(f.board);
    const trouble = (connection) => connection.send({ t: "error", error: { code: "internal" } });
    f.board.receive = (connection, message) => (message.t === "sync" ? trouble(connection) : receive(connection, message));
    trouble(f.server.openSockets(f.board)[0].connection);
    await untilRetried(() => expect(on.status()?.phase).toBe("stalled"), LONG);
    expect(f.server.openSockets(f.board)).toHaveLength(1);
  });
});
