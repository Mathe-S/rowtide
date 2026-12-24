import { describe, expect, it } from "vitest";
import { OTHER_SCHEMA, SCHEMA } from "../support/replicas.mjs";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { tabsScene } from "../support/transport/tabs.mjs";
import { boardSpec, PERSON, testHolder, until } from "../support/transport/test-hub.mjs";

// A deploy that only adds a migration leaves the shared worker's file, and so
// its URL, as it was: tabs of both builds are then on one hub, each with the
// schema version of its own device code. The object's replica is of one of
// them, and only a tab that has its code can hold it.

const f = hubFixture();

/** The next build's device code: another migration, and what it makes of a write of the one before. */
const next = {
  ...runner,
  schemaVersion: OTHER_SCHEMA,
  migrateWrite: ({ method, args }) => ({ method, args: { ...args, body: `${args.body} (moved)` } }),
};
/** As many migrations as `runner` has, with other rules. */
const OTHER_RULES = "2.00000000000000bb";
const otherRules = { ...runner, schemaVersion: OTHER_RULES };

/** The object is deployed: it starts again with this schema, so its sockets drop. */
function deploy(schema, object = f.board) {
  object.schema = schema;
  for (const socket of f.server.openSockets(object)) socket.connection.close(1006, "deploy");
}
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
});

describe("a write of the older build whose tab closed as the versions changed", () => {
  const nextSpec = boardSpec(undefined, OTHER_SCHEMA);
  const post = (tab, body) =>
    tab.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body } } });
  /** A tab of each build on one hub. The object is deployed as the older one's tab, which held the replicas, closes. */
  async function scene() {
    const older = f.tab();
    const newer = f.tab();
    f.hold(older);
    older.open();
    newer.open(nextSpec);
    await f.current(older);
    const letGo = async () => {
      // The hub hears of its lock before it reads what the tab posted last.
      await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
      await until(() => expect(newer.state()?.holder).toBe(false));
      f.disk.files.release();
    };
    const holdNext = async () => {
      f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
      await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"), 8_000);
    };
    return { older, newer, letGo, holdNext };
  }
  const bodyIn = async (tab) => (await tab.query("cards.get", { id: "a" })).value?.body;
  const settled = (tab) => until(async () => expect(await tab.inspect()).toMatchObject({ writes: [], link: { pending: [] } }));

  it("goes out once, brought over, when no replica had it yet", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    await letGo();
    // Nothing but this write keeps the older version's link, which no replica will open for again.
    f.board.schema = OTHER_SCHEMA;
    for (const socket of f.server.openSockets(f.board)) socket.connection.close(1006, "deploy");
    post(older, "last");
    await holdNext();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    await settled(newer);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
    expect(await bodyIn(newer)).toBe("last (moved)");
  });

  it("goes out once, brought over, when the older version's link had taken it to send", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    const olderToo = f.tab();
    olderToo.open();
    await f.current(olderToo);
    const back = f.drop();
    await letGo();
    post(older, "last");
    await until(() => expect(olderToo.writes()).toMatchObject({ pending: 1 }));
    f.board.schema = OTHER_SCHEMA;
    back();
    await until(() => expect(olderToo.status()?.phase).toBe("reload"));
    await holdNext();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    await settled(newer);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
    expect(await bodyIn(newer)).toBe("last (moved)");
  });

  it("goes out once, brought over, when the next build's link runs already", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    await letGo();
    deploy(OTHER_SCHEMA);
    await holdNext();
    post(older, "last");
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    await settled(newer);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
    expect(await bodyIn(newer)).toBe("last (moved)");
    expect(newer.status(nextSpec)?.phase).toBe("current");
  });

  it("isn't sent again when the object had refused it, and the newer tabs hear so", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    f.board.refuse.add("cards.setBody");
    f.board.holdMutations = true;
    await older.write("cards.setBody", { id: "a", body: "refused" }, "w1");
    await until(() => expect(f.board.held).toHaveLength(1));
    await letGo();
    f.board.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    deploy(OTHER_SCHEMA);
    await holdNext();
    await until(() => expect(newer.late(nextSpec)).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    await settled(newer);
    expect(f.muts()).toHaveLength(1);
    expect(await bodyIn(newer)).toBe("house");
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
});

describe("a holder", () => {
  it("doesn't open a replica of another version than its device code's, and leaves its file alone", async () => {
    const args = (schemaVersion) => ({ person: PERSON, object: boardSpec("home", schemaVersion), mode: "saved", adopt: true });
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, runner);
    const opened = await holder.open(args(SCHEMA));
    await holder.write({ id: opened.id, write: { id: "w1", method: "cards.create", args: { id: crypto.randomUUID(), body: "waits" }, now: Date.now(), caller: { userId: PERSON } }, keep: true });
    await expect(holder.open(args(OTHER_SCHEMA))).rejects.toMatchObject({ name: "OtherCodeError" });
    // The write is there for the code that has the replica next.
    expect((await holder.open(args(SCHEMA))).writes.map(({ id }) => id)).toEqual(["w1"]);
    await holder.close();
  });
});
