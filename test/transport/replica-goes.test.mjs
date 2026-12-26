import { describe, expect, it } from "vitest";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { FAKE_COLUMNS } from "../support/transport/fake-object.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, PERSON, QueuedLocks, tabSync, testHub, until } from "../support/transport/test-hub.mjs";

// What a tab shows of a replica that goes, stops or is opened anew: by another
// tab, after another build had it, or by a hub that took the place of one that died.

const f = hubFixture();
const bodies = (answer) => answer?.value?.map(({ body }) => body);
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/** A watching tab beside a tab that holds as `label`. */
async function watching() {
  const holder = f.holder();
  const holding = f.tab();
  const channel = holding.hold(holder, "one");
  f.ports.push(channel.port1, channel.port2);
  const sync = tabSync(f.hub, f.ports);
  const replica = sync.open({ ...boardSpec(), instant: runner.instant });
  await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
  const answers = [];
  replica.watch("cards.mine", {}, (answer) => answers.push(answer));
  await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car"]));
  return { holder, holding, sync, replica, answers };
}

describe("a watched query in a tab whose replica went", () => {
  it("hears that the replica can't answer once another build has it", async () => {
    const { holding, sync, replica, answers } = await watching();
    holding.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    f.board.commit({ upsert: [["a", PERSON, "someone else changed this", 0]] });
    await pause(1_100);
    expect(await replica.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    const last = answers.at(-1);
    await sync.stop();
    expect(last).toEqual({ local: false, reason: "not-ready" });
  });

  for (const [how, schema] of [["asks for a reload", "9.00000000000000ff"], ["is of another schema", "2.00000000000000bb"]])
    it(`hears it once the object ${how}`, async () => {
      const { sync, replica, answers } = await watching();
      f.board.schema = schema;
      f.server.openSockets(f.board)[0].connection.close(1006, "deploy");
      await until(() => expect(["reload", "schema-mismatch"]).toContain(replica.status.phase));
      await pause(300);
      expect((await replica.query("cards.mine", {})).local).toBe(false);
      const last = answers.at(-1);
      await sync.stop();
      expect(last.local).toBe(false);
    });
});

describe("a hand-over", () => {
  it("that is over in a moment gives a watched query no answer but the replica's", async () => {
    const { holder, holding, sync, answers } = await watching();
    holding.send({ t: "bye" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    await holder.close();
    f.hold(f.tab());
    await until(() => expect(sync.state.status).toBe("ready"));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car", "cat"]));
    await pause(1_100);
    await sync.stop();
    expect(answers.filter(({ local }) => local).map(bodies)).toEqual([["house", "car"], ["house", "car", "cat"]]);
    expect(answers.slice(0, 2).every(({ local }) => local)).toBe(true);
  });

  it("tells the tabs of the build that let go what others change", async () => {
    const { holding, sync, replica } = await watching();
    holding.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    const heard = [];
    replica.onChange((change) => heard.push(change));
    f.board.commit({ upsert: [["a", PERSON, "someone else changed this", 0]] });
    await until(() => expect(heard).toEqual([{ tables: [], version: null, notice: ["cards"] }]));
    await sync.stop();
  });
});

describe("a hand-over while the device is offline", () => {
  /** The holder closes with the network gone, and this tab's build has another. */
  async function offline(use) {
    f.restart({ online: () => false });
    const holder = f.holder();
    const first = f.tab();
    f.hold(first, holder);
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    // One commit heard live: what is saved trails it.
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(replica.status.version).toBe(2));
    const seen = await use(replica);
    f.drop();
    await until(() => expect(replica.status.phase).not.toBe("current"));
    first.send({ t: "bye" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    await holder.close();
    f.hold(f.tab());
    await until(() => expect(sync.state.status).toBe("ready"));
    await until(async () => expect((await replica.query("cards.mine", {})).local).toBe(true));
    return { sync, replica, seen };
  }

  it("shows an instant write in a query that was watched before it", async () => {
    const { sync, replica, seen } = await offline(async (replica) => {
      const answers = [];
      replica.watch("cards.mine", {}, (answer) => answers.push(answer));
      await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car", "cat"]));
      return answers;
    });
    const written = await replica.write("cards.setBody", { id: "a", body: "written offline" });
    expect(written.local && "value" in written).toBe(true);
    await pause(1_000);
    const asked = bodies(await replica.query("cards.mine", {}));
    const shown = bodies(seen.at(-1));
    void sync.stop();
    expect(asked).toEqual(["written offline", "car", "cat"]);
    expect(shown).toEqual(asked);
  });

  it("feeds an instant write to a store that was fed before it", async () => {
    const { sync, replica, seen } = await offline(async (replica) => {
      const fed = [];
      replica.feedRows((rows) => fed.push(rows)).want("cards");
      await until(() => expect(fed).toHaveLength(1));
      return fed;
    });
    await replica.write("cards.setBody", { id: "a", body: "written offline" });
    await pause(1_000);
    void sync.stop();
    expect(JSON.stringify(seen)).toContain("written offline");
  });
});

describe("a holder that goes before it says that a snapshot in pages came", () => {
  /** The snapshot lacks card b, deleted since: the next holder's catch-up has nothing left to change. */
  async function scene() {
    const { holder, holding, sync, replica, answers } = await watching();
    const fed = [];
    replica.feedRows((rows) => fed.push(rows)).want("cards");
    await until(() => expect(fed).toHaveLength(1));
    const { snapshot } = holder;
    const came = new Promise((resolve) => {
      holder.snapshot = async (args) => {
        await snapshot.call(holder, args);
        resolve();
        return new Promise(() => undefined);
      };
    });
    f.board.role = "reader";
    const lines = [
      { t: "start", schema: f.board.label, version: 1, life: "first" },
      { t: "rows", table: "cards", columns: FAKE_COLUMNS, ids: ["a"], rows: [["a", PERSON, "house", 0]] },
      { t: "end", version: 2 },
    ];
    f.server.snapshotAnswers.push(new Response(`[${lines.map((line) => `${JSON.stringify(line)}\n`).join(",")}]`, { headers: { "content-type": "application/json" } }));
    f.server.openSockets(f.board)[0].connection.send({ t: "snapshot", path: f.board.snapshotPath, schema: f.board.label, n: f.syncs().at(-1).n });
    await came;
    f.board.commit({ remove: ["b"] });
    holding.send({ t: "bye" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    await holder.close();
    f.hold(f.tab());
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 2 }));
    await pause(300);
    const last = { answer: answers.at(-1), fed: fed.at(-1) };
    await sync.stop();
    return last;
  }

  it("leaves no watched query and no feed behind the replica", async () => {
    const { answer, fed } = await scene();
    expect(bodies(answer)).toEqual(["house"]);
    expect(fed.tables.cards.rows.map(([id]) => id)).toEqual(["a"]);
  });
});

describe("a hub that dies while a snapshot is on its way", () => {
  it("leaves no watched query behind the replica the next hub opened, whose rows the snapshot isn't told to have changed", async () => {
    const real = new QueuedLocks();
    const id = crypto.randomUUID();
    void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
    f.restart({ locks: real });
    const holder = f.holder();
    f.hold(f.tab(PERSON, { id }), holder);
    const sync = tabSync(() => f.hub, f.ports, { locks: real });
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    const answers = [];
    replica.watch("cards.mine", {}, (answer) => answers.push(answer));
    await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car"]));
    let answer;
    f.server.snapshotAnswers.push(new Promise((resolve) => (answer = resolve)));
    const { fetches } = f.server;
    f.server.openSockets(f.board)[0].connection.send({ t: "snapshot", path: f.board.snapshotPath, schema: f.board.label, n: f.syncs().at(-1).n });
    await until(() => expect(f.server.fetches).toBe(fetches + 1));
    // The tab that holds the replicas goes on, and the next hub's socket takes its time.
    f.server.objects.delete(f.board.path);
    for (const port of f.ports.splice(0)) port.close();
    f.restart({ locks: real });
    const next = crypto.randomUUID();
    void real.request(`${TAB_LOCK_PREFIX}${next}`, () => new Promise(() => undefined));
    f.hold(f.tab(PERSON, { id: next }), holder);
    await until(() => expect(sync.state.status).toBe("ready"), 6_000);
    await until(async () => expect(bodies(await replica.query("cards.mine", {}))).toEqual(["house", "car"]), 6_000);
    f.board.commit({ remove: ["b"] });
    answer(Response.json(f.board.snapshot(PERSON)));
    await pause(50);
    f.server.add(f.board);
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 2 }), 6_000);
    await pause(300);
    const last = answers.at(-1);
    await sync.stop();
    expect(bodies(last)).toEqual(["house"]);
  });
});

