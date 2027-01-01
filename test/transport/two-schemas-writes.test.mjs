import { describe, expect, it, vi } from "vitest";
import { IDLE_CLOSE_MS, MAX_WAITING_MS } from "../../src/browser/index.ts";
import { OTHER_SCHEMA, SCHEMA } from "../support/replicas.mjs";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { fakeClock, hubFixture } from "../support/transport/fixture.mjs";
import { tabsScene } from "../support/transport/tabs.mjs";
import { boardSpec, PERSON, testHolder, until } from "../support/transport/test-hub.mjs";
import { deployTo, next, nextSpec } from "../support/transport/two-schemas.mjs";

// The writes of tabs of two schema versions on one hub (two-schemas.test.mjs):
// each goes to the object once, as the code of the object's version has it, or
// its person hears that it didn't.

const f = hubFixture();
const deploy = (schema) => deployTo(f, schema);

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

describe("a write of the older build whose tab closed as the versions changed", () => {
  it("goes out once, brought over, when no replica had it yet", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    await letGo();
    // Nothing but this write keeps the older version's link, which no replica will open for again.
    deploy(OTHER_SCHEMA);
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

  it("goes out once, brought over, after the link of its version closed with no tab left to want it", async () => {
    fakeClock();
    const { older, newer, letGo, holdNext } = await scene();
    newer.close(nextSpec);
    await letGo();
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => expect(f.server.openSockets(f.board)).toEqual([]));
    post(older, "last");
    f.board.schema = OTHER_SCHEMA;
    newer.open(nextSpec);
    await holdNext();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
  });

  it("isn't sent as it was when the newer code that has to bring it over fails to load", async () => {
    const { older, newer, letGo } = await scene();
    await letGo();
    deploy(OTHER_SCHEMA);
    post(older, "last");
    let loads = 0;
    const loadRunner = async () => {
      if (loads++ === 0) throw new Error("404");
      return next;
    };
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next, { loadRunner }));
    await until(() => expect(f.board.ran).toEqual(["w1"]), 8_000);
    expect([loads > 1, f.muts().map(({ args }) => args.body)]).toEqual([true, ["last (moved)"]]);
  });

  it("keeps the replicas from another hub, and its link open, only until it has gone out", async () => {
    fakeClock();
    const { older, newer, letGo, holdNext } = await scene();
    const elsewhere = f.tab();
    elsewhere.open(boardSpec("elsewhere"));
    await letGo();
    deploy(OTHER_SCHEMA);
    post(older, "last");
    newer.close(nextSpec);
    await vi.advanceTimersByTimeAsync(11_000);
    // This hub alone knows of the write, and its holder can't bring it over.
    f.hold(elsewhere, testHolder(f.sqlite3, f.disk, f.server, undefined, runner), "its");
    await until(() => expect(elsewhere.state()?.holder).toBe(true));
    elsewhere.send({ t: "holder-yield", generation: "its" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(elsewhere.messages.filter(({ t }) => t === "holder-yielded")).toEqual([]);
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${elsewhere.id}`);
    await until(() => expect(newer.state()?.holder).toBe(false));
    f.disk.files.release();
    newer.open(nextSpec);
    await holdNext();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    newer.close(nextSpec);
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => expect(f.server.openSockets(f.board)).toEqual([]));
  });

  it("is told of when the person may no longer open the object", async () => {
    const { older, newer, letGo } = await scene();
    await letGo();
    f.board.forbidden.add(PERSON);
    deploy(OTHER_SCHEMA);
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("forbidden"), 8_000);
    post(older, "last");
    await until(() => expect(newer.late(nextSpec)).toMatchObject([{ id: "w1", outcome: "unknown", error: { code: "forbidden" } }]));
    expect(f.muts()).toEqual([]);
  });

  it("goes out as it is to an object that is still of its version, though no replica will open for it", async () => {
    fakeClock();
    const { older, newer, letGo } = await scene();
    newer.close(nextSpec);
    await letGo();
    // The holder has the next build's code by now, and no tab the older one's.
    newer.open(boardSpec("unrelated", OTHER_SCHEMA));
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => expect(f.server.openSockets(f.board)).toEqual([]));
    post(older, "last");
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last"]);
    await vi.advanceTimersByTimeAsync(11_000);
    await until(() => expect(f.server.openSockets(f.board)).toEqual([]));
  });

  for (const answer of ["hasn't answered it", "refused it"])
    it(`isn't lost when its link never had a replica, and the object ${answer} before it was deployed`, async () => {
      const { older, newer, letGo } = await scene();
      // The holder has the next build's code: the older version's link starts anew, and only sends.
      newer.close(nextSpec);
      await letGo();
      f.restart();
      const holding = f.tab();
      holding.open(boardSpec("unrelated", OTHER_SCHEMA));
      f.hold(holding, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
      const asked = f.syncs().length;
      const closing = f.tab();
      closing.open();
      await until(() => expect(f.syncs().length).toBeGreaterThan(asked));
      if (answer === "refused it") f.board.refuse.add("cards.setBody");
      else f.board.holdMutations = true;
      await f.locks.letGo(`${TAB_LOCK_PREFIX}${closing.id}`);
      post(closing, "last");
      await until(() => expect(f.muts()).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.board.holdMutations = false;
      deploy(OTHER_SCHEMA);
      holding.open(nextSpec);
      await until(() => expect(holding.status(nextSpec)?.phase).toBe("current"), 8_000);
      if (answer === "refused it") await until(() => expect(holding.late(nextSpec)).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
      else await until(() => expect(f.board.ran).toEqual(["w1"]));
      expect(f.muts().map(({ args }) => args.body)).toEqual(answer === "refused it" ? ["last"] : ["last", "last (moved)"]);
      await settled(holding);
    });
});

describe("a write that waits as the versions change", () => {
  it("goes out when a newer tab made it as it closed, though nothing needed the older version's socket when that dropped", async () => {
    const { older, newer } = await scene();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${newer.id}`);
    older.close();
    f.drop()();
    await until(() => expect(f.server.openSockets(f.board)).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    post(newer, "last");
    // The object is still of the older version, and says so once it is asked.
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last"]);
  });

  it("doesn't keep the newer tabs waiting when the socket had dropped before the older one's replica had run it", async () => {
    const older = f.tab();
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
    f.hold(older, given);
    older.open();
    await f.current(older);
    post(older, "last");
    // Its page goes on with another object, so nothing needs this one's socket as the deploy ends it.
    older.close();
    await until(() => expect(begun).toBe(true));
    deploy(OTHER_SCHEMA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    runs();
    await until(() => expect(older.messages.find((message) => message.t === "answer" && message.id === 900)?.value).toMatchObject({ local: true }));
    const newer = f.tab();
    newer.open(nextSpec);
    // The older version's link learns that the object left it, and the newer one's takes its place.
    await until(() => expect(f.syncs().at(-1)?.schema).toBe(OTHER_SCHEMA));
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
    f.disk.files.release();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"), 8_000);
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
  });

  it("isn't sent again when its refusal was still unread, and the newer tabs hear so", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    newer.close(nextSpec);
    const gone = f.tab();
    gone.open();
    await f.current(gone);
    const back = f.drop();
    await gone.write("cards.setBody", { id: "a", body: "refused" }, "w1");
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${gone.id}`);
    // Its rows come whole, and the refusal while they are on their way: they turn out to be of the next version.
    let answer;
    f.server.snapshotAnswers.push(new Promise((resolve) => (answer = resolve)));
    f.board.role = "editor";
    f.board.refuse.add("cards.setBody");
    back();
    await until(() => expect(f.muts()).toHaveLength(1), 8_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.board.schema = OTHER_SCHEMA;
    answer(Response.json(f.board.snapshot(PERSON)));
    await until(() => expect(older.status()?.phase).toBe("reload"), 8_000);
    await letGo();
    newer.open(nextSpec);
    await holdNext();
    await until(() => expect(newer.late(nextSpec)).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    await settled(newer);
    expect(f.muts()).toHaveLength(1);
  });

  it("isn't called refused while the replica could still send it, and its person hears so later", async () => {
    const { older, newer, letGo, holdNext } = await scene();
    const back = f.drop();
    await older.write("cards.setBody", { id: "a", body: "refused" }, "w1");
    // The refusal comes while the rows are on their way, which turn out to be of the next version.
    let answer;
    f.server.snapshotAnswers.push(new Promise((resolve) => (answer = resolve)));
    f.board.role = "editor";
    f.board.refuse.add("cards.setBody");
    back();
    await until(() => expect(f.muts()).toHaveLength(1), 8_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.board.schema = OTHER_SCHEMA;
    answer(Response.json(f.board.snapshot(PERSON)));
    await until(() => expect(older.status()?.phase).toBe("reload"), 8_000);
    // Its page may close before the replica has forgotten the write.
    expect(older.settled("w1")).toMatchObject({ outcome: "kept" });
    await letGo();
    await holdNext();
    await until(() => expect(newer.late(nextSpec)).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    await settled(newer);
    expect(f.muts()).toHaveLength(1);
  });

  it("goes out brought over when the older tab was told to reload while its replica was still opening", async () => {
    const first = await f.ready();
    f.drop();
    await until(() => expect(first.status().phase).toBe("retrying"));
    expect(await first.write("cards.setBody", { id: "a", body: "waits" }, "w1")).toMatchObject({ local: true });
    f.hub.close();
    f.disk.files.release();
    f.restart();
    f.board.schema = OTHER_SCHEMA;
    f.server.add(f.board);
    f.server.add(new FakeObject("board", "other", [])).schema = OTHER_SCHEMA;
    const newer = f.tab();
    newer.open(boardSpec("other", OTHER_SCHEMA));
    const older = f.tab();
    older.open();
    const holder = f.holder();
    const open = holder.open.bind(holder);
    let opened;
    const lists = new Promise((resolve) => (opened = resolve));
    let lets;
    const held = new Promise((resolve) => (lets = resolve));
    holder.open = async (args) => {
      const replica = await open(args);
      if (args.object.name !== "home") return replica;
      opened(replica.writes);
      await held;
      return replica;
    };
    f.hold(older, holder);
    expect(await lists).toMatchObject([{ id: "w1" }]);
    // The object is of the next version, which the newer tab has open already.
    await until(() => expect(f.server.objects.get("/live/board/other").received.some(({ message }) => message.t === "sync")).toBe(true));
    older.open(boardSpec("other"));
    await until(() => expect(older.status()?.phase).toBe("reload"));
    lets();
    await new Promise((resolve) => setTimeout(resolve, 20));
    newer.open(nextSpec);
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
    f.disk.files.release();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(f.board.ran).toEqual(["w1"]), 8_000);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["waits (moved)"]);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"));
  });

  it("goes out brought over to an object that had refused the newer version, once the older tab was told to reload", async () => {
    f.server.add(new FakeObject("board", "other", [])).schema = OTHER_SCHEMA;
    const newer = f.tab();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    newer.open(boardSpec("other", OTHER_SCHEMA));
    await until(() => expect(newer.status(boardSpec("other", OTHER_SCHEMA))?.phase).toBe("current"));
    // This one is deployed later: its replicas are still of the older version.
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("schema-mismatch"));
    f.server.objects.delete(f.board.path);
    const older = f.tab();
    older.open();
    older.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now() } });
    await until(async () => expect(await older.waiting()).toMatchObject([{ id: "w1" }]));
    older.open(boardSpec("other"));
    await until(() => expect(older.status()?.phase).toBe("reload"));
    f.board.schema = OTHER_SCHEMA;
    f.server.add(f.board);
    await until(() => expect(f.board.ran).toEqual(["w1"]), 4_000);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["waits (moved)"]);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"));
  });

  it("goes out brought over, too, when the hub hears that the tab went before it reads what the tab had open", async () => {
    f.board.schema = OTHER_SCHEMA;
    const newer = f.tab();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"));
    const older = f.tab();
    await until(() => expect(older.state()).toBeTruthy());
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
    older.open();
    post(older, "last");
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["last (moved)"]);
  });

  it("goes to the next version's link as its tab sends it again, before any replica is open", async () => {
    f.board.schema = OTHER_SCHEMA;
    const newer = f.tab();
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)).toBeTruthy());
    const older = f.tab();
    older.open();
    older.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now() } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Only this hub has it: should it restart, the tab has to send it again.
    expect(older.settled("w1")).toBeUndefined();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(older.settled("w1")).toMatchObject({ outcome: "kept" }));
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(f.muts().map(({ args }) => args.body)).toEqual(["waits (moved)"]);
  });

  it("isn't said to be kept when the versions change before a replica has it, and may have run when its person signs out", async () => {
    const older = f.tab();
    older.open();
    await until(() => expect(older.status()?.phase).toBe("waiting"));
    older.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now() } });
    await until(async () => expect(await older.waiting()).toMatchObject([{ id: "w1" }]));
    const newer = f.tab();
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(older.settled("w1")).toBeUndefined();
    newer.send({ t: "sign-out", id: 1, person: PERSON });
    await until(() => expect(older.settled("w1")).toMatchObject({ outcome: "unknown", error: { code: "unauthenticated" } }));
  });

  it("goes out ahead of one that a tab of the newer build made later, as it closed", async () => {
    const [older, closing, newer] = [f.tab(), f.tab(), f.tab()];
    older.open();
    await until(() => expect(older.status()?.phase).toBe("waiting"));
    closing.open(nextSpec);
    newer.open(nextSpec);
    const [object, id] = [{ kind: "board", name: "home" }, crypto.randomUUID()];
    older.send({ t: "resend", object, write: { id: "w1", method: "cards.create", args: { id, body: "new card" }, now: Date.now() } });
    // The hub hears of its lock before it reads what the tab posted last.
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${closing.id}`);
    closing.send({ t: "call", id: 900, op: "write", object, write: { id: "w2", method: "cards.setBody", args: { id, body: "edited" } } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    deploy(OTHER_SCHEMA);
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(f.board.ran).toEqual(["w1", "w2"]), 4_000);
    expect(f.board.cards.get(id)[2]).toBe("edited");
  });

  it("has one end when its tab sends it again and the person may no longer open the object", async () => {
    f.board.schema = OTHER_SCHEMA;
    f.board.forbidden.add(PERSON);
    const newer = f.tab();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("forbidden"));
    const older = f.tab();
    older.open();
    older.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now() } });
    await until(() => expect(older.settled("w1")).toMatchObject({ outcome: "unknown", error: { code: "forbidden" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([older.messages.filter((message) => message.t === "settled").length, newer.late(nextSpec) ?? []]).toEqual([1, []]);
  });

  it("goes out after one of the newer build that its person failed to take back as the replica opened again", async () => {
    f.board.schema = OTHER_SCHEMA;
    const newer = f.tab();
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, next);
    f.hold(newer, holder);
    newer.open(nextSpec);
    const older = f.tab();
    older.open();
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"));
    const back = f.drop();
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("retrying"));
    await newer.write("cards.setBody", { id: "a", body: "first" }, "w0");
    const forget = holder.forget.bind(holder);
    let lets;
    const forgotten = new Promise((resolve) => {
      holder.forget = async (args) => {
        const tables = await forget(args);
        resolve();
        await new Promise((go) => (lets = go));
        return tables;
      };
    });
    const cancelled = newer.cancel("w0", nextSpec);
    await forgotten;
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
    post(older, "second");
    await new Promise((resolve) => setTimeout(resolve, 20));
    lets();
    expect(await cancelled).toBe(false);
    back();
    await until(() => expect(f.board.ran).toEqual(["w0", "w1"]), 8_000);
  });

  it("isn't sent by the older version's link when the object refused it, though its replica opened before the object had said that it went back", async () => {
    f.board.schema = OTHER_SCHEMA;
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, next);
    const newer = f.tab();
    f.hold(newer, holder);
    newer.open(nextSpec);
    const gone = f.tab();
    gone.open(nextSpec);
    await until(() => expect(gone.status(nextSpec)?.phase).toBe("current"));
    // The write doesn't run there, and then its tab freezes.
    holder.drain = () => new Promise(() => undefined);
    holder.write = ({ keep }) => (keep ? holder.drain() : { local: false, reason: "unavailable" });
    f.board.refuse.add("cards.setBody");
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${gone.id}`);
    post(gone, "refused");
    await until(() => expect(f.muts()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The object goes back a version, and would allow the write. The hub hears so once a tab without the newer code holds the replicas.
    f.board.refuse.clear();
    const asked = f.syncs().length;
    deploy(SCHEMA);
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${newer.id}`);
    f.disk.files.release();
    const older = f.tab();
    f.hold(older);
    await until(() => expect(f.syncs().length).toBeGreaterThan(asked));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const receive = f.board.receive.bind(f.board);
    const syncs = [];
    f.board.receive = (connection, message) => (message.t === "sync" ? void syncs.push(() => receive(connection, message)) : receive(connection, message));
    older.open();
    await until(() => expect(syncs).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.board.receive = receive;
    syncs[0]();
    await until(() => expect(older.late()).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    expect([f.muts().length, f.board.ran]).toEqual([1, []]);
  });

  it("doesn't stay on top of later changes when the object answered it while its replica couldn't be opened", async () => {
    // Code that only adds a migration takes the older build's writes as they are.
    const holder = () => testHolder(f.sqlite3, f.disk, f.server, undefined, { ...runner, schemaVersion: OTHER_SCHEMA });
    const older = await f.ready();
    const back = f.drop();
    await until(() => expect(older.status()?.phase).toBe("retrying"));
    await older.write("cards.setBody", { id: "a", body: "mine" }, "w1");
    f.hub.close();
    f.disk.files.release();
    f.restart();
    // The next visit gets the newer build, and its hub learns of the write from the file.
    const [first, second] = [f.tab(), f.tab()];
    f.hold(first, holder());
    first.open(nextSpec);
    second.open(nextSpec);
    await until(async () => expect(await second.waiting(nextSpec)).toMatchObject([{ id: "w1" }]));
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    f.disk.files.release();
    // It goes out with no replica open, and is answered before one can be.
    f.board.schema = OTHER_SCHEMA;
    f.board.holdMutations = true;
    back();
    await until(() => expect(f.board.held).toHaveLength(1), 3_000);
    const next = holder();
    const open = next.open.bind(next);
    let failures = 0;
    next.open = async (args) => {
      if (failures++) return open(args);
      setTimeout(() => f.board.release());
      throw new Error("disk I/O error");
    };
    f.hold(second, next);
    await until(() => expect(second.status(nextSpec)).toEqual({ phase: "current", version: 2 }), 5_000);
    f.board.commit({ upsert: [["a", PERSON, "later", 0]] });
    await until(async () => expect(await bodyIn(second)).toBe("later"));
    await settled(second);
    expect(f.board.ran).toEqual(["w1"]);
  });

  it("goes out as the newer build made it before an older tab's link takes over", async () => {
    const { build, open, close } = tabsScene(f);
    f.board.schema = OTHER_SCHEMA;
    const hub = build();
    // It takes a write it doesn't know as it is, which the next build then moves once more.
    const older = open(hub, 1_000, { code: { ...runner, migrateWrite: ({ method, args }) => ({ method, args }) }, boards: [] });
    const newer = open(hub, 2_000, { code: next });
    await until(() => expect(newer.replica.status.phase).toBe("current"), 8_000);
    const back = f.drop();
    await until(() => expect(newer.replica.status.phase).toBe("retrying"));
    const write = await newer.replica.write("cards.setBody", { id: "a", body: "newer" });
    await newer.sync.stop();
    await until(() => expect(older.sync.state.holding).toBe(true));
    const board = older.board();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(board.status.phase).toBe("waiting");
    back();
    await until(() => expect(older.reloads).toHaveLength(1), 8_000);
    await older.sync.stop();
    const again = open(hub, 3_000, { code: next });
    await until(() => expect(again.replica.status.phase).toBe("current"), 8_000);
    expect(f.board.ran).toEqual([write.id]);
    // The file still lists it, so it may go again, under its ID.
    expect([...new Set(f.muts().map(({ args }) => args.body))]).toEqual(["newer"]);
    await close();
  });
});

describe("a write of the older build that waits in the file since an earlier visit, while the next build holds the replicas", () => {
  const create = (id) => ["cards.create", { id, body: "new card" }, "w0"];
  /** w0 makes a card and is only in the file. The hub is a new one, whose holder has the next build's code and another object open. */
  async function savedFirst(id) {
    const first = await f.ready();
    const back = f.drop();
    await until(() => expect(first.status().phase).toBe("retrying"));
    expect(await first.write(...create(id))).toMatchObject({ local: true });
    f.hub.close();
    f.disk.files.release();
    f.restart();
    back();
    const newer = f.tab();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    newer.open(boardSpec("unrelated", OTHER_SCHEMA));
    await until(() => expect(newer.state()?.holder).toBe(true));
  }
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const edits = (id) => ({ id: "w1", method: "cards.setBody", args: { id, body: "edited" }, now: Date.now() });
  const object = { kind: "board", name: "home" };
  const olderTakesOver = () => {
    const other = f.tab();
    other.open();
    f.disk.files.release();
    f.hold(other);
  };

  for (const [how, sends] of [
    ["one its tab sends again", (older, write) => older.send({ t: "resend", object, write })],
    [
      "the last one of a tab that closed",
      async (older, write) => {
        await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
        // The hub hears of its lock before it reads what the tab posted last.
        older.send({ t: "call", id: 900, op: "write", object, write });
      },
    ],
  ])
    it(`goes out ahead of ${how}`, async () => {
      const id = crypto.randomUUID();
      await savedFirst(id);
      const older = f.tab();
      older.open();
      await until(() => expect(older.status()).toBeTruthy());
      await sends(older, edits(id));
      await pause(100);
      // It made the card that the other edits.
      expect(f.muts()).toEqual([]);
      olderTakesOver();
      await until(() => expect(f.board.ran).toEqual(["w0", "w1"]), 4_000);
    });

  it("goes out ahead of the last one of a tab that closed, though its own tab sends it again only after that", async () => {
    const id = crypto.randomUUID();
    await savedFirst(id);
    const [closing, older] = [f.tab(), f.tab()];
    closing.open();
    older.open();
    await until(() => expect(older.status()).toBeTruthy());
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${closing.id}`);
    closing.send({ t: "call", id: 900, op: "write", object, write: edits(id) });
    const [method, args, w0] = create(id);
    older.send({ t: "resend", object, write: { id: w0, method, args, now: Date.now() } });
    olderTakesOver();
    await until(() => expect(f.board.ran).toEqual(["w0", "w1"]), 4_000);
  });

  it("goes out from the hub, in the file's order, once the tabs have sent all of them again", async () => {
    const id = crypto.randomUUID();
    await savedFirst(id);
    const older = f.tab();
    older.open();
    // Two tabs send theirs in any order; the file has only w0.
    older.send({ t: "resend", object, write: edits(id) });
    const [method, args, w0] = create(id);
    older.send({ t: "resend", object, write: { id: w0, method, args, now: Date.now() } });
    await until(() => expect(f.board.ran).toEqual(["w0", "w1"]), 8_000);
  });

  it("doesn't go out again once the object refused it, though its link closed before a replica could record that", async () => {
    const id = crypto.randomUUID();
    await savedFirst(id);
    fakeClock();
    f.board.role = "editor";
    f.board.refuse.add("cards.create");
    const [method, args, w0] = create(id);
    const older = f.tab();
    older.open();
    await until(() => expect(older.status()).toBeTruthy());
    // No tab waits for the answer.
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${older.id}`);
    older.send({ t: "call", id: 900, op: "write", object, write: { id: w0, method, args } });
    await until(() => expect(f.muts()).toHaveLength(1), 8_000);
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + MAX_WAITING_MS + 1_000);
    expect(f.server.openSockets(f.board)).toEqual([]);
    // What was refused then would be allowed now.
    f.board.refuse.clear();
    const again = f.tab();
    again.open();
    await until(() => expect(f.syncs().length).toBeGreaterThan(1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.muts()).toHaveLength(1);
    f.disk.files.release();
    f.hold(again);
    await until(() => expect(again.late()).toMatchObject([{ id: w0, outcome: "refused", error: { code: "forbidden" } }]));
    expect([f.muts().length, f.board.ran]).toEqual([1, []]);
  });
});

describe("tabs of 0.3.0-beta.1", () => {
  /** Its holder opens a replica of any version with the code it has, and says nothing. */
  const holderBefore = (code) => testHolder(f.sqlite3, f.disk, f.server, undefined, { ...code, schemaVersion: null });

  it("lets the replicas go for a newer tab, whose code brings its write over", async () => {
    const older = f.tab();
    const newer = f.tab();
    older.open();
    await until(() => expect(older.status()).toBeTruthy());
    f.hold(older, holderBefore(runner));
    newer.open(nextSpec);
    newer.send({ t: "holder-wait", waits: true });
    await f.current(older);
    const back = f.drop();
    expect(await older.write("cards.setBody", { id: "a", body: "waits" }, "w1")).toMatchObject({ local: true });
    f.board.schema = OTHER_SCHEMA;
    back();
    await until(() => expect(older.messages.some(({ t }) => t === "holder-yielded")).toBe(true), 8_000);
    f.disk.files.release();
    f.hold(newer, testHolder(f.sqlite3, f.disk, f.server, undefined, next));
    await until(() => expect(f.board.ran).toEqual(["w1"]), 8_000);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["waits (moved)"]);
  });

  it("aren't taken to have the next build's code because their holder opened a replica of its version", async () => {
    f.board.schema = OTHER_SCHEMA;
    f.server.add(new FakeObject("list", "l", []));
    const older = f.tab();
    f.hold(older, holderBefore(runner));
    older.open({ ...boardSpec("l"), kind: "list" });
    await until(() => expect(older.state()?.holder).toBe(true));
    const newer = f.tab();
    newer.send({ t: "holder-wait", waits: true });
    newer.open(nextSpec);
    await until(() => expect(newer.status(nextSpec)?.phase).toBe("current"));
    // The hub learns whose code it is as its own page opens a board.
    older.open();
    await until(() => expect(older.messages.some(({ t }) => t === "holder-yielded")).toBe(true), 8_000);
  });
});

describe("a holder", () => {
  it("lists the writes that wait in a replica it can't open, and leaves the file to be opened", async () => {
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, runner);
    const args = { person: PERSON, object: boardSpec("home"), mode: "saved", adopt: true, ownCode: true };
    const opened = await holder.open(args);
    expect(opened.code).toBe(SCHEMA);
    for (const id of ["w1", "w2"]) await holder.write({ id: opened.id, write: { id, method: "cards.create", args: { id: crypto.randomUUID(), body: "waits" }, now: Date.now(), caller: { userId: PERSON } }, keep: true });
    await holder.close();
    f.disk.files.release();
    const other = testHolder(f.sqlite3, f.disk, f.server, undefined, next);
    const asked = { person: PERSON, object: { kind: "board", name: "home" }, mode: "saved" };
    expect(await other.writesSaved(asked)).toEqual(["w1", "w2"]);
    expect(await other.writesSaved({ ...asked, object: { kind: "board", name: "never opened" } })).toEqual([]);
    const both = await Promise.all([other.writesSaved(asked), other.open({ ...args, object: nextSpec })]);
    expect([both[0], both[1].writes.map(({ id }) => id)]).toEqual([["w1", "w2"], ["w1", "w2"]]);
    await other.close();
  });

  it("doesn't open a replica of another version than its device code's, and leaves its file alone", async () => {
    const args = (schemaVersion) => ({ person: PERSON, object: boardSpec("home", schemaVersion), mode: "saved", adopt: true, ownCode: true });
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, runner);
    const opened = await holder.open(args(SCHEMA));
    await holder.write({ id: opened.id, write: { id: "w1", method: "cards.create", args: { id: crypto.randomUUID(), body: "waits" }, now: Date.now(), caller: { userId: PERSON } }, keep: true });
    expect(await holder.open(args(OTHER_SCHEMA))).toEqual({ otherCode: SCHEMA });
    // The write is there for the code that has the replica next.
    expect((await holder.open(args(SCHEMA))).writes.map(({ id }) => id)).toEqual(["w1"]);
    await holder.close();
  });

  it("opens a replica of another version without its code for a hub of 0.3.0-beta.1, and sends no write of another", async () => {
    const args = (schemaVersion, writes) => ({ person: PERSON, object: boardSpec("home", schemaVersion), mode: "saved", adopt: true, writes });
    const write = (schemaVersion) => ({ id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now(), caller: { userId: PERSON }, schemaVersion });
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, next);
    // Its own waits, with no effect: the older build sends it as it is.
    const opened = await holder.open(args(SCHEMA, [write(SCHEMA)]));
    expect(opened.writes).toMatchObject([{ id: "w1", args: { body: "waits" }, schemaVersion: SCHEMA }]);
    await expect(holder.open(args(SCHEMA, [write("1.00000000000000cc")]))).rejects.toThrow("another schema version");
    await holder.close();
  });
});
