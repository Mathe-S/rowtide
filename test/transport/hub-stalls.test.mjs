import { afterEach, describe, expect, it, vi } from "vitest";
import { IDLE_CLOSE_MS } from "../../src/browser/index.ts";
import { OTHER_SCHEMA } from "../support/replicas.mjs";
import { KEEPALIVE_MS, PROBE_MS } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { boardSpec, HOUR, PERSON, tabSync, until } from "../support/transport/test-hub.mjs";
import { nextSpec } from "../support/transport/two-schemas.mjs";

// A replica that may be behind without knowing it: a frozen holder, a replica
// that can't apply what arrives, a socket that can't reconnect or died
// without closing, and a tab that doesn't answer.

const f = hubFixture();
const currentRetried = (on, version = f.board.version) => untilRetried(() => expect(on.status()).toEqual({ phase: "current", version }));

describe("a holder that stops answering", () => {
  /** A holder whose drains, queries and writes wait while `freeze()` holds, as in a tab the browser froze in the background. */
  function freezable() {
    const given = f.holder();
    const handlers = given.handlers.bind(given);
    let gate = null;
    let thaw = () => {};
    given.handlers = () => {
      const all = handlers();
      const waiting = (op) => async (args, event) => {
        if (gate) await gate;
        return all[op](args, event);
      };
      return { ...all, drain: waiting("drain"), query: waiting("query"), write: waiting("write") };
    };
    return {
      given,
      freeze: () => {
        gate = new Promise((resolve) => {
          thaw = () => {
            gate = null;
            resolve();
          };
        });
      },
      thaw: () => thaw(),
    };
  }

  it("reads as stalled, sends reads to the object and passes commits on, then catches up when it answers", async () => {
    f.restart({ stallMs: 50 });
    const frozen = freezable();
    const on = f.tab();
    f.hold(on, frozen.given);
    on.open();
    await f.current(on);

    frozen.freeze();
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(on.status()).toEqual({ phase: "stalled", version: 1 }));
    // Reads that went to the object ask again: for anything that waits for the holder, then for each commit as it comes.
    expect(on.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: [], version: null });
    f.board.commit({ upsert: [["d", PERSON, "cow", 0]] });
    await until(() => expect(on.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: [], version: null, notice: ["cards"] }));
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "unavailable" });

    frozen.thaw();
    await f.current(on, f.board.version);
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: f.board.version });
  });

  it("leaves a write an idle frozen holder doesn't answer to the object, and undoes it if it runs after all", async () => {
    f.restart({ stallMs: 50 });
    const frozen = freezable();
    const on = f.tab();
    f.hold(on, frozen.given);
    on.open();
    await f.current(on);

    // Nothing from the object waits for the holder, so only the write itself can tell that it froze.
    frozen.freeze();
    expect(await on.write("cards.setBody", { id: "a", body: "house!" })).toEqual({ local: false, reason: "unavailable" });
    expect(on.status()?.phase).toBe("stalled");
    frozen.thaw();
    await f.current(on);
    await until(async () => expect(await on.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house" } }));
    expect((await on.inspect()).writes).toEqual([]);
    expect(f.muts()).toEqual([]);
  });

  /** Holds after some steps of the clock, a minute at most, however slowly the ports answer meanwhile. */
  const within = (ms, holds) =>
    until(async () => {
      await vi.advanceTimersByTimeAsync(ms);
      await holds();
    }, 60_000);
  for (const newer of [false, true])
    it(`undoes it too when no tab has the object open any more${newer ? ", and leaves the object to a waiting tab of the next build then" : ""}`, async () => {
      fakeClock();
      f.restart({ stallMs: 50 });
      const frozen = freezable();
      const holding = f.tab();
      f.hold(holding, frozen.given);
      const on = f.tab();
      on.open();
      await f.current(on);
      const next = f.tab();
      if (newer) next.open(nextSpec);
      frozen.freeze();
      const answer = on.write("cards.setBody", { id: "a", body: "house!" }, "w1");
      await vi.advanceTimersByTimeAsync(100);
      // Its tab sends it another way now, under another ID.
      expect(await answer).toEqual({ local: false, reason: "unavailable" });
      on.close();
      await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
      // The link is still there to undo it, and closes after.
      expect(f.server.openSockets(f.board)).toHaveLength(1);
      if (newer) f.board.schema = OTHER_SCHEMA;
      frozen.thaw();
      if (newer) await within(1_000, () => expect(f.syncs().at(-1).schema).toBe(OTHER_SCHEMA));
      else {
        await within(1_000, () => expect(f.server.openSockets(f.board)).toEqual([]));
        on.open();
        await within(10, async () => expect(await on.query("cards.get", { id: "a" })).toMatchObject({ value: { body: "house" } }));
      }
      expect(f.muts()).toEqual([]);
    });

  it("sends a write itself when its tab closed on a frozen holder, and doesn't undo it when it runs after all", async () => {
    f.restart({ stallMs: 50 });
    const frozen = freezable();
    const on = f.tab();
    f.hold(on, frozen.given);
    on.open();
    await f.current(on);
    const closing = f.tab();
    closing.open();
    await f.current(closing);

    frozen.freeze();
    closing.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" } } });
    closing.send({ t: "bye" });
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    frozen.thaw();
    await f.current(on);
    expect(await on.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house!" } });
    await until(async () => expect(await on.inspect()).toMatchObject({ writes: [], link: { pending: [] } }));
    expect(f.board.ran).toEqual(["w1"]);
  });

  it("tells the other tabs of a closed tab's write when it runs after all", async () => {
    f.restart({ stallMs: 50 });
    const frozen = freezable();
    const on = f.tab();
    f.hold(on, frozen.given);
    on.open();
    await f.current(on);
    const closing = f.tab();
    closing.open();
    await f.current(closing);
    // The object doesn't answer it: nothing else tells of its rows.
    f.board.holdMutations = true;
    frozen.freeze();
    closing.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "house!" } } });
    closing.send({ t: "bye" });
    await until(() => expect(f.board.held).toHaveLength(1));
    const before = on.changes().length;
    frozen.thaw();
    await until(() => expect(on.changes().slice(before)).toContainEqual(expect.objectContaining({ tables: ["cards"], changedRows: expect.anything() })));
  });

  it("ends a tab's query the holder isn't answering, and its watch runs again", async () => {
    f.restart({ stallMs: 50 });
    const frozen = freezable();
    f.hold(f.tab(), frozen.given);
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    const answers = [];
    const stop = replica.watch("cards.mine", {}, (answer) => answers.push(answer));
    await until(() => expect(answers).toHaveLength(1));

    frozen.freeze();
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    // The rerun the commit asks for waits on the frozen holder until the replica reads as stalled.
    const asked = replica.query("cards.mine", {});
    await until(() => expect(replica.status.phase).toBe("stalled"));
    expect(await asked).toEqual({ local: false, reason: "unavailable" });
    await until(() => expect(answers.at(-1)).toEqual({ local: false, reason: "unavailable" }));

    frozen.thaw();
    await until(() => expect(answers.at(-1)).toMatchObject({ local: true, version: f.board.version }));
    stop();
    await sync.stop();
  });
});