describe("a hub that dies while the replica waits for rows", () => {
  it("leaves a replica that the next hub can read before it has reached the object", async () => {
    const real = new QueuedLocks();
    const living = () => {
      const id = crypto.randomUUID();
      void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
      return f.tab(PERSON, { id });
    };
    f.restart({ locks: real });
    const holder = f.holder();
    const before = living();
    f.hold(before, holder);
    before.open();
    await f.current(before);
    // The object lists a card that the replica lacks, and its row stays out.
    const receive = f.board.receive.bind(f.board);
    f.board.receive = (connection, message) => message.t === "rows" || receive(connection, message);
    f.board.cards.set("c", ["c", PERSON, "cat", 0]);
    f.board.version = 2;
    f.board.sendVisible();
    await until(async () => expect(await before.query("cards.mine")).toEqual({ local: false, reason: "not-ready" }));
    // The tab that holds the replicas goes on, and the next hub gets no socket.
    f.server.objects.delete(f.board.path);
    for (const port of f.ports.splice(0)) port.close();
    f.restart({ locks: real, app: { catchUpUrl: () => null } });
    const next = living();
    f.hold(next, holder);
    next.open();
    await until(async () => expect(bodies(await next.query("cards.mine"))).toEqual(["house", "car"]));
    expect(next.status()).toMatchObject({ version: 1 });
  });
});

