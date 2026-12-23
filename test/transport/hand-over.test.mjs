import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ReplicaHolder, ReplicaStore, HOLDER_IMMEDIATE_OPS, SCHEMA_RETRY_MS, serveRpc, startDeviceSync } from "../../src/browser/index.ts";
import { HOLDER_LOCK, LOCATION, runner, tabApp } from "../support/transport/app.mjs";
import { OTHER_SCHEMA } from "../support/replicas.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { boardSpec, PERSON, testHub, TestTab, tokenFor, until } from "../support/transport/test-hub.mjs";

// After a deploy, tabs of two builds are open, each build with its own hub,
// and one tab holds the replicas for its own build alone. The build whose page
// was opened last gets them, once no write waits in the other's hub.
// test/browser/two-builds.mjs has the same in real browsers.

const f = hubFixture();
const add = (tab, body) => tab.write("cards.create", { id: randomUUID(), body });
const yielded = (tab) => tab.messages.filter((message) => message.t === "holder-yielded").map((message) => message.generation);

/** A tab whose replica is current and which holds as `label`. */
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
    // The other tab hears it too: it waits for the lock, and steps behind the asking build's.
    for (const each of [tab, other]) await until(() => expect(yielded(each)).toEqual(["one"]));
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

  /** Another build's hub on the same files, with a tab that holds them; `close` frees them. */
  async function otherHub() {
    const hub = testHub(f.server);
    const tab = new TestTab(hub, PERSON);
    const holder = f.holder();
    const channel = tab.hold(holder);
    f.ports.push(tab.port, channel.port1, channel.port2);
    tab.open();
    await f.current(tab);
    const close = async () => {
      hub.close();
      await holder.close();
    };
    return { tab, close };
  }

  for (const how of ["holder-yield", "holder-release"])
    it(`takes up what another build's hub saved when it gets the replicas back (${how})`, async () => {
      const before = f.holder();
      const tab = await holding("one", before);
      tab.send({ t: how, generation: "one" });
      await until(() => expect(tab.state().holder).toBe(false));
      await before.close();
      const other = await otherHub();
      f.board.holdMutations = true;
      const id = randomUUID();
      expect((await other.tab.write("cards.create", { id, body: "left waiting" })).local).toBe(true);
      await other.close();
      f.board.held.splice(0);
      f.board.holdMutations = false;

      f.hold(tab);
      await until(() => expect(f.board.cards.has(id)).toBe(true));
      await until(async () => expect((await tab.inspect()).writes).toEqual([]));
      expect((await tab.query("cards.mine")).value.map((card) => card.body)).toContain("left waiting");
    });

  it("tells a write's tab that it ran while there is no holder, and that it was refused once a replica has recorded it", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    f.board.holdMutations = true;
    const [kept, refused] = [randomUUID(), randomUUID()];
    await tab.write("cards.create", { id: kept, body: "kept" }, "write-kept");
    await tab.write("cards.setBody", { id: "a", body: "refused" }, "write-refused");
    await until(() => expect(f.board.held).toHaveLength(2));
    // The holding tab closes, and another build's tab gets the lock: this hub has no holder for long.
    tab.send({ t: "holder-release", generation: "one" });
    await until(() => expect(tab.state().holder).toBe(false));
    await before.close();
    f.board.cards.delete("a");
    f.board.release();
    await until(() => expect(tab.settled("write-kept")).toMatchObject({ outcome: "confirmed" }));
    // The file still has it: told now and the browser closed, the next visit would send it again.
    expect(tab.writes().pending).toBe(1);
    expect(tab.settled("write-refused")).toBeUndefined();

    f.hold(tab);
    await until(() => expect(tab.settled("write-refused")).toMatchObject({ outcome: "refused" }));
    await until(async () => expect((await tab.inspect()).writes).toEqual([]));
    await until(() => expect(tab.writes().pending).toBe(0));
    expect(f.board.cards.has(kept)).toBe(true);
    expect(tab.late() ?? []).toEqual([]);
    expect(f.muts().filter((message) => message.id === "write-refused")).toHaveLength(1);
  });

  it("keeps a refusal that comes while there is no holder for the other tabs, when the write's tab has closed", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    const other = f.tab();
    other.open();
    await f.current(other);
    f.board.holdMutations = true;
    await other.write("cards.setBody", { id: "a", body: "refused" }, "write-refused");
    await until(() => expect(f.board.held).toHaveLength(1));
    tab.send({ t: "holder-release", generation: "one" });
    await until(() => expect(tab.state().holder).toBe(false));
    await before.close();
    other.send({ t: "bye" });
    await until(() => expect(tab.state().tabs).toBe(1));
    f.board.cards.delete("a");
    f.board.release();
    f.hold(tab);
    await until(() => expect(tab.late()).toMatchObject([{ id: "write-refused", outcome: "refused" }]));
    expect((await tab.inspect()).writes).toEqual([]);
  });

  it("sends a write made offline once the network is back, though it has no holder", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    const back = f.drop();
    const id = randomUUID();
    await tab.write("cards.create", { id, body: "made offline" }, "write-offline");
    tab.send({ t: "holder-release", generation: "one" });
    await until(() => expect(tab.state().holder).toBe(false));
    await before.close();
    back();
    await until(() => expect(tab.settled("write-offline")).toMatchObject({ outcome: "confirmed" }));
    expect(f.board.cards.has(id)).toBe(true);
    expect(tab.status().phase).toBe("waiting");
  });

  it("sends a write refused in that moment again on the next visit when no tab was told", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    f.board.holdMutations = true;
    await tab.write("cards.setBody", { id: "a", body: "refused" }, "write-refused");
    await until(() => expect(f.board.held).toHaveLength(1));
    tab.send({ t: "holder-release", generation: "one" });
    await until(() => expect(tab.state().holder).toBe(false));
    await before.close();
    f.board.refuse.add("cards.setBody");
    f.board.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.hub.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tab.settled("write-refused")?.outcome).not.toBe("refused");

    // The browser starts again: refused once more, and now it is told, as an earlier visit's.
    f.restart();
    const next = f.tab();
    f.hold(next);
    next.open();
    await until(() => expect(next.late()).toMatchObject([{ id: "write-refused", outcome: "refused" }]));
    expect(f.board.ran).toEqual([]);
  });

  describe("whose saved writes are too old to send once a replica opens", () => {
    /** A write made offline that went out while the hub had no holder: the replica still lists it as never sent. */
    async function sentWithoutHolder(method, args) {
      f.restart({ app: { savedWrites: { maxAgeMs: -1 } } });
      const before = f.holder();
      const tab = await holding("one", before);
      const back = f.drop();
      // The hub knows of the drop: nothing goes out before the holder has gone.
      await until(() => expect(tab.status().phase).toBe("retrying"));
      expect(await tab.write(method, args, "write-out")).toMatchObject({ local: true });
      tab.send({ t: "holder-release", generation: "one" });
      await until(() => expect(tab.state().holder).toBe(false));
      await before.close();
      return { tab, back };
    }
    async function opened(tab) {
      f.hold(tab);
      await until(async () => expect((await tab.inspect()).writes).toEqual([]));
      await f.current(tab);
    }

    it("doesn't say that one its tab heard was confirmed has expired", async () => {
      const { tab, back } = await sentWithoutHolder("cards.create", { id: randomUUID(), body: "ran" });
      back();
      await until(() => expect(tab.settled("write-out")).toMatchObject({ outcome: "confirmed" }));
      await opened(tab);
      expect([tab.late() ?? [], f.asked()]).toEqual([[], []]);
    });

    it("doesn't tell again of one its tab heard was refused", async () => {
      const { tab, back } = await sentWithoutHolder("cards.setBody", { id: "a", body: "refused" });
      f.board.cards.delete("a");
      back();
      await until(() => expect(f.muts()).toHaveLength(1));
      await opened(tab);
      await until(() => expect(tab.settled("write-out")).toMatchObject({ outcome: "refused" }));
      expect(tab.late() ?? []).toEqual([]);
    });

    it("asks the object about one that went out and wasn't answered", async () => {
      const { tab, back } = await sentWithoutHolder("cards.create", { id: randomUUID(), body: "ran" });
      f.board.holdMutations = true;
      back();
      await until(() => expect(f.board.held).toHaveLength(1));
      fakeClock();
      f.board.broadcast({ t: "error", error: { code: "too_large" } });
      await until(() => expect(tab.settled("write-out")).toMatchObject({ outcome: "kept" }));
      // It ran, and its answer never came.
      f.board.held = [];
      f.board.mutations.set("write-out", null);
      f.hold(tab);
      await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS + 5_000);
      await untilRetried(() => expect(f.asked()).toEqual(["write-out"]));
      await f.current(tab);
      expect(tab.late() ?? []).toEqual([]);
    });
  });

  it("without a holder too, sends nothing to an object of another schema, and asks for the reload", async () => {
    const before = f.holder();
    const tab = await holding("one", before);
    f.drop();
    await tab.write("cards.create", { id: randomUUID(), body: "made offline" }, "write-offline");
    tab.send({ t: "holder-release", generation: "one" });
    await until(() => expect(tab.state().holder).toBe(false));
    await before.close();
    f.board.schema = OTHER_SCHEMA;
    f.server.add(f.board);
    await until(() => expect(tab.messages.some((message) => message.t === "reload")).toBe(true));
    expect([f.muts(), tab.settled("write-offline")?.outcome]).toEqual([[], "kept"]);
  });

  it("restarted, sends nothing before it has opened the replica, whose saved writes are older", async () => {
    const holder = f.holder();
    const tab = await holding("one", holder);
    const back = f.drop();
    const id = randomUUID();
    await tab.write("cards.create", { id, body: "first" }, "write-create");
    const edit = { id: "write-edit", method: "cards.setBody", args: { id, body: "second" } };
    const { now } = await tab.write(edit.method, edit.args, edit.id);
    // The hub crashes. The tab that made the card has closed; the one that edited it comes back before the holding tab.
    f.hub = testHub(f.server, { locks: f.locks });
    back();
    const again = f.tab();
    again.open();
    again.send({ t: "resend", object: { kind: "board", name: "home" }, write: { ...edit, now } });
    again.send({ t: "wake" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(f.muts()).toEqual([]);
    f.hold(again, holder);
    await until(() => expect(again.settled("write-edit")).toMatchObject({ outcome: "confirmed" }));
    expect(f.muts().map((message) => message.id)).toEqual(["write-create", "write-edit"]);
  });

  describe("with a holder in memory between two that save (the files were busy)", () => {
    const memoryHolder = () =>
      new ReplicaHolder({
        openStore: () => ReplicaStore.open({ mode: "memory", sqlite3: f.sqlite3 }, { location: LOCATION, loadSqlite: async () => f.sqlite3, unusedMs: 1e12 }),
        fetch: f.server.fetch,
        loadRunner: async () => runner,
      });
    /** `tab` holds in memory for as long as `during` runs, then on the files again. */
    async function throughMemory(tab, during = async () => undefined) {
      const memory = memoryHolder();
      const channel = tab.hold(memory, "in memory");
      f.ports.push(channel.port1, channel.port2);
      await until(() => expect(tab.status()?.phase).toBe("current"));
      await during();
      tab.send({ t: "holder-release", generation: "in memory" });
      await until(() => expect(tab.state().holder).toBe(false));
      await memory.close();
      f.hold(tab);
      await until(() => expect(tab.status()?.phase).toBe("current"));
      await until(async () => expect((await tab.inspect()).writes).toEqual([]));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    for (const when of ["before", "during"])
      it(`doesn't take up a write refused ${when} it`, async () => {
        const saved = f.holder();
        const tab = await holding("one", saved);
        f.board.holdMutations = true;
        await tab.write("cards.setBody", { id: "a", body: "refused" }, "write-refused");
        await until(() => expect(f.board.held).toHaveLength(1));
        tab.send({ t: "holder-release", generation: "one" });
        await until(() => expect(tab.state().holder).toBe(false));
        await saved.close();
        f.board.cards.delete("a");
        const refuse = async () => {
          f.board.release();
          // Before it there is no replica to record it: the one in memory hears of it first.
          if (when === "during") await until(() => expect(tab.settled("write-refused")).toMatchObject({ outcome: "refused" }));
        };
        if (when === "before") await refuse();
        await throughMemory(tab, when === "during" ? refuse : undefined);
        expect(tab.settled("write-refused")).toMatchObject({ outcome: "refused" });
        expect(tab.late() ?? []).toEqual([]);
        expect(f.muts()).toHaveLength(1);
      });

    it("tells the others of a write refused after its tab closed, while there was no holder", async () => {
      const memory = memoryHolder();
      const other = f.tab();
      const channel = other.hold(memory, "in memory");
      f.ports.push(channel.port1, channel.port2);
      other.open();
      await f.current(other);
      const maker = f.tab();
      maker.open();
      await f.current(maker);
      f.board.holdMutations = true;
      await maker.write("cards.setBody", { id: "a", body: "refused" }, "write-refused");
      await until(() => expect(f.board.held).toHaveLength(1));
      other.send({ t: "holder-release", generation: "in memory" });
      await until(() => expect(other.state().holder).toBe(false));
      await memory.close();
      maker.send({ t: "bye" });
      f.board.refuse.add("cards.setBody");
      f.board.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.hold(other);
      await until(() => expect(other.late()).toMatchObject([{ id: "write-refused", outcome: "refused" }]));
    });

    it("doesn't take up a write its tab sends another way", async () => {
      const saved = f.holder();
      const handlers = saved.handlers.bind(saved);
      let ran = false;
      saved.handlers = () => {
        const all = handlers();
        // It runs and is saved, and the holder goes before it answers.
        const write = async (args, event) => {
          await all.write(args, event);
          ran = true;
          return new Promise(() => undefined);
        };
        return { ...all, write };
      };
      const tab = await holding("one", saved);
      const write = tab.write("cards.create", { id: randomUUID(), body: "sent another way" }, "write-gone");
      await until(() => expect(ran).toBe(true));
      tab.send({ t: "holder-release", generation: "one" });
      expect(await write).toEqual({ local: false, reason: "not-ready" });
      await saved.close();
      await throughMemory(tab);
      expect(f.muts()).toEqual([]);
    });
  });

  /** A holder whose calls wait while it is frozen. */
  function freezable() {
    const holder = f.holder();
    const handlers = holder.handlers.bind(holder);
    let gate = null;
    let thaw = () => undefined;
    holder.handlers = () =>
      Object.fromEntries(
        Object.entries(handlers()).map(([op, run]) => [
          op,
          async (args, event) => {
            await gate;
            return run(args, event);
          },
        ]),
      );
    const freeze = () => {
      gate = new Promise((resolve) => (thaw = resolve));
    };
    return { holder, freeze, thaw: () => thaw() };
  }

  it("waits for a write a stalled holder still runs, and undoes it, so no other hub sends it too", async () => {
    f.restart({ stallMs: 50 });
    const { holder, freeze, thaw } = freezable();
    const tab = await holding("one", holder);
    freeze();
    const write = tab.write("cards.create", { id: randomUUID(), body: "late" }, "write-late");
    tab.send({ t: "holder-yield", generation: "one" });
    // The tab sends it another way.
    expect(await write).toEqual({ local: false, reason: "unavailable" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(yielded(tab)).toEqual([]);
    thaw();
    await until(() => expect(yielded(tab)).toEqual(["one"]));
    await holder.close();
    const other = await otherHub();
    expect((await other.tab.inspect()).writes).toEqual([]);
    expect([f.muts(), other.tab.late() ?? []]).toEqual([[], []]);
    await other.close();
  });

  it("undoes such a write again when the replica fails at it the first time", async () => {
    f.restart({ stallMs: 50 });
    const { holder, freeze, thaw } = freezable();
    const drain = holder.drain.bind(holder);
    let failures = 1;
    holder.drain = (args) => {
      if (args.items.some((item) => item.t === "refused") && failures-- > 0) throw new Error("disk I/O error");
      return drain(args);
    };
    const tab = await holding("one", holder);
    freeze();
    const write = tab.write("cards.create", { id: randomUUID(), body: "late" }, "write-late");
    expect(await write).toEqual({ local: false, reason: "unavailable" });
    thaw();
    // The object never hears of this write, so nothing else would take its row away.
    await until(() => expect(failures).toBeLessThan(1));
    await until(async () => expect((await tab.inspect()).writes).toEqual([]), 3_000);
    expect(f.muts()).toEqual([]);
  });

  it("restarted, opens the replica to forget what its tabs send another way before it lets go", async () => {
    const holder = f.holder();
    const tab = await holding("one", holder);
    const back = f.drop();
    expect((await tab.write("cards.create", { id: randomUUID(), body: "sent another way" }, "write-forgotten")).local).toBe(true);
    // The hub crashes with the write saved; its tab got no answer.
    f.hub = testHub(f.server, { locks: f.locks });
    back();
    const again = f.tab();
    again.open();
    again.send({ t: "forget", object: { kind: "board", name: "home" }, ids: ["write-forgotten"] });
    const channel = again.hold(holder, "one");
    f.ports.push(channel.port1, channel.port2);
    again.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(yielded(again)).toEqual(["one"]));
    await holder.close();
    const other = await otherHub();
    expect((await other.tab.inspect()).writes).toEqual([]);
    expect(f.muts()).toEqual([]);
    await other.close();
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

  /** One that takes `ms` to start. */
  const slowWorker = (ms) => {
    const worker = sqliteWorker();
    const post = worker.postMessage.bind(worker);
    return {
      postMessage: (message, transfer) => void (message.op === "hello" ? setTimeout(post, ms, message) : post(message, transfer)),
      addEventListener: () => undefined,
      terminate: () => undefined,
      set onmessage(listener) {
        worker.onmessage = listener;
      },
    };
  };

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
    const open = (hub, openedAt, worker = sqliteWorker) => {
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
            sqliteWorker: worker,
          },
        },
        tabApp(() => null),
      );
      syncs.push(sync);
      return { sync, replica: sync.open({ ...boardSpec(), instant: ["cards.create"] }) };
    };
    const close = async () => {
      await Promise.all(syncs.map((sync) => sync.stop()));
      for (const hub of hubs) hub.close();
    };
    return { locks, build, open, close };
  }
  const ready = (...tabs) =>
    until(() => {
      for (const { sync, replica } of tabs) expect([sync.state.status, replica.status.phase]).toEqual(["ready", "current"]);
    });
  const waiting = (...tabs) => until(() => tabs.forEach(({ sync }) => expect([sync.state.status, sync.state.holding]).toEqual(["waiting", false])));

  it("gives the replicas to the page opened last, past the other build's waiting tabs, and never back to an earlier page", async () => {
    const { build, open, close } = scene();
    const older = build();
    const a1 = open(older, 1_000);
    await ready(a1);
    const a2 = open(older, 2_000);
    await ready(a1, a2);
    // The lock's queue has a2 before b1: a2 steps behind rather than take the replicas in between.
    let passedThrough = false;
    a2.sync.subscribe((state) => (passedThrough ||= state.holding));
    const newer = build();
    const b1 = open(newer, 3_000);
    await ready(b1);
    expect(b1.sync.state.holding).toBe(true);
    await waiting(a1, a2);
    expect(passedThrough).toBe(false);
    expect(await a1.replica.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });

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

  it("passes the replicas among the newer build's tabs, also to one opened after the older tab stepped behind", async () => {
    const { build, open, close } = scene();
    const a = open(build(), 1_000);
    await ready(a);
    const newer = build();
    const b1 = open(newer, 2_000);
    await ready(b1);
    await waiting(a);
    const b2 = open(newer, 3_000);
    await ready(b2);
    let passedThrough = false;
    a.sync.subscribe((state) => (passedThrough ||= state.holding));
    await b1.sync.stop();
    await until(() => expect(b2.sync.state.holding).toBe(true));
    await waiting(a);
    expect(passedThrough).toBe(false);
    await close();
  });

  it("keeps the replicas in the older build while one of its tabs has a write waiting, though the holding tab closes", async () => {
    const { build, open, close } = scene();
    const older = build();
    const a1 = open(older, 1_000);
    await ready(a1);
    const a2 = open(older, 2_000);
    await ready(a2);
    f.board.holdMutations = true;
    const id = randomUUID();
    const write = await a2.replica.write("cards.create", { id, body: "unanswered" });
    const b = open(build(), 3_000);
    await waiting(b);
    await a1.sync.stop();
    await until(() => expect(a2.sync.state.holding).toBe(true));
    await waiting(b);
    f.board.release();
    expect(await write.settled).toEqual({ outcome: "confirmed" });
    await ready(b);
    await waiting(a2);
    expect(f.board.cards.has(id)).toBe(true);
    await close();
  });

  it("keeps the replicas with a tab whose worker is starting while a write of its own waits offline", async () => {
    const { build, open, close } = scene();
    const older = build();
    const a1 = open(older, 1_000);
    await ready(a1);
    const a2 = open(older, 2_000, () => slowWorker(900));
    await ready(a2);
    const back = f.drop();
    const id = randomUUID();
    const write = await a2.replica.write("cards.create", { id, body: "offline" });
    await a1.sync.stop();
    // a2 has the lock and its hub no holder yet: b announces itself, then asks.
    const b = open(build(), 3_000);
    await until(() => expect(a2.sync.state.holding).toBe(true));
    await waiting(b);
    back();
    expect(await write.settled).toEqual({ outcome: "confirmed" });
    await until(() => expect(b.sync.state.holding).toBe(true));
    await close();
  });

  it("doesn't ask again when the asking tab's SQLite worker can't start", async () => {
    const { build, open, close } = scene();
    const a = open(build(), 1_000);
    await ready(a);
    let letGo = 0;
    let held = true;
    a.sync.subscribe(({ holding: now }) => {
      if (held && !now) letGo++;
      held = now;
    });
    const starts = vi.fn(() => {
      throw new Error("404");
    });
    const b = open(build(), 2_000, starts);
    // Three of a waiting tab's asks fit in here.
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect([letGo, starts.mock.calls.length]).toEqual([1, 1]);
    await ready(a);
    await waiting(b);
    await close();
  });

  it("ends the person's session in both builds when they sign out in the one without the replicas", async () => {
    const { build, open, close } = scene();
    const a = open(build(), 1_000);
    await ready(a);
    const b = open(build(), 2_000);
    await ready(b);
    await waiting(a);
    await a.sync.signOut();
    await until(() => expect(b.sync.state).toMatchObject({ status: "ended", ended: "signed-out" }));
    expect((await b.replica.query("cards.mine", {})).local).toBe(false);
    await until(() => expect(f.disk.disk.size).toBe(0));
    await close();
  });

  it("returns the replicas when the newer build's tab closes", async () => {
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
    expect(await b.replica.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    closeOld();
    await ready(b);
    channel.close();
    await close();
  });
});
