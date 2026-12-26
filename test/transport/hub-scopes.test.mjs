import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SCOPE_SIZE, scope, scopeKey } from "../../src/core/index.ts";
import { runnerInParts, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, OTHER, PERSON, QueuedLocks, tabSync, testHolder, testHub, until } from "../support/transport/test-hub.mjs";

// An object that sends its cards in parts (by owner), and tabs that use some of them.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["b", OTHER, "car", 0],
]);
const part = (owner) => scope("owner", owner);
const MINE = scopeKey(part(PERSON));
const BENS = scopeKey(part(OTHER));
const MINUTE = 60_000;

const holder = () => testHolder(f.sqlite3, f.disk, f.server, undefined, runnerInParts);
const use = (tab, ...used) => tab.send({ t: "scopes", object: BOARD, used });
const scopesOf = (tab) => tab.messages.filter(({ t }) => t === "scopes").at(-1);
const held = (tab) => scopesOf(tab)?.held ?? [];
/** The parts the object was asked for, or to let go of, in order. */
const asked = (t = "follow") => f.board.received.filter(({ message }) => message.t === t).flatMap(({ message }) => (t === "follow" ? [message.args] : message.scopes.map(({ args }) => args)));
const ids = async (tab, of) => (await tab.query("cards.get", { id: of === PERSON ? "a" : "b", of })).value?.id;

/** A tab holding the replica, current, that uses these parts. */
async function using(...used) {
  const tab = f.tab();
  tab.held = holder();
  f.hold(tab, tab.held);
  tab.open();
  if (used.length) use(tab, ...used);
  await f.current(tab);
  await until(() => expect(held(tab).toSorted()).toEqual(used.toSorted()));
  return tab;
}

beforeEach(() => {
  f.board.parts = true;
});

describe("a part in use", () => {
  it("is fetched once however many tabs use it, and only then are its queries and writes local", async () => {
    f.board.holdParts = true;
    const one = f.tab();
    f.hold(one, holder());
    one.open();
    use(one, MINE);
    await f.current(one);
    await until(() => expect(f.board.received.some(({ message }) => message.t === "follow")).toBe(true));
    expect(await one.query("cards.mine")).toEqual({ local: false, reason: "not-held" });
    expect(await one.write("cards.setBody", { id: "a", body: "home" })).toMatchObject({ local: false, reason: "not-held" });
    f.board.holdParts = false;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(held(one)).toEqual([MINE]));
    const before = asked().length;

    expect(await one.query("cards.mine")).toMatchObject({ local: true, value: [{ id: "a", body: "house" }] });
    expect(await one.write("cards.setBody", { id: "a", body: "home" })).toMatchObject({ local: true });
    // One that doesn't say what it needs isn't answered from half the rows.
    expect(await one.query("cards.count")).toEqual({ local: false, reason: "unscoped" });

    const two = f.tab();
    two.open();
    use(two, MINE);
    await until(() => expect(held(two)).toEqual([MINE]));
    expect(asked()).toHaveLength(before);
  });

  it("hears of changes to its rows and of no others", async () => {
    const tab = await using(MINE);
    f.board.commit({ upsert: [["c", PERSON, "cat", 0], ["d", OTHER, "dog", 0]] });
    await f.current(tab, 2);
    expect((await tab.inspect()).tables.cards).toBe(2);
    // To someone else: it leaves the part.
    f.board.commit({ upsert: [["c", OTHER, "cat", 0]] });
    await until(async () => expect((await tab.query("cards.mine")).value).toEqual([{ id: "a", body: "house" }]));
  });

  it("is refused by the object, which each tab hears once, and asked for again when it is used anew", async () => {
    const wrong = scopeKey(scope("owner", 7));
    const long = scopeKey(part("x".repeat(MAX_SCOPE_SIZE)));
    const tab = f.tab();
    f.hold(tab, holder());
    tab.open();
    use(tab, wrong, long, MINE);
    await until(() => {
      expect(held(tab)).toEqual([MINE]);
      expect(new Map(scopesOf(tab).refused)).toEqual(new Map([[wrong, "invalid_args"], [long, "invalid_args"]]));
    });
    // One too long for a message never went out.
    expect(asked().toSorted()).toEqual([7, PERSON]);
    expect(tab.status()).toMatchObject({ phase: "current" });
    use(tab, MINE);
    use(tab, wrong, MINE);
    await until(() => expect(asked().filter((args) => args === 7)).toHaveLength(2));
  });

  it("is fetched on a socket that brought a snapshot for an earlier sync after the last one had gone out", async () => {
    const tab = await using();
    const { n } = f.syncs().at(-1);
    f.server.openSockets(f.board)[0].connection.send({ t: "snapshot", path: f.board.snapshotPath, schema: f.board.label, n: n - 1 });
    f.board.commit({ upsert: [["a", PERSON, "home", 0]] });
    await f.current(tab);
    use(tab, MINE);
    await until(() => expect(held(tab)).toEqual([MINE]));
    expect(f.board.sockets).toBe(1);
  });
});

