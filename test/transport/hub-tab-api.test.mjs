import { describe, expect, it, vi } from "vitest";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, PERSON, QueuedLocks, tabSync, testHub, until } from "../support/transport/test-hub.mjs";
import { uncaughtIn } from "../support/uncaught.mjs";

// `startDeviceSync` in a tab, against a hub in the same thread standing in
// for its shared worker; another test tab holds the copies.

const f = hubFixture();

describe("the tab API", () => {
  it("queries the copy, and a watch runs again after each change to a table it read until it stops", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    expect(sync.state.status).toBe("ready");
    expect(await copy.query("cards.mine", {})).toEqual({
      local: true,
      value: [
        { id: "a", body: "house" },
        { id: "b", body: "car" },
      ],
      tables: ["cards"],
      version: 1,
    });
    expect(await copy.query("cards.withNotes", {})).toEqual({ local: false, reason: "unruled" });

    const answers = [];
    const stop = copy.watch("cards.mine", {}, (answer) => answers.push(answer));
    await until(() => expect(answers).toHaveLength(1));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() =>
      expect(answers.at(-1)).toEqual({
        local: true,
        value: [
          { id: "a", body: "house" },
          { id: "b", body: "car" },
          { id: "c", body: "cat" },
        ],
        tables: ["cards"],
        version: 2,
      }),
    );
    stop();
    f.board.commit({ remove: ["a"] });
    await until(() => expect(copy.status.version).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answers).toHaveLength(2);
    await sync.stop();
  });

  it("hands change listeners what the object's commits wrote, anything after a snapshot or from an older object", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    const notices = [];
    copy.onChange((change) => notices.push(change.notice));
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    // The first snapshot: anything may have changed. The catch-up after it, at the same version, wrote nothing on the object.
    expect(notices[0]).toBeUndefined();
    expect(notices.slice(1).every((notice) => notice?.length === 0)).toBe(true);
    const before = notices.length;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(notices.slice(before)).toEqual([["cards"]]));
    f.board.namesChanges = false;
    f.board.commit({ remove: ["a"] });
    await until(() => expect(notices.slice(before)).toEqual([["cards"], undefined]));
    await sync.stop();
  });

  it("gives a notice no version when its commit didn't move the object's version", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    const changes = [];
    copy.onChange((change) => changes.push({ notice: change.notice, version: change.version }));
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    const before = changes.length;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(changes.slice(before)).toEqual([{ notice: ["cards"], version: 2 }]));
    // A background job's progress: an answer read before it carries version 2 too, so the notice can't say it is held.
    f.board.commitUnruled(["jobs"]);
    await until(() =>
      expect(changes.slice(before)).toEqual([
        { notice: ["cards"], version: 2 },
        { notice: ["jobs"], version: null },
      ]),
    );
    await sync.stop();
  });

  it("tells every listener, also when one before it throws", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    const heard = new Set();
    const threw = await uncaughtIn(async () => {
      for (const [listen, name] of [
        [(listener) => sync.subscribe(listener), "state"],
        [(listener) => copy.subscribe(listener), "status"],
        [(listener) => copy.onChange(listener), "change"],
      ]) {
        listen(() => {
          throw new Error(name);
        });
        listen(() => heard.add(name));
      }
      await until(() => expect(copy.status.phase).toBe("current"));
      f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
      await until(() => expect([...heard].sort()).toEqual(["change", "state", "status"]));
      await sync.stop();
    });
    expect([...new Set(threw)].sort()).toEqual(["change", "state", "status"]);
  });

  it("asks a watched query again by itself after the disk failed a read", async () => {
    const holder = f.holder();
    f.hold(f.tab(), holder);
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    await until(() => expect(copy.status.phase).toBe("current"));
    vi.spyOn(holder, "query").mockRejectedValueOnce(new Error("disk I/O error"));
    const answers = [];
    copy.watch("cards.mine", {}, (answer) => answers.push(answer));
    await until(() => expect(answers).toEqual([{ local: false, reason: "unavailable" }]));
    // Nobody writes, and no status changes.
    await until(() => expect(answers.at(-1).local).toBe(true));
    await sync.stop();
  });

  it("answers not ready before the copy has a snapshot, then the watch moves to the copy", async () => {
    const sync = tabSync(f.hub, f.ports);
    const copy = sync.open(boardSpec());
    const answers = [];
    copy.watch("cards.count", {}, (answer) => answers.push(answer));
    await until(() => expect(answers[0]).toEqual({ local: false, reason: "not-ready" }));
    f.hold(f.tab());
    await until(() => expect(answers.at(-1)).toEqual({ local: true, value: 2, tables: ["cards"], version: 1 }));
    await sync.stop();
  });

  it("carries the page's own channel on the copy's socket: its calls and answers, and no socket of its own", async () => {
    fakeClock();
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    sync.open(boardSpec());
    const heard = [];
    const closes = [];
    const socket = await sync.liveSocket(BOARD, { message: (data) => heard.push(JSON.parse(data)), close: (code) => closes.push(code) });
    socket.send(JSON.stringify({ t: "sub", id: "s1", method: "cards.count", args: {} }));
    await until(() => expect(heard).toEqual([{ t: "result", id: "s1", value: 2, version: 1 }]));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(heard.at(-1)).toMatchObject({ id: "s1", value: 3 }));
    expect(f.board.sockets).toBe(1);
    // The channel's ID went out with the channel's in front of it.
    const sub = f.board.received.find(({ message }) => message.t === "sub").message;
    expect(sub.id).toMatch(/^c\d+-s1$/);

    // The socket drops: the channel closes with it, and the page asks again once the link's next socket is open.
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(closes).toEqual([1006]));
    const next = sync.liveSocket(BOARD, { message: (data) => heard.push(JSON.parse(data)), close: () => undefined });
    await untilRetried(() => expect(f.board.sockets).toBe(2), 5_000);
    (await next).send(JSON.stringify({ t: "once", id: "q1", method: "cards.count", args: {} }));
    await until(() => expect(heard.at(-1)).toMatchObject({ id: "q1", value: 3 }));
    expect(f.board.sockets).toBe(2);
    await sync.stop();
  });

  it("carries no object the tab hasn't open: the page opens its own socket", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    sync.open(boardSpec());
    expect(await sync.liveSocket({ kind: "board", name: "elsewhere" }, { message: () => undefined, close: () => undefined })).toBeNull();
    await sync.stop();
  });
});

