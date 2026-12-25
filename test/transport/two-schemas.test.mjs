import { describe, expect, it, vi } from "vitest";
import { SCHEMA_RETRY_MS } from "../../src/browser/index.ts";
import { OTHER_SCHEMA, SCHEMA } from "../support/replicas.mjs";
import { runner } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { tabsScene } from "../support/transport/tabs.mjs";
import { boardSpec, PERSON, until } from "../support/transport/test-hub.mjs";
import { deployTo, next, nextSpec } from "../support/transport/two-schemas.mjs";

// A deploy that only adds a migration leaves the shared worker's file, and so
// its URL, as it was: tabs of both builds are then on one hub, each with the
// schema version of its own device code. The object's replica is of one of
// them, and only a tab that has its code can hold it. What becomes of the
// writes: two-schemas-writes.test.mjs.

const f = hubFixture();

/** As many migrations as `runner` has, with other rules. */
const OTHER_RULES = "2.00000000000000bb";
const otherRules = { ...runner, schemaVersion: OTHER_RULES };

const deploy = (schema, object = f.board) => deployTo(f, schema, object);
/** A tab's SQLite worker, noted in `starts` as it starts. */
const noted = (starts, who, sqliteWorker, code) => () => (starts.push(who), sqliteWorker(code));
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const ready = (...tabs) =>
  until(() => {
    for (const { sync, replica } of tabs) expect([sync.state.status, sync.state.ended, replica.status.phase]).toEqual(["ready", null, "current"]);
  }, 8_000);
const toldToReload = (...tabs) =>
  until(() => {
    for (const { sync, replica, reloads } of tabs) expect([sync.state.ended, replica.status.phase, reloads.length]).toEqual(["reload", "reload", 1]);
  }, 8_000);
const setBody = ({ replica }, id, body) => replica.write("cards.setBody", { id, body });
const bodyOf = async ({ replica }, id) => (await replica.query("cards.get", { id })).value?.body;
/** A kind that both builds have the same, and its object. */
const list = { ...boardSpec("l"), kind: "list" };
const withList = () => f.server.add(new FakeObject("list", "l", []));
const syncsAs = (schema) => f.syncs().filter((message) => message.schema.startsWith(schema));

