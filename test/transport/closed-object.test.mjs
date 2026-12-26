import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { tabsScene } from "../support/transport/tabs.mjs";
import { BOARD, until } from "../support/transport/test-hub.mjs";
import { next } from "../support/transport/two-schemas.mjs";

// A page writes, moves on to another object, and the shared worker ends and
// starts again: whole tabs with the replicas, on one worker after another.

const f = hubFixture();

/** Tabs of one shared worker, which `restarts`: the one that ends says nothing more. While `mute`, it answers no call. */
async function scene() {
  const { build, open, close } = tabsScene(f);
  f.server.add(new FakeObject(BOARD.kind, "other", []));
  const worker = {
    hub: build(),
    mute: false,
    connect(port) {
      const { hub } = worker;
      const post = port.postMessage.bind(port);
      port.postMessage = (message, transfer) => {
        if (worker.hub === hub && !(worker.mute && message.t === "answer")) post(message, transfer);
      };
      hub.connect(port);
    },
    restarts() {
      const { hub } = worker;
      worker.hub = build();
      worker.mute = false;
      hub.close();
    },
  };
  const tab = open(worker, 1_000, { boards: ["other"] });
  const current = (replica) => until(() => expect(replica.status.phase).toBe("current"), 5_000);
  await current(tab.replica);
  const home = tab.board();
  await current(home);
  return { worker, tab, home, open, close, current };
}

describe("a page that closed an object before the shared worker started again", () => {
  it("has its write sent, though no page has the object open", async () => {
    const { worker, home, close } = await scene();
    const back = f.drop();
    const id = randomUUID();
    const write = await home.write("cards.create", { id, body: "written, then closed" });
    expect(write.local).toBe(true);
    home.close();
    back();
    worker.restarts();
    await until(() => expect(f.board.ran).toEqual([write.id]), 5_000);
    // Its tab gave it back as one that waits.
    expect(await write.settled).toEqual({ outcome: "kept" });
    await close();
  });

  it("has its write brought over by the code of another version that has the object open", async () => {
    const { worker, home, open, close } = await scene();
    const back = f.drop();
    const write = await home.write("cards.setBody", { id: "a", body: "mine" });
    expect(write.local).toBe(true);
    home.close();
    worker.restarts();
    const newer = open(worker, 2_000, { code: next });
    f.board.schema = next.schemaVersion;
    back();
    await until(() => expect(newer.replica.status.phase).toBe("current"), 5_000);
    await until(() => expect(f.board.ran).toEqual([write.id]), 5_000);
    expect(f.muts().map(({ args }) => args.body)).toEqual(["mine (moved)"]);
    await close();
  });

  it("has a write that it got no answer to forgotten as it opens the object again, since it went another way", async () => {
    const { worker, tab, home, close, current } = await scene();
    const back = f.drop();
    worker.mute = true;
    const asked = home.write("cards.create", { id: randomUUID(), body: "sent another way" });
    // The replica saves it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    home.close();
    back();
    worker.restarts();
    expect(await asked).toEqual({ local: false, reason: "unavailable" });
    await until(() => expect(tab.sync.state.status).toBe("ready"), 5_000);
    const again = tab.board();
    await current(again);
    await until(async () => expect((await again.inspect()).writes).toEqual([]));
    expect(f.muts()).toEqual([]);
    await close();
  });
});