describe("a replica that can't apply what the object sends", () => {
  it("sends reads to the object until a message applies again", async () => {
    fakeClock();
    const given = f.holder();
    const handlers = given.handlers.bind(given);
    let full = false;
    given.handlers = () => {
      const all = handlers();
      return {
        ...all,
        drain: async (args, event) => {
          if (full) throw new Error("database or disk is full");
          return all.drain(args, event);
        },
      };
    };
    const on = f.tab();
    f.hold(on, given);
    on.open();
    await f.current(on);

    full = true;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(on.status()).toEqual({ phase: "stalled", version: 1 }));
    expect(on.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: [], version: null });
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "unavailable" });

    full = false;
    await currentRetried(on, f.board.version);
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: f.board.version });
  });
});

describe("a replica that can't reach its object", () => {
  /** A hub whose sockets fail to open while `refusing` (a refused upgrade, a token the object won't take). */
  function refusingHub(online = () => true, reachable) {
    const state = { refusing: false, count: 0 };
    f.restart({
      ...(reachable ? { app: { reachable } } : {}),
      openSocket: async (url, protocols, handlers) => {
        state.count++;
        if (state.refusing) throw new Error("refused");
        return f.server.openSocket(url, protocols, handlers);
      },
      behindMs: 50,
      online,
    });
    return state;
  }

  it("sends reads to the object while it can't reconnect, and takes them back once current", async () => {
    // A commit another person made reached the object, never this browser: its replica kept answering.
    fakeClock();
    const state = refusingHub();
    const on = await f.ready();

    state.refusing = true;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(on.status()).toEqual({ phase: "stalled", version: 1 }));
    // Reads that stayed on the replica ask the object: anything may have changed.
    expect(on.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: [], version: null });
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "unavailable" });

    state.refusing = false;
    await currentRetried(on, f.board.version);
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: f.board.version });
  });

  it("keeps answering from the replica offline", async () => {
    fakeClock();
    let online = true;
    const state = refusingHub(() => online);
    const on = await f.ready();

    online = false;
    state.refusing = true;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    await vi.advanceTimersByTimeAsync(200);
    expect(on.status()?.phase).not.toBe("stalled");
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: 1 });

    // Back online with the socket still refused: the object answers.
    online = true;
    await untilRetried(() => expect(on.status()?.phase).toBe("stalled"));
  });

  it("keeps answering while the server is down, though the device says it is online", async () => {
    fakeClock();
    let up = false;
    const reachable = vi.fn(async () => up);
    const opened = refusingHub(() => true, reachable);
    const on = await f.ready();

    opened.refusing = true;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await vi.advanceTimersByTimeAsync(300);
    expect(reachable).toHaveBeenCalledWith({ kind: "board", name: "home" }, expect.any(String), undefined);
    expect(on.status()?.phase).not.toBe("stalled");
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: 1 });

    // Back: the replica stays until a socket had its chance, since the object lacks what waits here.
    const tried = opened.count;
    up = true;
    await vi.advanceTimersByTimeAsync(60);
    expect(opened.count).toBeGreaterThan(tried);
    expect(on.status()?.phase).not.toBe("stalled");
    // It answers, but takes no socket: reads go there.
    await untilRetried(() => expect(on.status()?.phase).toBe("stalled"));
    // It went again: the replica is all there is.
    up = false;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(on.status()?.phase).not.toBe("stalled");
    expect(on.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: [], version: null });
    expect(await on.query("cards.mine")).toMatchObject({ local: true, version: 1 });
  });
});