describe("a tab of the next build on the hub of the one before", () => {
  it("gets a current replica, and only the older tabs are told to reload", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const older = open(hub, 1_000);
    const olderToo = open(hub, 2_000);
    await ready(older, olderToo);
    expect(older.sync.state.holding).toBe(true);
    deploy(OTHER_SCHEMA);
    const newer = open(hub, 3_000, { code: next });
    await ready(newer);
    await toldToReload(older, olderToo);
    // Its own code runs its queries: the older build's tab let the replicas go.
    expect([newer.sync.state.holding, older.sync.state.holding]).toEqual([true, false]);
    expect((await newer.replica.query("cards.mine", {})).value).toHaveLength(2);
    expect((await newer.replica.inspect()).label).toBe(`${OTHER_SCHEMA}:reader`);
    // Another of its build joins it.
    const newerToo = open(hub, 4_000, { code: next });
    await ready(newer, newerToo);
    expect([...newer.reloads, ...newerToo.reloads]).toEqual([]);
    await close();
  });

  it("gets one after the object has told the older tabs to reload, too", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const older = open(hub, 1_000);
    await ready(older);
    deploy(OTHER_SCHEMA);
    await toldToReload(older);
    const newer = open(hub, 2_000, { code: next });
    await ready(newer);
    expect([older.reloads.length, newer.reloads.length]).toEqual([1, 0]);
    await close();
  });

  it("leaves the older tabs their replica until the deploy reaches the object, and takes over then", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const older = open(hub, 1_000);
    await ready(older);
    const { sockets } = (await older.replica.inspect()).link;
    const newer = open(hub, 2_000, { code: next });
    const newerToo = open(hub, 3_000, { code: next });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await ready(older);
    expect([older.sync.state.holding, (await older.replica.inspect()).link.sockets, syncsAs(OTHER_SCHEMA)]).toEqual([true, sockets, []]);
    expect(newer.replica.status).toEqual({ phase: "waiting", version: null });
    expect(await newer.replica.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    deploy(OTHER_SCHEMA);
    await ready(newer, newerToo);
    await toldToReload(older);
    expect([...newer.reloads, ...newerToo.reloads]).toEqual([]);
    await close();
  });

  it("brings over a write that waits, sends it once, and tells its tab that it is kept", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const older = open(hub, 1_000);
    await ready(older);
    const back = f.drop();
    await until(() => expect(older.replica.status.phase).toBe("retrying"));
    const write = await setBody(older, "a", "offline");
    expect(write.local).toBe(true);
    f.board.schema = OTHER_SCHEMA;
    const newer = open(hub, 2_000, { code: next });
    expect(f.muts()).toEqual([]);
    back();
    expect(await write.settled).toEqual({ outcome: "kept" });
    await ready(newer);
    await until(() => expect(f.board.ran).toEqual([write.id]));
    expect(f.muts().map(({ id, args }) => [id, args.body])).toEqual([[write.id, "offline (moved)"]]);
    await until(async () => expect(await bodyOf(newer, "a")).toBe("offline (moved)"));
    expect((await newer.replica.inspect()).writes).toEqual([]);
    await toldToReload(older);
    await close();
  });

  it("doesn't run a write again that ran before the switch and whose answer was lost", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const older = open(hub, 1_000);
    await ready(older);
    f.board.loseNextReply = true;
    f.server.objects.delete(f.board.path);
    const write = await setBody(older, "a", "ran");
    await until(() => expect(older.replica.status.phase).toBe("retrying"));
    f.server.add(f.board);
    deploy(OTHER_SCHEMA);
    const newer = open(hub, 2_000, { code: next });
    expect(await write.settled).toEqual({ outcome: "kept" });
    await ready(newer);
    await until(async () => expect((await newer.replica.inspect()).link.pending).toEqual([]));
    expect(f.board.ran).toEqual([write.id]);
    await until(async () => expect(await bodyOf(newer, "a")).toBe("ran"));
    await close();
  });

  it("uses the server when its SQLite worker can't start, and the replicas aren't passed to and fro", async () => {
    const { build, open, close, sqliteWorker } = tabsScene(f);
    const hub = build();
    let olderStarts = 0;
    const older = open(hub, 1_000, { worker: () => (olderStarts++, sqliteWorker()) });
    await ready(older);
    let starts = 0;
    const worker = () => {
      starts++;
      throw new Error("404");
    };
    const newer = open(hub, 2_000, { code: next, worker });
    deploy(OTHER_SCHEMA);
    await toldToReload(older);
    await until(() => expect([starts, older.sync.state.holding]).toEqual([1, true]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([starts, olderStarts]).toEqual([1, 2]);
    expect([newer.sync.state.ended, newer.reloads.length, await newer.replica.query("cards.mine", {})]).toEqual([null, 0, { local: false, reason: "not-ready" }]);
    // The next one of its build can.
    const newerToo = open(hub, 3_000, { code: next });
    await ready(newer, newerToo);
    await close();
  });

  it("leaves an object the deploy hasn't reached to the older tabs, and the replicas don't go to and fro between the two builds", async () => {
    const { build, open, close, sqliteWorker } = tabsScene(f);
    const other = f.server.add(new FakeObject(f.board.kind, "other", [["x", PERSON, "of the other", 0]]));
    const hub = build();
    const starts = { older: 0, newer: 0 };
    const counted = (who, code) => () => (starts[who]++, sqliteWorker(code));
    const older = open(hub, 1_000, { boards: ["other"], worker: counted("older", runner) });
    await ready(older);
    deploy(OTHER_SCHEMA);
    const newer = open(hub, 2_000, { code: next, worker: counted("newer", next) });
    await ready(newer);
    await until(() => expect(older.replica.status.phase).toBe("waiting"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([starts, newer.sync.state.holding, older.reloads.length]).toEqual([{ older: 1, newer: 1 }, true, 0]);
    await newer.sync.stop();
    await ready(older);
    // The deploy reaches it, and the build before has nothing left.
    const back = open(hub, 3_000, { code: next, boards: ["other"] });
    deploy(OTHER_SCHEMA, other);
    await ready(back);
    await toldToReload(older);
    await close();
  });

  it("is given the replicas once by several older tabs, which keep to the server for an object that stays as it was", async () => {
    const { build, open, close, sqliteWorker } = tabsScene(f);
    f.server.add(new FakeObject(f.board.kind, "other", [["x", PERSON, "of the other", 0]]));
    const hub = build();
    const starts = [];
    const older = open(hub, 1_000, { boards: ["other"], worker: noted(starts, "older", sqliteWorker, runner) });
    await ready(older);
    const olderToo = open(hub, 1_500, { boards: ["other"], worker: noted(starts, "olderToo", sqliteWorker, runner) });
    await ready(olderToo);
    deploy(OTHER_SCHEMA);
    const newer = open(hub, 2_000, { code: next, worker: noted(starts, "newer", sqliteWorker, next) });
    await ready(newer);
    await settle();
    expect([starts, newer.sync.state.holding]).toEqual([["older", "newer"], true]);
    expect([older, olderToo].map(({ replica, reloads }) => [replica.status.phase, reloads])).toEqual([
      ["waiting", []],
      ["waiting", []],
    ]);
    await close();
  });

  it("keeps the replicas as it opens more objects", async () => {
    const { build, open, close, sqliteWorker } = tabsScene(f);
    f.server.add(new FakeObject(f.board.kind, "other", [["x", PERSON, "of the other", 0]]));
    for (const name of ["third", "fourth"]) f.server.add(Object.assign(new FakeObject(f.board.kind, name, []), { schema: OTHER_SCHEMA }));
    const hub = build();
    const starts = [];
    const older = open(hub, 1_000, { boards: ["other"], worker: noted(starts, "older", sqliteWorker, runner) });
    await ready(older);
    deploy(OTHER_SCHEMA);
    const newer = open(hub, 2_000, { code: next, worker: noted(starts, "newer", sqliteWorker, next) });
    await ready(newer);
    for (const name of ["third", "fourth"]) {
      const opened = newer.board(name);
      await until(() => expect(opened.status.phase).toBe("current"));
      await settle();
    }
    expect([starts, newer.sync.state.holding, newer.replica.status.phase]).toEqual([["older", "newer"], true, "current"]);
    await close();
  });

  for (const [how, phase, refuse] of [
    ["the person has no access to it", "forbidden", () => f.board.forbidden.add(PERSON)],
    ["it is too large for them", "too-large", () => (f.board.answerNextSync = { t: "error", error: { code: "too_large" } })],
  ])
    it(`gives the replicas back once when its object stops, as ${how}`, async () => {
      const { build, open, close, sqliteWorker } = tabsScene(f);
      const other = f.server.add(new FakeObject(f.board.kind, "other", [["x", PERSON, "of the other", 0]]));
      const hub = build();
      const starts = [];
      const older = open(hub, 1_000, { boards: ["other"], worker: noted(starts, "older", sqliteWorker, runner) });
      await ready(older);
      deploy(OTHER_SCHEMA);
      const newer = open(hub, 2_000, { code: next, worker: noted(starts, "newer", sqliteWorker, next) });
      await ready(newer);
      await until(() => expect(older.replica.status.phase).toBe("waiting"));
      refuse();
      deploy(OTHER_SCHEMA);
      await until(() => expect(newer.replica.status.phase).toBe(phase), 8_000);
      await ready(older);
      deploy(SCHEMA, other);
      await ready(older);
      await settle();
      expect(starts).toEqual(["older", "newer", "older"]);
      await close();
    });

  it("gives the replicas back once when the object still says its version and can't send a replica its rows", async () => {
    const { build, open, close, sqliteWorker } = tabsScene(f);
    f.server.add(new FakeObject(f.board.kind, "other", [["x", PERSON, "of the other", 0]]));
    const hub = build();
    const starts = [];
    const older = open(hub, 1_000, { boards: ["other"], worker: noted(starts, "older", sqliteWorker, runner) });
    await ready(older);
    f.board.schema = OTHER_SCHEMA;
    const newer = open(hub, 2_000, { code: next, worker: noted(starts, "newer", sqliteWorker, next) });
    await ready(newer);
    const receive = f.board.receive.bind(f.board);
    f.board.receive = (connection, message) => (message.t === "sync" && message.version !== null ? connection.send({ t: "error", error: { code: "too_large" } }) : receive(connection, message));
    fakeClock();
    f.server.openSockets(f.board).forEach((socket) => socket.connection.close(1006, "drop"));
    await untilRetried(() => expect(newer.replica.status.phase).toBe("too-large"), 8_000);
    await until(() => expect(starts).toEqual(["older", "newer", "older"]), 4_000);
    // Its link tries again every ten minutes, and the object answers a question without a replica.
    for (let turn = 0; turn < 3; turn++) {
      await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS + 5_000);
      await settle();
    }
    expect(f.syncs().at(-1)).toMatchObject({ schema: OTHER_SCHEMA, version: null });
    expect(starts).toEqual(["older", "newer", "older"]);
    vi.useRealTimers();
    await close();
  });

  it("isn't told to reload by an object that stopped as the older tabs were", async () => {
    // Both builds have the list the same: its link stops with the older tab, and starts again for the newer one.
    withList();
    const older = f.tab();
    f.hold(older);
    older.open();
    older.open(list);
    await f.current(older);
    deploy(OTHER_SCHEMA);
    await until(() => expect(older.status(list)?.phase).toBe("reload"), 8_000);
    const newer = f.tab();
    newer.open(list);
    await until(() => expect(newer.status(list)?.phase).toBe("current"));
    expect(newer.messages.filter((message) => message.t === "status").map(({ status }) => status.phase)).not.toContain("reload");
  });
});

describe("a tab of the build before on the hub of the next", () => {
  it("is told to reload, and the newer tabs keep their replica", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    f.board.schema = OTHER_SCHEMA;
    const newer = open(hub, 1_000, { code: next });
    await ready(newer);
    const { snapshots } = f.board;
    const older = open(hub, 2_000);
    await toldToReload(older);
    await ready(newer);
    expect([newer.sync.state.holding, newer.reloads.length, f.board.snapshots]).toEqual([true, 0, snapshots]);
    expect(syncsAs(SCHEMA)).toEqual([]);
    await close();
  });

  it("gets the replica after a rollback, and no one is told to reload", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    f.board.schema = OTHER_SCHEMA;
    const newer = open(hub, 1_000, { code: next });
    await ready(newer);
    deploy(SCHEMA);
    await until(() => expect(newer.replica.status.phase).toBe("schema-mismatch"));
    const older = open(hub, 2_000);
    await ready(older);
    expect([older.sync.state.holding, newer.sync.state.holding]).toEqual([true, false]);
    expect(newer.replica.status).toEqual({ phase: "waiting", version: null });
    // The site is deployed again.
    deploy(OTHER_SCHEMA);
    await ready(newer);
    await toldToReload(older);
    expect(newer.reloads).toEqual([]);
    await close();
  });

  it("gets it too while the newer tab's replica of another kind, which both builds have the same, is in use", async () => {
    const { build, open, close } = tabsScene(f);
    withList();
    const hub = build();
    f.board.schema = OTHER_SCHEMA;
    const newer = open(hub, 1_000, { code: next });
    const newerList = newer.sync.open(list);
    await ready(newer);
    deploy(SCHEMA);
    await until(() => expect(newer.replica.status.phase).toBe("schema-mismatch"));
    const older = open(hub, 2_000);
    older.sync.open(list);
    await ready(older);
    await until(() => expect(newerList.status.phase).toBe("current"));
    expect([older.sync.state.holding, newer.sync.state.holding]).toEqual([true, false]);
    await close();
  });
});