describe("a hub that dies between a commit and its notice", () => {
  /** The shared worker dies once the replica has saved the next commit, before a tab hears of it. */
  async function scene(use) {
    const real = new QueuedLocks();
    const living = () => {
      const id = crypto.randomUUID();
      void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
      return f.tab(PERSON, { id });
    };
    f.hub.close();
    f.hub = testHub(f.server, { locks: real });
    const holder = f.holder();
    let saved;
    const drained = new Promise((resolve) => (saved = resolve));
    let armed = false;
    const drain = holder.drain.bind(holder);
    holder.drain = async (args) => {
      const result = await drain(args);
      if (!armed) return result;
      saved();
      // The hub that asked is gone: it never reads this.
      return new Promise(() => undefined);
    };
    f.hold(living(), holder);
    const sync = tabSync(() => f.hub, f.ports, { locks: real });
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 1 }));
    const seen = await use(replica);
    armed = true;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await drained;
    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    await holder.close();
    f.disk.files.release();
    f.hub = testHub(f.server, { locks: real });
    f.hold(living());
    await until(() => expect(replica.status).toEqual({ phase: "current", version: 2 }), 6_000);
    await pause(300);
    return { sync, replica, seen };
  }

  it("leaves no watched query behind the replica", async () => {
    const { sync, replica, seen } = await scene(async (replica) => {
      const answers = [];
      replica.watch("cards.mine", {}, (answer) => answers.push(answer));
      await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car"]));
      return answers;
    });
    const now = bodies(await replica.query("cards.mine", {}));
    const shown = bodies(seen.at(-1));
    await sync.stop();
    expect(now).toEqual(["house", "car", "cat"]);
    expect(shown).toEqual(now);
  }, 15_000);

  it("leaves no feed behind the replica", async () => {
    const { sync, seen } = await scene(async (replica) => {
      const fed = [];
      replica.feedRows((rows) => fed.push(rows)).want("cards");
      await until(() => expect(fed).toHaveLength(1));
      return fed;
    });
    const rows = seen.flatMap(({ tables }) => tables.cards.rows.map((row) => row[0]));
    await sync.stop();
    expect(rows).toContain("c");
  }, 15_000);
});

describe("a hub that restarts", () => {
  it("doesn't leave a tab counting writes that are gone", async () => {
    // Memory replicas (a private window): the write lives in the hub and the holder alone.
    const real = new QueuedLocks();
    const living = (options) => {
      const id = crypto.randomUUID();
      void real.request(`${TAB_LOCK_PREFIX}${id}`, () => new Promise(() => undefined));
      return f.tab(PERSON, { id, ...options });
    };
    f.hub.close();
    f.hub = testHub(f.server, { locks: real });
    const hosting = living({ viewAs: true });
    f.hold(hosting);
    hosting.open();
    const sync = tabSync(() => f.hub, f.ports, { locks: real });
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(replica.status.phase).toBe("current"));
    f.board.holdMutations = true;
    expect((await hosting.write("cards.setBody", { id: "a", body: "x" })).local).toBe(true);
    await until(() => expect(sync.state.pendingWrites).toBe(1));
    const phases = [];
    replica.subscribe(({ phase }) => phases.push(phase));
    // That tab closes, and the shared worker with it.
    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    f.disk.files.release();
    f.hub = testHub(f.server, { locks: real });
    const next = living({ viewAs: true });
    f.hold(next);
    next.open();
    await until(() => expect([phases[0], phases.at(-1)]).toEqual(["waiting", "current"]), 6_000);
    await pause(300);
    const [told, waits] = [sync.state.pendingWrites, await replica.pendingWrites()];
    await sync.stop();
    expect(waits).toEqual([]);
    expect(told).toBe(0);
  }, 15_000);
});