describe("keepalives", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a socket whose pings are answered, and replaces one that stopped answering", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const on = await f.ready();
    const tick = async () => {
      vi.advanceTimersByTime(KEEPALIVE_MS);
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await tick();
    await tick();
    expect(f.board.sockets).toBe(1);

    // The connection dies without closing: nothing goes either way, and a commit is missed.
    f.server.openSockets(f.board)[0].silent = true;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await tick();
    expect(on.status()?.version).toBe(1);
    await tick();
    await until(() => expect(f.board.sockets).toBe(2), 5_000);
    await f.current(on, f.board.version);
  });

  it("finds a socket that died in a sleep as a tab is looked at again, not at the next keepalive", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: true, advanceTimeDelta: 1 });
    const on = await f.ready();
    f.server.openSockets(f.board)[0].silent = true;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    // The clock moved on while no timer ran.
    vi.setSystemTime(Date.now() + 8 * HOUR);
    on.send({ t: "wake" });
    await vi.advanceTimersByTimeAsync(PROBE_MS + 100);
    await currentRetried(on, f.board.version);
    expect(f.board.sockets).toBe(2);
  });

  it("reconnects at once on a wake instead of waiting out its backoff", async () => {
    fakeClock();
    const on = await f.ready();
    f.server.objects.delete(f.board.path);
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    // Long enough for the retries to be many seconds apart.
    await vi.advanceTimersByTimeAsync(60_000);
    f.server.add(f.board);
    on.send({ t: "wake" });
    const before = Date.now();
    await f.current(on);
    expect(Date.now() - before).toBeLessThan(2_000);
  });
});

describe("frozen tabs", () => {
  it("asks the next tab for a token while the newest doesn't answer", async () => {
    const older = f.tab();
    const frozen = f.tab();
    frozen.port.onmessage = () => undefined;
    f.hold(older);
    older.open();
    await f.current(older);
    expect(older.tokenAsks).toBeGreaterThan(0);
  });
});