describe("a tab of the build before, as the newer tab that had the object open has gone", () => {
  /** The object refused the build before, which was told to reload. Then it refused the person, as the one tab of the next build closed; `left`: with a write that it had made on a hub before this one. */
  async function refused({ left = false } = {}) {
    f.board.schema = OTHER_SCHEMA;
    const older = f.tab();
    f.hold(older);
    older.open();
    await until(() => expect(older.status()?.phase).toBe("reload"));
    const newer = f.tab();
    f.board.forbidden.add(PERSON);
    newer.open(nextSpec);
    if (left) newer.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "left" }, now: Date.now() } });
    newer.send({ t: "bye" });
    await until(() => expect(f.syncs()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A rollback, and the person has access again.
    f.board.forbidden.clear();
    f.board.schema = SCHEMA;
  }

  it("gets a link of its own at once", async () => {
    await refused();
    const again = f.tab();
    again.open();
    await until(() => expect(again.status()?.phase).toBe("current"));
  });

  it("gets it too when no one has heard how the newer one's write ended", async () => {
    fakeClock();
    await refused({ left: true });
    // Such a link stays, so that the next tab hears.
    await vi.advanceTimersByTimeAsync(11_000);
    const again = f.tab();
    again.open();
    await until(() => expect(again.status()?.phase).toBe("current"));
    expect(again.late()).toMatchObject([{ id: "w1", error: { code: "forbidden" } }]);
  });
});

