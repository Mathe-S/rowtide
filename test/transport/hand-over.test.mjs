import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HOLDER_IMMEDIATE_OPS, serveRpc, startDeviceSync } from "../../src/browser/index.ts";
import { HOLDER_LOCK, tabApp } from "../support/transport/app.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, PERSON, testHub, TestTab, tokenFor, until } from "../support/transport/test-hub.mjs";

// After a deploy, tabs of two builds are open, each build with its own hub,
// and one tab holds the copies for its own build alone. The build whose page
// was opened last gets them, once no write waits in the other's hub.
// test/browser/two-builds.mjs has the same in real browsers.

const f = hubFixture();
const add = (tab, body) => tab.write("cards.create", { id: randomUUID(), body });
const yielded = (tab) => tab.messages.filter((message) => message.t === "holder-yielded").map((message) => message.generation);

/** A tab whose copy is current and which holds as `label`. */
async function holding(label, holder = f.holder()) {
  const tab = f.tab();
  const channel = tab.hold(holder, label);
  f.ports.push(channel.port1, channel.port2);
  tab.open();
  await f.current(tab);
  return tab;
}

describe("a hub asked to let its holder go", () => {
  it("does at once when no write waits: its tabs hear there is no holder, and reads and writes aren't local", async () => {
    const tab = await holding("one");
    const other = f.tab();
    other.open();
    await f.current(other);
    tab.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(yielded(tab)).toEqual(["one"]));
    expect(yielded(other)).toEqual([]);
    for (const each of [tab, other]) {
      await until(() => expect(each.state().holder).toBe(false));
      expect(each.status().phase).toBe("waiting");
      expect(await each.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
      expect(await add(each, "late")).toEqual({ local: false, reason: "not-ready" });
    }
  });

  it("keeps it while a write waits for the object, and lets go once the write's tab has heard", async () => {
    const tab = await holding("one");
    f.board.holdMutations = true;
    expect((await add(tab, "waits")).local).toBe(true);
    tab.send({ t: "holder-yield", generation: "one" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(yielded(tab)).toEqual([]);
    expect(tab.state().holder).toBe(true);
    // Nothing else changes for the person meanwhile.
    expect((await add(tab, "waits too")).local).toBe(true);
    f.board.holdMutations = false;
    f.board.release();
    await until(() => expect(yielded(tab)).toEqual(["one"]));
    const order = tab.messages.map((message) => message.t).filter((t) => t === "settled" || t === "holder-yielded");
    expect(order).toEqual(["settled", "settled", "holder-yielded"]);
  });

  it("lets go only for the tab that holds, and frees a tab that holds for no one", async () => {
    const tab = await holding("one");
    const other = f.tab();
    other.send({ t: "holder-yield", generation: "one" });
    tab.send({ t: "holder-yield", generation: "an earlier one" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([yielded(tab), yielded(other), tab.state().holder]).toEqual([[], [], true]);
    tab.send({ t: "holder-release", generation: "one" });
    tab.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(yielded(tab)).toEqual(["one"]));
  });

  it("takes up what the other build's hub saved when it gets the copies back", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    tab.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(yielded(tab)).toEqual(["one"]));
    await before.close();

    // The other build's hub, on the same files: it closes with a write unanswered.
    const newer = testHub(f.server);
    const theirs = new TestTab(newer, PERSON);
    const holder = f.holder();
    const channel = theirs.hold(holder);
    f.ports.push(theirs.port, channel.port1, channel.port2);
    theirs.open();
    await f.current(theirs);
    f.board.holdMutations = true;
    const id = randomUUID();
    expect((await theirs.write("cards.create", { id, body: "left waiting" })).local).toBe(true);
    newer.close();
    await holder.close();
    f.board.held.splice(0);
    f.board.holdMutations = false;

    f.hold(tab);
    await until(() => expect(f.board.cards.has(id)).toBe(true));
    await until(async () => expect((await tab.inspect()).writes).toEqual([]));
    expect((await tab.query("cards.mine")).value.map((card) => card.body)).toContain("left waiting");
  });
});

/** Web Locks as the browser grants them, requests withdrawn by their signal included. */
class BrowserLocks {
  #queues = new Map();

  request = (name, optionsOrRun, given) => {
    const run = given ?? optionsOrRun;
    const signal = given ? optionsOrRun.signal : undefined;
    const queue = this.#queues.get(name) ?? [];
    this.#queues.set(name, queue);
    return new Promise((resolve, reject) => {
      const entry = { granted: false, start: () => void Promise.resolve().then(run).then(resolve, reject).finally(() => this.#next(name, entry)) };
      signal?.addEventListener("abort", () => {
        if (entry.granted) return;
        queue.splice(queue.indexOf(entry), 1);
        reject(new Error("aborted"));
      });
      queue.push(entry);
      this.#grant(name);
    });
  };

  #next(name, entry) {
    const queue = this.#queues.get(name);
    queue.splice(queue.indexOf(entry), 1);
    this.#grant(name);
  }

  #grant(name) {
    const [first] = this.#queues.get(name);
    if (!first || first.granted) return;
    first.granted = true;
    first.start();
  }
}

describe("tabs of two builds", () => {
  /** An SQLite worker as a tab starts it, on the fixture's files. */
  function sqliteWorker() {
    const holder = f.holder();
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    serveRpc(channel.port2, { hello: () => null, close: () => holder.close() }, (event) => {
      serveRpc(event.ports[0], holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
      f.ports.push(event.ports[0]);
    });
    return Object.assign(channel.port1, { terminate: () => undefined });
  }

  function scene() {
    vi.stubGlobal("Worker", class {});
    const locks = new BrowserLocks();
    const syncs = [];
    const hubs = [];
    const build = () => {
      const hub = testHub(f.server, { locks });
      hubs.push(hub);
      return hub;
    };
    /** A tab of `hub`'s build whose page was opened at `openedAt`, with the board open. */
    const open = (hub, openedAt) => {
      const sync = startDeviceSync(
        {
          person: PERSON,
          viewAs: false,
          getToken: async () => tokenFor(PERSON),
          openedAt,
          locks,
          afterFirstPaint: async () => undefined,
          workers: {
            sharedWorker: () => {
              const channel = new MessageChannel();
              f.ports.push(channel.port1, channel.port2);
              hub.connect(channel.port1);
              return { port: channel.port2 };
            },
            sqliteWorker,
          },
        },
        tabApp(() => null),
      );
      syncs.push(sync);
      return { sync, copy: sync.open(boardSpec()) };
    };
    const close = async () => {
      await Promise.all(syncs.map((sync) => sync.stop()));
      for (const hub of hubs) hub.close();
    };
    return { locks, build, open, close };
  }
  const ready = (...tabs) =>
    until(() => {
      for (const { sync, copy } of tabs) expect([sync.state.status, copy.status.phase]).toEqual(["ready", "current"]);
    });
  const waiting = (...tabs) => until(() => tabs.forEach(({ sync }) => expect([sync.state.status, sync.state.holding]).toEqual(["waiting", false])));

  it("gives the copies to the page opened last, past the other build's waiting tabs, and never back to an earlier page", async () => {
    const { build, open, close } = scene();
    const older = build();
    const a1 = open(older, 1_000);
    await ready(a1);
    const a2 = open(older, 2_000);
    await ready(a1, a2);
    // The lock's queue has a2 before b1: a2 steps behind rather than take the copies in between.
    let passedThrough = false;
    a2.sync.subscribe((state) => (passedThrough ||= state.holding));
    const newer = build();
    const b1 = open(newer, 3_000);
    await ready(b1);
    expect(b1.sync.state.holding).toBe(true);
    await waiting(a1, a2);
    expect(passedThrough).toBe(false);
    expect(await a1.copy.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });

    // A page opened before b1 that only now gets to wait: it asks, and b1 keeps them.
    const a0 = open(older, 500);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(b1.sync.state.holding).toBe(true);
    await waiting(a0, a1, a2);

    // A rollback: the older build's page is now the last opened, and its earlier tabs share its hub.
    const a3 = open(older, 4_000);
    await ready(a0, a1, a2, a3);
    await waiting(b1);
    await close();
  });

  it("returns the copies when the newer build's tab closes", async () => {
    const { build, open, close } = scene();
    const a = open(build(), 1_000);
    await ready(a);
    const b = open(build(), 2_000);
    await ready(b);
    await waiting(a);
    await b.sync.stop();
    await ready(a);
    expect(a.sync.state.holding).toBe(true);
    await close();
  });

  it("waits behind a build that doesn't answer, and asks again until its tab closes", async () => {
    const { locks, build, open, close } = scene();
    const asked = [];
    const channel = new BroadcastChannel(`${HOLDER_LOCK}:hand-over`);
    channel.onmessage = (event) => asked.push(event.data);
    let closeOld;
    void locks.request(HOLDER_LOCK, () => new Promise((resolve) => (closeOld = resolve)));
    const b = open(build(), 2_000);
    await until(() => expect(asked.length).toBeGreaterThan(1));
    expect(asked[0]).toEqual({ t: "hand-over", hub: expect.any(String), openedAt: 2_000 });
    await waiting(b);
    expect(await b.copy.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    closeOld();
    await ready(b);
    channel.close();
    await close();
  });
});
