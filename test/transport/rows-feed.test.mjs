import { describe, expect, it, vi } from "vitest";
import { feedRows } from "../../src/browser/rows-feed.ts";
import { scope } from "../../src/core/index.ts";
import { runnerInParts } from "../support/transport/app.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { uncaughtIn } from "../support/uncaught.mjs";
import { boardSpec, OTHER, PERSON, tabSync, testHolder, until } from "../support/transport/test-hub.mjs";

// Whole tables fed to a page (`ReplicaHandle.feedRows`), and what a tab says of itself (`DeviceSync.inspect`), over a real hub and holder.

const f = hubFixture();
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

async function opened(holder = f.holder()) {
  f.hold(f.tab(), holder);
  const sync = tabSync(f.hub, f.ports);
  const replica = sync.open(boardSpec());
  await until(() => expect(replica.status.phase).toBe("current"));
  return { sync, replica };
}
const idsOf = ({ rows, columns }) => rows.map((row) => row[columns.indexOf("id")]);

describe("a feed of whole tables", () => {
  it("gives every row, then only what changed, and nothing for what it doesn't want", async () => {
    const { sync, replica } = await opened();
    const fed = [];
    const feed = replica.feedRows((rows) => fed.push(rows));
    feed.want("cards");
    await until(() => expect(fed).toHaveLength(1));
    expect(fed[0]).toMatchObject({ version: 1, tables: { cards: { whole: true, key: ["id"], remove: [] } } });
    expect(idsOf(fed[0].tables.cards)).toEqual(["a", "b"]);
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]], remove: ["a"] });
    await until(() => expect(fed).toHaveLength(2));
    expect(fed[1]).toMatchObject({ version: 2, tables: { cards: { whole: false, remove: [["a"]] } } });
    expect(idsOf(fed[1].tables.cards)).toEqual(["c"]);
    feed.drop("cards");
    f.board.commit({ upsert: [["d", PERSON, "dog", 0]] });
    await settled();
    expect(fed).toHaveLength(2);
    // Wanted again, it starts over.
    feed.want("cards");
    await until(() => expect(fed).toHaveLength(3));
    expect(idsOf(fed[2].tables.cards)).toEqual(["b", "c", "d"]);
    feed.stop();
    f.board.commit({ remove: ["d"] });
    await settled();
    expect(fed).toHaveLength(3);
    await sync.stop();
  });

  it("says once why a table can't be read", async () => {
    const { sync, replica } = await opened();
    const fed = [];
    const feed = replica.feedRows(({ tables }) => fed.push(tables));
    feed.want("notes");
    await until(() => expect(fed).toEqual([{ notes: { reason: "unruled" } }]));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await settled();
    expect(fed).toHaveLength(1);
    await sync.stop();
  });

  it("asks again by itself after the disk failed a read, as a watched query does", async () => {
    const holder = f.holder();
    const failing = { rows: 0, query: 0 };
    for (const op of ["rows", "query"]) {
      const answer = holder[op].bind(holder);
      holder[op] = async (args) => {
        if (failing[op]-- > 0) throw new Error("disk I/O error");
        return answer(args);
      };
    }
    const { sync, replica } = await opened(holder);
    const [fed, answers] = [[], []];
    Object.assign(failing, { rows: 1, query: 1 });
    replica.feedRows((rows) => fed.push(rows)).want("cards");
    replica.watch("cards.mine", null, (answer) => answers.push(answer));
    await until(() => expect(answers).toEqual([{ local: false, reason: "unavailable" }]));
    expect(fed).toEqual([]);
    // Nobody writes, and no status changes.
    await vi.waitFor(() => expect([fed.length, answers.at(-1).local]).toEqual([1, true]), 5_000);
    await sync.stop();
  });

  it("begins with a whole table when the replica gets another holder", async () => {
    const first = f.tab();
    const held = f.hold(first);
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open(boardSpec());
    await until(() => expect(replica.status.phase).toBe("current"));
    const fed = [];
    replica.feedRows((rows) => fed.push(rows)).want("cards");
    await until(() => expect(fed).toHaveLength(1));
    await held.close();
    first.send({ t: "bye" });
    f.disk.files.release();
    f.hold(f.tab());
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(idsOf(fed.at(-1).tables.cards)).toContain("c"));
    // Whole from the new holder, before anything that changed since.
    expect(fed[1].tables.cards.whole).toBe(true);
    expect(fed.map(({ version }) => version)).toEqual(fed.map(({ version }) => version).toSorted((one, other) => one - other));
    await sync.stop();
  });

  it("gives a listener that threw the same rows again, and the other listeners theirs at once", async () => {
    const { sync, replica } = await opened();
    const [one, two] = [new Set(), new Set()];
    let fail = false;
    const take = (ids, { cards }) => cards.rows.forEach(([id]) => ids.add(id));
    replica
      .feedRows(({ tables }) => {
        if (fail) throw new Error("the page's own");
        take(one, tables);
      })
      .want("cards");
    replica.feedRows(({ tables }) => take(two, tables)).want("cards");
    await until(() => expect([one.size, two.size]).toEqual([2, 2]));
    const threw = await uncaughtIn(async () => {
      fail = true;
      f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
      await until(() => expect([...two]).toEqual(["a", "b", "c"]));
      await settled();
    });
    expect(new Set(threw)).toEqual(new Set(["the page's own"]));
    fail = false;
    // With no further change, too.
    await until(() => expect([...one].sort()).toEqual(["a", "b", "c"]));
    await sync.stop();
  });

  it("reads again when a change before the one it hears of never came, or came in another opening", async () => {
    let hear;
    let reads = 0;
    let point = { opening: 1, changes: 1 };
    const source = {
      read: async () => (reads++, { local: true, version: 1, point, tables: { cards: { whole: true, key: ["id"], columns: ["id"], rows: [], remove: [] } } }),
      onChange: (listener) => ((hear = listener), () => undefined),
      onStatus: () => () => undefined,
    };
    const readsAfter = async (opening, changes) => {
      const before = reads;
      point = { opening, changes };
      // Its own rows are as they were, as far as this one says.
      hear(["notes", "cards"], { point, tables: { cards: null } });
      await settled();
      return reads - before;
    };
    feedRows(source, () => undefined).want("cards");
    await settled();
    expect(await readsAfter(1, 2)).toBe(0);
    expect(await readsAfter(1, 3)).toBe(0);
    expect(await readsAfter(1, 5)).toBe(1);
    expect(await readsAfter(1, 6)).toBe(0);
    expect(await readsAfter(2, 1)).toBe(1);
  });

  it("tries a read that failed again", async () => {
    const holder = f.holder();
    const { sync, replica } = await opened(holder);
    const fed = [];
    const read = vi.spyOn(holder, "rows").mockRejectedValueOnce(new Error("disk I/O error"));
    replica.feedRows((rows) => fed.push(rows)).want("cards");
    await until(() => expect(fed.map(({ tables }) => idsOf(tables.cards))).toEqual([["a", "b"]]));
    expect(read).toHaveBeenCalledTimes(2);
    await sync.stop();
  });

  it("waits for a part it needs", async () => {
    f.board.parts = true;
    const { sync, replica } = await opened(testHolder(f.sqlite3, f.disk, f.server, undefined, runnerInParts));
    const fed = [];
    const mine = replica.holdScope(scope("owner", PERSON));
    const other = "nothing holds this one";
    replica.feedRows(({ tables }) => fed.push(tables)).want("cards", [other]);
    replica.feedRows(({ tables }) => fed.push(tables)).want("cards", sync.inspect().replicas[0].uses.map(({ key }) => key));
    await until(() => expect(mine.state.ready).toBe(true));
    await until(() => expect(fed.length).toBeGreaterThan(0));
    await settled();
    expect(fed.filter(({ cards }) => "rows" in cards)).toHaveLength(1);
    await sync.stop();
  });
});