describe("a shared worker that crashes", () => {
  it("is started again by its tabs, whose calls end, whose copies come back and whose waiting writes go out once", async () => {
    const real = new QueuedLocks();
    const start = () => testHub(f.server, { locks: real });
    /** A tab whose own lock is held, as a live one's is. */
    const living = () => {
      const id = crypto.randomUUID();
      void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
      return f.tab(PERSON, { id });
    };
    f.hub.close();
    f.hub = start();
    f.hold(living());
    const sync = tabSync(() => f.hub, f.ports, { locks: real });
    const copy = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    f.board.holdMutations = true;
    const written = await copy.write("cards.setBody", { id: "a", body: "house!" });
    if (!written.local || !("value" in written)) throw new Error("Not written");

    // The worker dies: its locks go, and its ports say nothing. The next one the browser starts is another hub.
    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    f.disk.files.release();
    const asked = copy.query("cards.mine", {});
    f.hub = start();
    expect(await asked).toEqual({ local: false, reason: "unavailable" });
    f.hold(living());
    f.board.holdMutations = false;
    f.board.release();
    expect(await written.settled).toEqual({ ok: true });
    expect(f.board.ran).toHaveLength(1);
    await until(() => expect(copy.status).toEqual({ phase: "current", version: f.board.version }));
    expect(await copy.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house!" } });
    await sync.stop();
  });
});
