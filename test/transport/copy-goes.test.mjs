import { describe, expect, it } from "vitest";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, PERSON, QueuedLocks, tabSync, testHub, until } from "../support/transport/test-hub.mjs";

// What a tab shows of a copy that goes, stops or is opened anew: by another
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
  const copy = sync.open({ ...boardSpec(), instant: runner.instant });
  await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
  const answers = [];
  copy.watch("cards.mine", {}, (answer) => answers.push(answer));
  await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car"]));
  return { holder, holding, sync, copy, answers };
}

describe("a watched query in a tab whose copy went", () => {
  it("hears that the copy can't answer once another build has it", async () => {
    const { holding, sync, copy, answers } = await watching();
    holding.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    f.board.commit({ upsert: [["a", PERSON, "someone else changed this", 0]] });
    await pause(1_100);
    expect(await copy.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    const last = answers.at(-1);
    await sync.stop();
    expect(last).toEqual({ local: false, reason: "not-ready" });
  });

  for (const [how, schema] of [["asks for a reload", "9.00000000000000ff"], ["is of another schema", "2.00000000000000bb"]])
    it(`hears it once the object ${how}`, async () => {
      const { sync, copy, answers } = await watching();
      f.board.schema = schema;
      f.server.openSockets(f.board)[0].connection.close(1006, "deploy");
      await until(() => expect(["reload", "schema-mismatch"]).toContain(copy.status.phase));
      await pause(300);
      expect((await copy.query("cards.mine", {})).local).toBe(false);
      const last = answers.at(-1);
      await sync.stop();
      expect(last.local).toBe(false);
    });
});

describe("a hand-over", () => {
  it("that is over in a moment gives a watched query no answer but the copy's", async () => {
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
    expect(answers.every(({ local }) => local)).toBe(true);
  });

  it("tells the tabs of the build that let go what others change", async () => {
    const { holding, sync, copy } = await watching();
    holding.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    const heard = [];
    copy.onChange((change) => heard.push(change));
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
    const copy = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    // One commit heard live: what is saved trails it.
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(copy.status.version).toBe(2));
    const seen = await use(copy);
    f.drop();
    await until(() => expect(copy.status.phase).not.toBe("current"));
    first.send({ t: "bye" });
    await until(() => expect(sync.state.status).toBe("waiting"));
    await holder.close();
    f.hold(f.tab());
    await until(() => expect(sync.state.status).toBe("ready"));
    await until(async () => expect((await copy.query("cards.mine", {})).local).toBe(true));
    return { sync, copy, seen };
  }

  it("shows an instant write in a query that was watched before it", async () => {
    const { sync, copy, seen } = await offline(async (copy) => {
      const answers = [];
      copy.watch("cards.mine", {}, (answer) => answers.push(answer));
      await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car", "cat"]));
      return answers;
    });
    const written = await copy.write("cards.setBody", { id: "a", body: "written offline" });
    expect(written.local && "value" in written).toBe(true);
    await pause(1_000);
    const asked = bodies(await copy.query("cards.mine", {}));
    const shown = bodies(seen.at(-1));
    void sync.stop();
    expect(asked).toEqual(["written offline", "car", "cat"]);
    expect(shown).toEqual(asked);
  });
});

describe("a hub that dies between a commit and its notice", () => {
  /** The shared worker dies once the copy has saved the next commit, before a tab hears of it. */
  async function scene(use, { online = true } = {}) {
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
    const copy = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(copy.status).toEqual({ phase: "current", version: 1 }));
    const seen = await use(copy);
    armed = true;
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await drained;
    for (const port of f.ports.splice(0)) port.close();
    f.hub.close();
    await holder.close();
    f.disk.files.release();
    f.hub = testHub(f.server, { locks: real, ...(online ? {} : { online: () => false, openSocket: async () => Promise.reject(new Error("offline")) }) });
    f.hold(living());
    await until(async () => expect(bodies(await copy.query("cards.mine", {}))).toEqual(["house", "car", "cat"]), 6_000);
    await pause(1_300);
    return { sync, copy, seen };
  }

  for (const online of [true, false])
    it(`leaves no watched query behind the copy${online ? "" : " of an offline device"}`, async () => {
      const { sync, copy, seen } = await scene(async (copy) => {
        const answers = [];
        copy.watch("cards.mine", {}, (answer) => answers.push(answer));
        await until(() => expect(bodies(answers.at(-1))).toEqual(["house", "car"]));
        return answers;
      }, { online });
      const now = bodies(await copy.query("cards.mine", {}));
      const shown = bodies(seen.at(-1));
      await sync.stop();
      expect(now).toEqual(["house", "car", "cat"]);
      expect(shown).toEqual(now);
    }, 15_000);
});

describe("a hub that restarts", () => {
  it("doesn't leave a tab counting writes that are gone", async () => {
    // Memory copies (a private window): the write lives in the hub and the holder alone.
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
    const copy = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(copy.status.phase).toBe("current"));
    f.board.holdMutations = true;
    expect((await hosting.write("cards.setBody", { id: "a", body: "x" })).local).toBe(true);
    await until(() => expect(sync.state.pendingWrites).toBe(1));
    const phases = [];
    copy.subscribe(({ phase }) => phases.push(phase));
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
    const [told, waits] = [sync.state.pendingWrites, (await copy.inspect()).link.pending];
    await sync.stop();
    expect(waits).toEqual([]);
    expect(told).toBe(0);
  }, 15_000);
});
