import { describe, expect, it } from "vitest";
import { SNAPSHOT_PAGES } from "../../src/core/index.ts";
import { FAKE_COLUMNS } from "../support/transport/fake-object.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { PERSON, until } from "../support/transport/test-hub.mjs";

// The hub's side of protocol 2: an object that doesn't speak it yet, the
// object's life on writes, and snapshots in pages.

const f = hubFixture();
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const bodyOf = async (on, id) => (await on.query("cards.get", { id })).value?.body;

describe("an object that speaks protocol 1 alone", () => {
  it("is asked again in it, on the same socket, and keeps the replica current", async () => {
    f.board.speaks = 1;
    const on = await f.ready();
    // Asked for a snapshot's version and then from it: only the first was in the newer protocol.
    expect(f.syncs().map((sync) => sync.protocol)).toEqual([2, 1, 1]);
    const numbers = f.syncs().map((sync) => sync.n);
    expect(numbers).toEqual([numbers[0], numbers[0] + 1, numbers[0] + 2]);
    expect(f.board.sockets).toBe(1);
    f.board.commit({ upsert: [["a", PERSON, "NEW", 0]] });
    await f.current(on);
    expect(await bodyOf(on, "a")).toBe("NEW");
  });

  it("is asked in the newer one again on a new socket: it may have been deployed since", async () => {
    fakeClock();
    f.board.speaks = 1;
    const on = await f.ready();
    const before = f.syncs().length;
    f.board.speaks = 2;
    f.server.openSockets(f.board)[0].connection.close(1006, "deployed");
    await untilRetried(() => expect(f.syncs().length).toBeGreaterThan(before));
    await f.current(on);
    expect(f.syncs().slice(before).map((sync) => sync.protocol)).toEqual([2]);
  });

  it("isn't asked for ever when it speaks neither", async () => {
    fakeClock();
    f.board.speaks = 0;
    const on = f.tab();
    f.hold(on);
    on.open();
    await untilRetried(() => expect(f.syncs().length).toBeGreaterThan(3));
    // Each once a socket, and the next socket after a wait.
    expect(f.syncs().map((sync) => sync.protocol).slice(0, 4)).toEqual([2, 1, 2, 1]);
    expect(f.board.sockets).toBe(2);
    expect(on.status().phase).toBe("retrying");
  });
});

describe("the object's life", () => {
  it("goes with a write, also when its tab hands it to another hub, and one of another life is refused", async () => {
    f.board.life = "first";
    const on = await f.ready();
    f.board.holdMutations = true;
    const answer = await on.write("cards.setBody", { id: "a", body: "mine" }, "w1");
    expect(answer).toMatchObject({ local: true, life: "first" });
    await until(() => expect(f.muts()).toMatchObject([{ id: "w1", life: "first" }]));

    // The object starts over with the same rows; the next browser has the write from its tab alone.
    f.board.life = "second";
    f.board.held = [];
    f.board.holdMutations = false;
    f.hub.close();
    f.disk.files.release();
    f.disk.disk.clear();
    f.restart();
    const again = f.tab();
    f.hold(again);
    again.open();
    await f.current(again);
    again.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "mine" }, now: answer.now, life: answer.life } });
    await until(() => expect(again.settled("w1")).toMatchObject({ outcome: "refused", error: { code: "conflict" } }));
    expect(f.muts().at(-1)).toMatchObject({ id: "w1", life: "first" });
    expect([f.board.ran, await bodyOf(again, "a")]).toEqual([[], "house"]);
  });

  it("isn't said of a write made over rows that never heard it", async () => {
    const on = await f.ready();
    await on.write("cards.setBody", { id: "a", body: "mine" }, "w1");
    await until(() => expect(f.muts()).toHaveLength(1));
    expect(f.muts()[0]).not.toHaveProperty("life");
  });
});

describe("a catch-up over HTTP", () => {
  it("is numbered, as protocol 2 asks", async () => {
    await f.ready();
    f.hub.close();
    f.disk.files.release();
    const bodies = [];
    const fetch = async (input, init) => {
      if (String(input).endsWith("/catch-up")) bodies.push(JSON.parse(init.body));
      return f.server.fetch(input, init);
    };
    let openSockets = () => {};
    const gate = new Promise((resolve) => (openSockets = resolve));
    f.restart({ fetch, openSocket: async (...args) => (await gate, f.server.openSocket(...args)) });
    const on = f.tab();
    f.hold(on);
    on.open();
    await f.current(on);
    openSockets();
    await until(() => expect(f.syncs().length).toBeGreaterThan(2));
    expect(bodies).toMatchObject([{ t: "sync", protocol: 2, version: 1, n: expect.any(Number) }]);
    expect(f.syncs().at(-1).n).toBeGreaterThan(bodies[0].n);
  });
});