describe("a part no longer used", () => {
  it("stays, and is there at once for the next visit, also offline", async () => {
    const tab = await using(MINE, BENS);
    use(tab, MINE);
    expect(await ids(tab, OTHER)).toBe("b");
    f.hub.close();
    f.disk.files.release();
    f.restart();
    f.server.objects.delete(f.board.path);
    const later = f.tab();
    f.hold(later, holder());
    later.open();
    use(later, BENS);
    await until(() => expect(held(later).toSorted()).toEqual([MINE, BENS].toSorted()));
    expect(await ids(later, OTHER)).toBe("b");
    expect(asked()).toHaveLength(2);
  });

  it("goes with its rows once its time is over, and one in use, or that a waiting write needs, stays", async () => {
    fakeClock();
    f.restart({ app: { scopeMs: 10 * MINUTE } });
    const tab = await using(MINE, BENS);
    f.board.holdMutations = true;
    expect(await tab.write("cards.setBody", { id: "a", body: "home" })).toMatchObject({ local: true });
    use(tab);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(asked("unfollow")).toEqual([]);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await untilRetried(() => expect(held(tab)).toEqual([MINE]));
    expect(await tab.query("cards.get", { id: "b", of: OTHER })).toEqual({ local: false, reason: "not-held" });
    expect((await tab.inspect()).tables.cards).toBe(1);
    f.board.release();
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    await untilRetried(() => expect(held(tab)).toEqual([]));
    expect(asked("unfollow")).toEqual([OTHER, PERSON]);
  });

  it("makes room when the device holds as many as it may, and one in use never does", async () => {
    const names = Array.from({ length: 100 }, (_, at) => scopeKey(part(`p${at}`)));
    const tab = await using(...names);
    use(tab, ...names.slice(1), MINE);
    await until(() => expect(held(tab)).toContain(MINE));
    expect(asked("unfollow")).toEqual(["p0"]);
    use(tab, ...names.slice(1), MINE, BENS);
    await until(() => expect(new Map(scopesOf(tab).refused).get(BENS)).toBe("too_large"));
    // One goes, and there is room after all.
    use(tab, ...names.slice(2), MINE, BENS);
    await until(() => expect(held(tab)).toContain(BENS));
    expect(scopesOf(tab).refused).toEqual([]);
  });
});

describe("a replica's parts", () => {
  it("go in its next sync, and what changed in them meanwhile comes back", async () => {
    fakeClock();
    const tab = await using(MINE);
    const back = f.drop();
    f.board.commit({ upsert: [["c", PERSON, "cat", 0], ["d", OTHER, "dog", 0]] });
    back();
    await untilRetried(() => expect(tab.status()).toEqual({ phase: "current", version: 2 }));
    expect(f.syncs().at(-1).scopes).toEqual([part(PERSON)]);
    expect(asked()).toEqual([PERSON]);
    expect((await tab.query("cards.mine")).value.map(({ id }) => id)).toEqual(["a", "c"]);
  });

  it("are asked for again after a snapshot", async () => {
    fakeClock();
    const tab = await using(MINE);
    const back = f.drop();
    f.board.role = "editor";
    back();
    await untilRetried(() => expect(asked()).toEqual([PERSON, PERSON]));
    await untilRetried(() => expect(held(tab)).toEqual([MINE]));
    expect(await ids(tab, PERSON)).toBe("a");
  });
});

describe("the tab API", () => {
  it("counts the uses of a part, says when it is ready, and runs its watches then", async () => {
    f.hold(f.tab(), holder());
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    const answers = [];
    replica.watch("cards.mine", {}, (answer) => answers.push(answer));
    await until(() => expect(answers.at(-1)).toEqual({ local: false, reason: "not-held" }));

    const states = [];
    const first = replica.holdScope(part(PERSON));
    first.subscribe((state) => states.push(state));
    expect(first.state).toEqual({ ready: false, refused: null });
    expect(first.state).toBe(first.state);
    const second = replica.holdScope(part(PERSON));
    await until(() => expect(states).toEqual([{ ready: true, refused: null }]));
    expect(second.state.ready).toBe(true);
    await until(() => expect(answers.at(-1)).toMatchObject({ local: true, value: [{ id: "a", body: "house" }] }));

    const wrong = replica.holdScope(scope("owner", 7));
    await until(() => expect(wrong.state).toEqual({ ready: false, refused: "invalid_args" }));

    // Let go twice by one, it is still used by the other.
    first.release();
    first.release();
    expect(second.state.ready).toBe(true);
    await sync.stop();
  });

  it("tells the next shared worker what is in use, when one crashes", async () => {
    const real = new QueuedLocks();
    const start = () => testHub(f.server, { locks: real });
    const living = () => {
      const id = crypto.randomUUID();
      void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
      return f.tab(PERSON, { id });
    };
    f.hub.close();
    f.hub = start();
    f.hold(living(), holder());
    const sync = tabSync(() => f.hub, f.ports, { locks: real });
    const replica = sync.open(boardSpec());
    f.board.holdParts = true;
    const use = replica.holdScope(part(PERSON));
    await until(() => expect(asked()).toEqual([PERSON]));

    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    f.disk.files.release();
    const waiting = replica.query("cards.mine", {});
    f.hub = start();
    await waiting;
    f.hold(living(), holder());
    f.board.holdParts = false;
    await until(() => expect(use.state).toEqual({ ready: true, refused: null }));
    await sync.stop();
  });
});