describe("what a tab says of itself", () => {
  it("counts each watched query's runs against the changes it heard of, and says who holds what", async () => {
    const { sync, replica } = await opened();
    const stop = replica.watch("cards.get", { id: "a" }, () => undefined);
    replica.watch("cards.withNotes", {}, () => undefined);
    const about = () => sync.inspect().replicas[0];
    await until(() => expect(about().queries.map(({ runs }) => runs)).toEqual([1, 1]));
    for (const body of ["cat", "dog"]) f.board.commit({ upsert: [["c", PERSON, body, 0]] });
    await until(() => expect(replica.status.version).toBe(3));
    await settled();
    expect(about().queries).toEqual([
      { method: "cards.get", args: { id: "a" }, runs: 1, changes: 2, ms: expect.any(Number), tables: ["cards"], reason: null },
      { method: "cards.withNotes", args: {}, runs: 1, changes: 2, ms: expect.any(Number), tables: [], reason: "unruled" },
    ]);
    stop();
    expect(about().queries.map(({ method }) => method)).toEqual(["cards.withNotes"]);
    expect(sync.inspect()).toMatchObject({ tabs: 2, sharedWorker: true, replicas: [{ key: replica.key, status: { phase: "current" }, uses: [] }] });

    const found = await about().inspect();
    expect(found.bytes).toBeGreaterThan(4096);
    expect(found.link.caughtUp).toMatchObject({ by: "snapshot", ms: expect.any(Number) });
    expect(Math.abs(Date.now() - found.link.caughtUp.at)).toBeLessThan(60_000);
    replica.close();
    expect(sync.inspect().replicas).toEqual([]);
    await sync.stop();
  });

  it("reads a table's rows when asked, in parts as well", async () => {
    const { sync } = await opened();
    const [about] = sync.inspect().replicas;
    expect(idsOf(await about.rows("cards"))).toEqual(["a", "b"]);
    expect(await about.rows("notes")).toEqual({ reason: "unruled" });
    await sync.stop();
  });

  it("reads the parts that are here, of a table sent in parts", async () => {
    f.board.parts = true;
    f.board.commit({ upsert: [["o", OTHER, "not here", 0]] });
    const { sync, replica } = await opened(testHolder(f.sqlite3, f.disk, f.server, undefined, runnerInParts));
    const [about] = sync.inspect().replicas;
    expect(await about.rows("cards")).toEqual({ reason: "unscoped" });
    const mine = replica.holdScope(scope("owner", PERSON));
    await until(() => expect(mine.state.ready).toBe(true));
    expect(idsOf(await about.rows("cards"))).toEqual(["a", "b"]);
    await sync.stop();
  });

  it("times a catch-up after a drop, by its changes", async () => {
    const { sync, replica } = await opened();
    const back = f.drop();
    await until(() => expect(replica.status.phase).toBe("retrying"));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    back();
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 2 }), 5_000);
    expect((await sync.inspect().replicas[0].inspect()).link.caughtUp.by).toBe("changes");
    await sync.stop();
  });
});