describe("a snapshot in pages", () => {
  const row = (id, body) => [id, PERSON, body, 0];
  const page = (...rows) => ({ t: "rows", table: "cards", columns: FAKE_COLUMNS, ids: rows.map(([id]) => id), rows });

  /** The next snapshot's answer, sent a piece at a time by the test. */
  function answered() {
    let controller;
    const body = new ReadableStream({ start: (given) => void (controller = given) });
    const encoder = new TextEncoder();
    let first = true;
    f.server.snapshotAnswers.push(new Response(body, { headers: { "content-type": "application/json" } }));
    return {
      text: (text) => controller.enqueue(encoder.encode(text)),
      line(value) {
        this.text(`${first ? "[" : ","}${JSON.stringify(value)}\n`);
        first = false;
      },
      start(version = f.board.version) {
        this.line({ t: "start", schema: f.board.label, version, life: "first" });
      },
      end(version = f.board.version) {
        this.line({ t: "end", version });
        this.text("]");
        controller.close();
      },
      close: () => controller.close(),
      fail: () => controller.error(new Error("connection lost")),
    };
  }
  async function opened() {
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(f.server.fetches).toBe(1));
    return on;
  }

  it("is asked for, and shown once the replica has caught up with its last page", async () => {
    const accepts = [];
    const { fetch } = f.server;
    f.server.fetch = (input, init) => {
      accepts.push(new Headers(init?.headers).get("accept"));
      return fetch(input, init);
    };
    const answer = answered();
    const on = await opened();
    expect(accepts).toEqual([`${SNAPSHOT_PAGES}, application/json`]);
    answer.start(1);
    answer.line(page(row("a", "house")));
    // Written between two pages: the last one's rows are newer than the first's.
    f.board.commit({ upsert: [row("a", "HOUSE"), row("b", "CAR")] });
    // A row in pieces, cut within a character.
    const [first, second] = [0, 1].map((at) => [...new TextEncoder().encode(`,${JSON.stringify(page(row("b", "CÆR")))}\n`)].filter((_, index) => index < 90 === (at === 0)));
    answer.text(new TextDecoder().decode(new Uint8Array(first)));
    await settled();
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    answer.text(new TextDecoder().decode(new Uint8Array(second)));
    const syncs = f.syncs().length;
    // The object is silent: the rows of two versions aren't shown.
    f.board.answerNextSync = { t: "checks" };
    answer.end();
    await until(() => expect(f.syncs().length).toBe(syncs + 1));
    expect(f.syncs().at(-1)).toMatchObject({ version: 1, life: "first" });
    expect(on.status().version).toBeNull();
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    f.board.life = "first";
    for (const connection of f.board.connections) f.board.receive(connection, f.syncs().at(-1));
    await f.current(on, 2);
    expect(await on.query("cards.mine")).toMatchObject({ value: [{ body: "HOUSE" }, { body: "CAR" }], version: 2 });
  });

  it.each(["close", "fail"])("starts again when it ends before its last page (%s)", async (how) => {
    fakeClock();
    const answer = answered();
    const on = await opened();
    answer.start();
    answer.line(page(row("a", "half")));
    answer.text('{"t":"rows","ta');
    answer[how]();
    await untilRetried(() => expect(f.board.snapshots).toBe(1));
    await f.current(on);
    expect(f.syncs().filter((sync) => sync.version === null)).toHaveLength(2);
    expect(await bodyOf(on, "a")).toBe("house");
  });

  it("leaves the replica as it was when nothing of it came", async () => {
    fakeClock();
    const on = await f.ready();
    f.board.role = "reader";
    f.board.schema = "2.00000000000000aa";
    f.server.snapshotAnswers.push(new Response("<html>", { status: 200 }));
    f.server.openSockets(f.board)[0].connection.send({ t: "snapshot", path: f.board.snapshotPath, schema: f.board.label, n: f.syncs().at(-1).n });
    await until(() => expect(on.status().phase === "stalled" || f.server.fetches === 2).toBe(true));
    expect((await on.inspect()).tables.cards).toBe(2);
    await untilRetried(() => f.current(on));
  });

  it.each([
    ["conflict", "current"],
    ["forbidden", "forbidden"],
  ])("ends when the object says it can't go on: %s", async (code, phase) => {
    fakeClock();
    const answer = answered();
    const on = await opened();
    answer.start();
    answer.line(page(row("a", "half")));
    answer.line({ t: "error", error: { code } });
    await untilRetried(() => expect(on.status().phase).toBe(phase));
    if (code === "conflict") expect(await bodyOf(on, "a")).toBe("house");
    else await until(() => expect(f.disk.disk.size).toBe(0));
  });
});