describe("a tab whose version has as many migrations and other rules", () => {
  it("waits while the object has the version of the others, and gets the replica once it has its own", async () => {
    const { build, open, close } = tabsScene(f);
    const hub = build();
    const first = open(hub, 1_000);
    await ready(first);
    const second = open(hub, 2_000, { code: otherRules });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await ready(first);
    expect(second.replica.status).toEqual({ phase: "waiting", version: null });
    expect(syncsAs(OTHER_RULES)).toEqual([]);
    deploy(OTHER_RULES);
    await ready(second);
    expect(first.replica.status).toEqual({ phase: "waiting", version: null });
    expect((await second.replica.query("cards.mine", {})).value).toHaveLength(2);
    // Neither is known to be the newer one.
    expect([...first.reloads, ...second.reloads]).toEqual([]);
    await close();
  });

  it("gets it too while the holder's replica of another kind, which both builds have the same, is in use", async () => {
    const { build, open, close } = tabsScene(f);
    withList();
    const hub = build();
    const first = open(hub, 1_000);
    const firstList = first.sync.open(list);
    await ready(first);
    const second = open(hub, 2_000, { code: otherRules });
    second.sync.open(list);
    deploy(OTHER_RULES);
    await ready(second);
    await until(() => expect(firstList.status.phase).toBe("current"));
    expect([first.sync.state.holding, second.sync.state.holding]).toEqual([false, true]);
    await close();
  });
});
