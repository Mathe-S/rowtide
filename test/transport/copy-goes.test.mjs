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
    expect(answers.filter(({ local }) => local).map(bodies)).toEqual([["house", "car"], ["house", "car", "cat"]]);
    expect(answers.slice(0, 2).every(({ local }) => local)).toBe(true);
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
