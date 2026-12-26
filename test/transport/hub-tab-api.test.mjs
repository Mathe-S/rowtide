import { describe, expect, it } from "vitest";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, PERSON, QueuedLocks, tabSync, testHub, until } from "../support/transport/test-hub.mjs";

// `startDeviceSync` in a tab, against a hub in the same thread standing in
// for its shared worker; another test tab holds the replicas.

const f = hubFixture();

describe("the tab API", () => {
  it("queries the replica, and a watch runs again after each change to a table it read until it stops", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    expect(sync.state.status).toBe("ready");
    expect(await replica.query("cards.mine", {})).toEqual({
      local: true,
      value: [
        { id: "a", body: "house" },
        { id: "b", body: "car" },
      ],
      tables: ["cards"],
      version: 1,
      point: expect.any(Object),
    });
    expect(await replica.query("cards.withNotes", {})).toEqual({ local: false, reason: "unruled" });

    const answers = [];
    const stop = replica.watch("cards.mine", {}, (answer) => answers.push(answer));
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
        point: expect.any(Object),
      }),
    );
    stop();
    f.board.commit({ remove: ["a"] });
    await until(() => expect(replica.status.version).toBe(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answers).toHaveLength(2);
    await sync.stop();
  });

  it("runs a watched query again only for a change to a row it looked for", async () => {
    const holder = f.holder();
    const ran = [];
    const query = holder.query.bind(holder);
    holder.query = (args) => (ran.push(args.method), query(args));
    f.hold(f.tab(), holder);
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    const [one, all] = [[], []];
    replica.watch("cards.get", { id: "a" }, (answer) => one.push(answer.value?.body));
    replica.watch("cards.count", {}, (answer) => all.push(answer.value));
    await until(() => expect([one, all]).toEqual([["house"], [2]]));
    ran.length = 0;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(all).toEqual([2, 3]));
    expect(ran).toEqual(["cards.count"]);
    f.board.commit({ upsert: [["a", PERSON, "home", 0]] });
    await until(() => expect(one).toEqual(["house", "home"]));
    // It ran for that one, and says what it said.
    await until(() => expect(ran.toSorted()).toEqual(["cards.count", "cards.count", "cards.get"]));
    expect(all).toEqual([2, 3]);
    await sync.stop();
  });

  it("hands change listeners what the object's commits wrote, anything after a snapshot or from an older object", async () => {
    f.hold(f.tab());
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    const notices = [];
    replica.onChange((change) => notices.push(change.notice));
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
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
    const replica = sync.open(boardSpec());
    const changes = [];
    replica.onChange((change) => changes.push({ notice: change.notice, version: change.version }));
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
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

  it("answers not ready before the replica has a snapshot, then the watch moves to the replica", async () => {
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    const answers = [];
    replica.watch("cards.count", {}, (answer) => answers.push(answer));
    await until(() => expect(answers[0]).toEqual({ local: false, reason: "not-ready" }));
    f.hold(f.tab());
    await until(() => expect(answers.at(-1)).toEqual({ local: true, value: 2, tables: ["cards"], version: 1, point: expect.any(Object) }));
    await sync.stop();
  });

  it("carries the page's own channel on the replica's socket: its calls and answers, and no socket of its own", async () => {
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
  it("is started again by its tabs, whose calls end, whose replicas come back and whose waiting writes go out once", async () => {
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
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    f.board.holdMutations = true;
    const written = await replica.write("cards.setBody", { id: "a", body: "house!" });
    if (!written.local || !("value" in written)) throw new Error("Not written");

    // The worker dies: its locks go, and its ports say nothing. The next one the browser starts is another hub.
    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    f.disk.files.release();
    const asked = replica.query("cards.mine", {});
    f.hub = start();
    expect(await asked).toEqual({ local: false, reason: "unavailable" });
    f.hold(living());
    f.board.holdMutations = false;
    f.board.release();
    expect(await written.settled).toEqual({ outcome: "confirmed" });
    expect(f.board.ran).toHaveLength(1);
    await until(() => expect(replica.status).toEqual({ phase: "current", version: f.board.version }));
    expect(await replica.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house!" } });
    await sync.stop();
  });
});
