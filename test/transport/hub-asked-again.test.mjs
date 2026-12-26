import { describe, expect, it, vi } from "vitest";
import { STEADY_SOCKET_MS } from "../../src/browser/object-link.ts";
import { CLOSE_TOKEN_EXPIRED, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { PERSON, until } from "../support/transport/test-hub.mjs";

// `sync` sent again on an open socket, with rows for the last one still on
// their way: sending it takes the replica back to its saved version, so they no
// longer fit it. And how often a socket that doesn't last is opened again.

const f = hubFixture();
const body = async (on, id) => (await on.query("cards.get", { id })).value?.body ?? null;
const bodies = async (on) => [await body(on, "a"), await body(on, "b")];
const realImmediate = setImmediate;
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

/**
 * Two tabs, the first holding the replica, which is a commit past what it was
 * built at. Then the first closes, a commit writes card a with no holder to
 * take it, and the second tab opens the replica while a `visible` list of that
 * commit and the next commit arrive. `before` runs with the first tab still
 * there; `change` alters the second's holder.
 */
async function handOver(before = () => undefined, change = () => undefined) {
  const first = f.tab();
  const second = f.tab();
  f.hold(first);
  first.open();
  second.open();
  await f.current(second);
  for (const text of ["car 1", "car 2"]) f.board.commit({ upsert: [["b", PERSON, text, 0]] });
  await f.current(second);
  before();
  f.disk.files.release();
  await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
  await until(() => expect(second.state()?.holder).toBe(false));
  f.board.commit({ upsert: [["a", PERSON, "NEW", 0]] });
  await settled();
  const holder = f.holder();
  change(holder);
  const open = holder.open.bind(holder);
  let taken;
  const opened = new Promise((resolve) => {
    taken = resolve;
  });
  holder.open = async (args) => {
    const answer = await open(args);
    // As the object sends it after a commit that a rule depends on: it moves the replica on to the commit's version, card a or not.
    f.board.sendVisible("card_tags");
    f.board.commit({ upsert: [["b", PERSON, "car 3", 0]] });
    await settled();
    taken();
    return answer;
  };
  f.hold(second, holder);
  await opened;
  return second;
}

describe("sync sent again on an open socket", () => {
  it("drops what was sent before it, and gets every row that changed", async () => {
    const on = await handOver();
    await f.current(on);
    await until(async () => expect(await bodies(on)).toEqual(["NEW", "car 3"]));
    expect(f.board.sockets).toBe(1);
    const numbers = f.syncs().map((message) => message.n);
    expect(numbers).toEqual([...numbers].sort((one, other) => one - other));
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("goes on a new socket when the object is of a build that doesn't number what it sends", async () => {
    f.board.numbersSyncs = false;
    fakeClock();
    const on = await handOver();
    await untilRetried(async () => expect(await bodies(on)).toEqual(["NEW", "car 3"]));
    await f.current(on);
    expect(f.board.sockets).toBe(2);
  });

  it("doesn't take an error for the end of what such an object sends", async () => {
    f.board.numbersSyncs = false;
    fakeClock();
    // The answer to a refused token, say: the socket stays synced.
    const refused = () => f.board.broadcast({ t: "error", error: { code: "unauthenticated" } });
    const on = await handOver(refused, () => {
      const receive = f.board.receive.bind(f.board);
      f.board.receive = (connection, message) => {
        if (message.t === "sync" && connection.synced !== null) {
          // Sent as the `sync` was on its way.
          f.board.receive = receive;
          f.board.sendVisible("card_tags");
          f.board.commit({ upsert: [["b", PERSON, "car 4", 0]] });
        }
        receive(connection, message);
      };
    });
    await untilRetried(async () => expect((await bodies(on))[0]).toBe("NEW"));
    await f.current(on);
  });

  it("is tried again when the replica fails as it asks", async () => {
    fakeClock();
    let failures = 1;
    const on = await handOver(undefined, (holder) => {
      const ask = holder.syncMessage.bind(holder);
      holder.syncMessage = (args) => {
        if (failures-- > 0) throw new Error("disk I/O error");
        return ask(args);
      };
    });
    await untilRetried(async () => expect(await bodies(on)).toEqual(["NEW", "car 3"]));
    await f.current(on);
    expect(f.board.sockets).toBe(1);
  });

  it("doesn't apply what follows a message the replica failed at", async () => {
    const holder = f.holder();
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const drain = holder.drain.bind(holder);
    let failures = 1;
    holder.drain = async (args) => {
      if (failures-- <= 0) return drain(args);
      // The next ones come while it fails: the list moves the replica past the lost delta, and the delta after it fits.
      f.board.sendVisible("card_tags");
      f.board.commit({ upsert: [["b", PERSON, "car 3", 0]] });
      await settled();
      throw new Error("disk I/O error");
    };
    f.board.commit({ upsert: [["a", PERSON, "NEW", 0]] });
    await until(async () => expect(await bodies(on)).toEqual(["NEW", "car 3"]), 3_000);
    await f.current(on);
  });

  it("stays on its socket after a snapshot, which ends what such an object sends", async () => {
    f.board.numbersSyncs = false;
    await f.ready();
    expect(f.syncs()).toHaveLength(2);
    expect(f.board.sockets).toBe(1);
  });

  it("still tells the tabs what a dropped delta's commit wrote", async () => {
    const on = await f.ready();
    const heard = on.changes().length;
    // For an earlier `sync` than the last: its rows come with the next catch-up, its notice doesn't.
    f.board.broadcast({ t: "delta", from: 1, to: 1, tables: [], applied: [], changed: ["elsewhere"], n: 1 });
    await until(() => expect(on.changes().slice(heard)).toEqual([{ t: "changed", object: "board/home", tables: [], version: null, notice: ["elsewhere"] }]));
    expect(on.status()).toEqual({ phase: "current", version: 1 });
  });
});

describe("an object that lists a row and refuses to send it", () => {
  it("is asked ever more rarely, and as soon as ever once it had been whole for a while", async () => {
    fakeClock();
    const on = await f.ready();
    const receive = f.board.receive.bind(f.board);
    f.board.receive = (connection, message) => {
      if (message.t === "sync" && f.board.refuses) {
        f.board.received.push({ person: connection.person, message });
        connection.synced = f.board.version;
        connection.send({ t: "delta", from: message.version, to: f.board.version, tables: [], applied: [], n: message.n });
        return connection.send({ t: "visible", version: f.board.version, table: "cards", rows: [["a", 1], ["long", f.board.version]], n: message.n });
      }
      if (message.t === "rows" && f.board.refuses) return connection.send({ t: "error", error: { code: "bad_message" } });
      return receive(connection, message);
    };
    const pass = async (ms) => {
      for (let passed = 0; passed < ms; passed += 100) {
        await vi.advanceTimersByTimeAsync(100);
        for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => realImmediate(resolve));
      }
    };
    const syncs = () => f.board.received.filter(({ message }) => message.t === "sync").length;
    const drop = () => f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    f.board.refuses = true;
    let before = syncs();
    drop();
    await pass(60_000);
    expect(syncs() - before).toBeGreaterThan(3);
    expect(syncs() - before).toBeLessThan(10);
    f.board.refuses = false;
    await pass(40_000);
    expect(on.status().phase).toBe("current");
    // It was whole for long enough: the next trouble is met without the wait the last one had grown to.
    before = syncs();
    f.server.openSockets(f.board)[0].connection.send({ t: "error", error: { code: "internal" } });
    await pass(1_000);
    expect(syncs() - before).toBe(1);
  });
});

describe("a socket that opens and closes at once", () => {
  /** Closes every socket as it opens, for a minute; returns how many opened. */
  async function closing(code) {
    fakeClock();
    await f.ready();
    const connect = f.board.connect.bind(f.board);
    f.board.connect = (connection) => {
      connect(connection);
      setTimeout(() => connection.close(code, "no"), 1);
    };
    const before = f.board.sockets;
    f.server.openSockets(f.board)[0].connection.close(code, "no");
    for (let passed = 0; passed < 60_000; passed += 100) {
      await vi.advanceTimersByTimeAsync(100);
      // The tab's answer to a token request comes over a real message port.
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => realImmediate(resolve));
    }
    return f.board.sockets - before;
  }

  it("is opened again ever more rarely", async () => {
    expect(await closing(1011)).toBeLessThan(10);
  });

  it("is so too when it closes for an expired token however fresh the token", async () => {
    expect(await closing(CLOSE_TOKEN_EXPIRED)).toBeLessThan(12);
  });

  it("starts over after one that lasted", async () => {
    fakeClock();
    const on = await f.ready();
    for (let drop = 0; drop < 4; drop++) {
      await vi.advanceTimersByTimeAsync(STEADY_SOCKET_MS + 100);
      f.server.openSockets(f.board)[0].connection.close(1006, "gone");
      await until(() => expect(on.status()?.phase).toBe("retrying"));
      const at = Date.now();
      await untilRetried(() => expect(f.server.openSockets(f.board)).toHaveLength(1));
      expect(Date.now() - at).toBeLessThan(1_500);
      await f.current(on);
    }
  });
});

describe("a write waiting while the replica is busy and its socket closes", () => {
  it("goes out once on the next socket", async () => {
    const holder = f.holder();
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    fakeClock();
    const back = f.drop();
    f.board.holdMutations = true;
    expect(await on.write("cards.setBody", { id: "a", body: "once" }, "w1")).toMatchObject({ local: true });
    const ask = holder.syncMessage.bind(holder);
    let go;
    const freed = new Promise((resolve) => (go = resolve));
    let asked = 0;
    holder.syncMessage = async (args) => {
      if (asked++ === 0) await freed;
      return ask(args);
    };
    back();
    await untilRetried(() => expect(asked).toBe(1));
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await untilRetried(() => expect(f.board.sockets).toBe(3));
    go();
    await until(() => expect(asked).toBe(2));
    await until(() => expect(f.muts()).not.toEqual([]));
    await settled();
    expect(f.muts().map(({ id }) => id)).toEqual(["w1"]);
    f.board.release();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" }));
  });
});
