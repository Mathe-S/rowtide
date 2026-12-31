import { describe, expect, it, vi } from "vitest";
import { DEFAULT_OFFLINE_MS, IDLE_CLOSE_MS, ReplicaWrites, SCHEMA_RETRY_MS } from "../../src/browser/index.ts";
import { OTHER_SCHEMA } from "../support/replicas.mjs";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { fakeClock, hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, HOUR, OTHER, PERSON, tabSync, testHolder, tokenFor, until } from "../support/transport/test-hub.mjs";

// How instant writes end for the people who made them, over a real holder:
// across a deploy with another schema, past the token's end, when the person or
// their access changes, and when an answer was lost.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["b", PERSON, "car", 0],
  ["c", PERSON, "cat", 0],
]);
const DAY = 24 * HOUR;
const setBody = (on, id, card, body) => on.write("cards.setBody", { id: card, body }, id);
const bodies = async (on) => Promise.all(["a", "b", "c"].map(async (id) => (await on.query("cards.get", { id })).value?.body ?? null));

/** The browser closes, and the next visit's tab holds; `spec` and `device` for one with other code, `delete` for one whose replicas are deleted no sooner. */
async function nextVisit({ deps = {}, device = runner, spec = boardSpec(), tab = {}, person = PERSON, delete: deletes = null } = {}) {
  f.hub.close();
  f.disk.files.release();
  f.restart(deps);
  const on = f.tab(person, tab);
  const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, device);
  if (deletes) holder.wipeReplica = () => deletes;
  f.hold(on, holder);
  on.open(spec);
  return on;
}
/** The socket's drop has reached the hub: what is written now surely isn't sent. */
async function offline(on) {
  const back = f.drop();
  await until(() => expect(on.status()?.phase).toBe("retrying"));
  return back;
}

describe("a deploy with another schema", () => {
  /** This build's device code: `cards.rename` is now `cards.setBody`, and what was written to card b means nothing any more. */
  const migrated = [];
  const next = {
    ...runner,
    schemaVersion: OTHER_SCHEMA,
    migrateWrite(write, from) {
      migrated.push([write.id, from]);
      return write.args.id === "b" ? null : { method: "cards.setBody", args: { ...write.args, body: `${write.args.body} (moved)` } };
    },
  };

  it("keeps the writes that wait, brings them over under their IDs, and says which one no longer fits", async () => {
    const before = await f.ready();
    // The first ran, and its answer was lost with the socket.
    f.board.loseNextReply = true;
    f.server.objects.delete(f.board.path);
    expect(await setBody(before, "w1", "a", "ran")).toMatchObject({ local: true });
    await until(() => expect(before.status()?.phase).toBe("retrying"));
    expect(await setBody(before, "w2", "b", "no longer fits")).toMatchObject({ local: true });
    expect(await setBody(before, "w3", "c", "waits")).toMatchObject({ local: true });
    // The deploy: the object has another schema and refuses this code.
    f.board.schema = OTHER_SCHEMA;
    f.server.add(f.board);
    await until(() => expect(before.messages.some((message) => message.t === "reload")).toBe(true), 8_000);
    // The tab reloads: nothing is lost, and it says so.
    expect(["w1", "w2", "w3"].map((id) => before.settled(id)?.outcome)).toEqual(["kept", "kept", "kept"]);

    migrated.length = 0;
    const on = await nextVisit({ device: next, spec: boardSpec("home", OTHER_SCHEMA) });
    await until(() => expect(f.board.ran).toEqual(["w1", "w3"]));
    await f.current(on);
    expect(migrated).toEqual(["w1", "w2", "w3"].map((id) => [id, { schemaVersion: "2.00000000000000aa", migrations: 2 }]));
    // One that had run is answered from its receipt, as it ran.
    await until(async () => expect(await bodies(on)).toEqual(["ran", "car", "waits (moved)"]));
    expect(on.late()).toMatchObject([{ id: "w2", method: "cards.setBody", outcome: "refused", error: { code: "too_old_schema" } }]);
    expect((await on.inspect()).link.pending).toEqual([]);
  }, 20_000);

  it("leaves the writes waiting while the code that brings them over fails", async () => {
    const before = await f.ready();
    await offline(before);
    await setBody(before, "w1", "a", "waits");
    f.board.schema = OTHER_SCHEMA;
    f.server.add(f.board);
    const spec = boardSpec("home", OTHER_SCHEMA);
    const broken = {
      ...runner,
      schemaVersion: OTHER_SCHEMA,
      migrateWrite() {
        throw new Error("a bug");
      },
    };
    const on = await nextVisit({ device: broken, spec });
    await until(() => expect(on.messages.some((message) => message.t === "problem" && message.message.includes("a bug"))).toBe(true));
    expect(f.muts()).toEqual([]);
    const fixed = await nextVisit({ device: next, spec });
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    await until(async () => expect((await bodies(fixed))[0]).toBe("waits (moved)"));
  });

  it("asks the object about one that no longer fits and may have been sent", async () => {
    const before = await f.ready();
    f.board.loseNextReply = true;
    f.server.objects.delete(f.board.path);
    await setBody(before, "w-ran", "b", "ran");
    await until(() => expect(before.status()?.phase).toBe("retrying"));
    f.server.add(f.board);
    f.board.schema = OTHER_SCHEMA;
    f.board.holdMutations = true;
    const on = await nextVisit({ device: next, spec: boardSpec("home", OTHER_SCHEMA) });
    await f.current(on);
    await until(() => expect(f.board.received.filter(({ message }) => message.t === "outcome")).toHaveLength(1));
    // It ran: the person made it, and it is there, in the next visit too.
    expect((await bodies(on))[1]).toBe("ran");
    expect(on.late()).toBeUndefined();
  });
});

describe("a replica that doesn't save its writes", () => {
  it("says which were never sent and which may have run when its tab must reload", async () => {
    const on = f.tab(PERSON, { viewAs: true });
    f.hold(on);
    on.open();
    await f.current(on);
    f.board.holdMutations = true;
    await setBody(on, "w-sent", "a", "sent");
    await until(() => expect(f.board.held).toHaveLength(1));
    await offline(on);
    await setBody(on, "w-waits", "b", "waits");
    f.board.schema = OTHER_SCHEMA;
    f.board.answerNextSync = { t: "reload" };
    f.server.add(f.board);
    await until(() => expect(on.settled("w-waits")).toBeDefined());
    expect(on.settled("w-sent")).toMatchObject({ outcome: "unknown", error: { code: "unavailable" } });
    expect(on.settled("w-waits")).toMatchObject({ outcome: "refused", error: { code: "unavailable" } });
  });
});

describe("offline past the token", () => {
  /** A tab whose token runs out in a minute and whose next ones fail to come. */
  async function pastToken(app) {
    let online = true;
    const token = () => {
      if (!online) throw new Error("offline");
      return tokenFor(PERSON, { exp: Math.floor((Date.now() + 60_000) / 1000) });
    };
    f.restart({ app });
    const on = f.tab(PERSON, { token });
    f.hold(on);
    on.open();
    await f.current(on);
    fakeClock();
    online = false;
    f.hub.online = false;
    const back = await offline(on);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    return {
      on,
      back: () => {
        online = true;
        back();
      },
    };
  }

  it("goes on for the same person, and sends the writes once there is a token", async () => {
    const { on, back } = await pastToken();
    expect(await setBody(on, "w1", "a", "written past the token")).toMatchObject({ local: true, value: { id: "a" } });
    expect((await bodies(on))[0]).toBe("written past the token");
    expect(f.muts()).toEqual([]);
    back();
    await until(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" });
    });
  });

  it("stops after the time the host allows", async () => {
    const { on } = await pastToken({ offlineMs: HOUR });
    expect(await setBody(on, "w1", "a", "too late")).toEqual({ local: false, reason: "not-ready" });
    expect(await on.query("cards.get", { id: "a" })).toEqual({ local: false, reason: "not-ready" });
  });

  it("runs what a closing tab left as the replica's person after that too, since the tab can't be told no", async () => {
    const { on } = await pastToken({ offlineMs: HOUR });
    const closing = f.tab(PERSON, {
      token: () => {
        throw new Error("offline");
      },
    });
    closing.open();
    await until(() => expect(closing.status()?.version).toBe(1));
    closing.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "left" } } });
    closing.send({ t: "bye" });
    await until(async () => expect((await on.inspect()).writes).toEqual(["w1"]));
  });

  it("goes on in a browser opened again without a connection, for as long", async () => {
    const { on: before } = await pastToken();
    await setBody(before, "w1", "a", "first visit");
    const noToken = {
      token: () => {
        throw new Error("offline");
      },
    };
    const on = await nextVisit({ tab: noToken });
    await until(async () => expect((await bodies(on))[0]).toBe("first visit"));
    expect(await setBody(on, "w2", "b", "second visit")).toMatchObject({ local: true });
    vi.setSystemTime(Date.now() + DEFAULT_OFFLINE_MS);
    const late = await nextVisit({ tab: noToken });
    await until(() => expect(late.status()?.version).toBe(1));
    expect(await setBody(late, "w3", "c", "a week later")).toEqual({ local: false, reason: "not-ready" });
  });

  it("never sends one person's writes as another who signs in, and tells who made them", async () => {
    const { on, back } = await pastToken();
    await setBody(on, "w1", "a", "ada's");
    // Ben signs in, in another tab of this browser.
    const ben = f.tab(OTHER);
    ben.open();
    back();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "refused", error: { code: "unauthenticated" } }));
    await until(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.server.openSockets(f.board).map(({ connection }) => connection.person)).toEqual([OTHER]);
    });
    expect([f.muts(), f.board.ran]).toEqual([[], []]);
  });

  it("tells a person whose access ended meanwhile that nothing was saved, and deletes the replica", async () => {
    const { on, back } = await pastToken();
    await setBody(on, "w1", "a", "one");
    await setBody(on, "w2", "b", "two");
    f.board.forbidden.add(PERSON);
    f.board.refuse.add("cards.setBody");
    back();
    await until(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(on.status()?.phase).toBe("forbidden");
    });
    // Told once the replica is gone. The object's own refusals, not a guess: they came right behind its answer to `sync`.
    for (const id of ["w1", "w2"]) await until(() => expect(on.settled(id)).toMatchObject({ outcome: "refused", error: { code: "forbidden" } }));
    await until(() => expect(f.disk.disk.size).toBe(0));
  });

  it("tells it in a later visit too, where no tab waits for them", async () => {
    const before = await f.ready();
    await offline(before);
    await setBody(before, "w1", "a", "one");
    f.board.forbidden.add(PERSON);
    f.board.refuse.add("cards.setBody");
    f.server.add(f.board);
    const on = await nextVisit();
    await until(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    on.send({ t: "late-clear", object: { kind: "board", name: "home" }, ids: ["w1"] });
    await until(() => expect(on.late()).toEqual([]));
  });

  it("tells that one was refused only once the replica is gone, which could still send it", async () => {
    const before = await f.ready();
    await offline(before);
    await setBody(before, "w1", "a", "one");
    f.board.forbidden.add(PERSON);
    f.server.add(f.board);
    let deleted;
    const on = await nextVisit({ delete: new Promise((resolve) => (deleted = resolve)) });
    await until(() => expect(on.status()?.phase).toBe("forbidden"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(on.late() ?? []).toEqual([]);
    // The browser closes before it is, and the person gets access again.
    f.board.forbidden.clear();
    const again = await nextVisit();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
    expect(again.late() ?? []).toEqual([]);
    deleted();
  });

  it("says that one may have been saved where no replica could be deleted", async () => {
    const holding = await f.ready();
    const on = f.tab();
    on.open();
    await f.current(on);
    const closing = f.tab();
    closing.open();
    await f.current(closing);
    const back = await offline(on);
    await setBody(closing, "w1", "a", "one");
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${closing.id}`);
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${holding.id}`);
    await until(() => expect(on.state()?.holder).toBe(false));
    f.board.forbidden.add(PERSON);
    back();
    await until(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "unknown", error: { code: "forbidden" } }]), 8_000);
    expect(f.disk.disk.size).toBe(1);
  });
});

describe("access that ends", () => {
  /** Two tabs with the board open; `leave()` closes the one that holds the replicas, and no other gets them. */
  async function withHolder() {
    const holding = await f.ready();
    const on = f.tab();
    on.open();
    await f.current(on);
    return {
      on,
      leave: async () => {
        await f.locks.letGo(`${TAB_LOCK_PREFIX}${holding.id}`);
        await until(() => expect(on.state()?.holder).toBe(false));
        f.disk.files.release();
      },
    };
  }

  it("asks the object about a write that the replica has as never sent: it may have gone out with no tab to save that", async () => {
    // The holder doesn't get to it, as in a frozen tab.
    const holder = f.holder();
    const handlers = holder.handlers.bind(holder);
    holder.handlers = () => ({ ...handlers(), markSent: () => new Promise(() => undefined) });
    f.restart({ stallMs: 20 });
    const before = f.tab();
    f.hold(before, holder);
    before.open();
    await f.current(before);
    const back = await offline(before);
    await setBody(before, "w1", "a", "one");
    await setBody(before, "w2", "b", "two");
    f.board.loseNextReply = true;
    back();
    await until(() => expect(f.board.ran).toContain("w1"));
    f.server.objects.delete(f.board.path);
    f.board.forbidden.add(PERSON);
    f.board.refuse.add("cards.setBody");
    f.board.mutations.delete("w2");
    f.server.add(f.board);
    const on = await nextVisit();
    await until(() => expect(on.status()?.phase).toBe("forbidden"));
    // The first ran, and there is nothing to tell. The second didn't.
    await until(() => expect(on.late()).toMatchObject([{ id: "w2", outcome: "refused", error: { code: "forbidden" } }]));
    expect(f.asked()).toEqual(["w1", "w2"]);
    expect(f.disk.disk.size).toBe(0);
  });

  it("asks on the socket that brought the word, not on the next one, though the replica is busy", async () => {
    const holder = f.holder();
    const drain = holder.drain.bind(holder);
    const receive = holder.receive.bind(holder);
    let go;
    const gate = new Promise((resolve) => (go = resolve));
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    f.board.holdMutations = true;
    await setBody(on, "w1", "a", "one");
    await until(() => expect(f.board.held).toHaveLength(1));
    const busy = new Promise((resolve) => {
      holder.receive = (args) => (resolve(), gate.then(() => receive(args)));
      holder.drain = (args) => (resolve(), gate.then(() => drain(args)));
    });
    f.board.commit({ upsert: [["b", PERSON, "two", 0]] });
    await busy;
    f.board.broadcast({ t: "error", error: { code: "forbidden" } });
    await until(() => expect(f.asked()).toEqual(["w1"]));
    const sockets = f.board.received.filter(({ message }) => message.t === "auth").length;
    f.drop()();
    await until(() => expect(f.board.received.filter(({ message }) => message.t === "auth")).toHaveLength(sockets + 1), 8_000);
    go();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "refused", error: { code: "forbidden" } }));
    expect(f.asked()).toEqual(["w1"]);
  });

  it("sends nothing once it has asked: a write could run after the object said that it hadn't", async () => {
    const holder = f.holder();
    const markSent = holder.markSent.bind(holder);
    let mark;
    const gate = new Promise((resolve) => (mark = resolve));
    const marking = new Promise((resolve) => {
      holder.markSent = (args) => (resolve(), gate.then(() => markSent(args)));
    });
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    back();
    await marking;
    const receive = f.board.receive.bind(f.board);
    const answered = new Promise((resolve) => {
      f.board.receive = (connection, message) => {
        if (message.t !== "outcome") return receive(connection, message);
        const ran = f.board.mutations.has(message.id);
        resolve(() => connection.send({ t: "outcome", id: message.id, ran }));
      };
    });
    f.board.broadcast({ t: "error", error: { code: "forbidden" } });
    const answer = await answered;
    mark();
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "refused", error: { code: "forbidden" } }));
    expect([f.muts(), f.board.ran]).toEqual([[], []]);
  });

  it("tells an open tab that its write was refused only once the replica is gone, which could still send it", async () => {
    let deleted;
    const holder = f.holder();
    const wipe = holder.wipeReplica.bind(holder);
    const asked = new Promise((resolve) => (deleted = resolve));
    holder.wipeReplica = (args) => asked.then(() => wipe(args));
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    f.board.forbidden.add(PERSON);
    back();
    await until(() => expect(on.status()?.phase).toBe("forbidden"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([on.settled("w1"), on.writes()]).toMatchObject([undefined, { pending: 1 }]);
    deleted();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "refused", error: { code: "forbidden" } }));
    expect([on.writes().pending, f.disk.disk.size]).toEqual([0, 0]);
  });

  it("doesn't call a write refused that a later visit may send, whatever the object said of it", async () => {
    const { on, leave } = await withHolder();
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    await leave();
    f.board.forbidden.add(PERSON);
    back();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "unknown", error: { code: "forbidden" } }));
    expect(f.disk.disk.size).toBe(1);
    // The browser closes, and the person gets access again.
    f.board.forbidden.clear();
    await nextVisit();
    await until(() => expect(f.board.ran).toEqual(["w1"]));
  });

  it("doesn't wait for a frozen tab to delete the replica", async () => {
    f.restart({ stallMs: 20 });
    const holder = f.holder();
    holder.wipeReplica = () => new Promise(() => undefined);
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    await f.current(on);
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    f.board.forbidden.add(PERSON);
    back();
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "unknown", error: { code: "forbidden" } }));
  });

  it("sends none of them when the object is opened anew in the same browser", async () => {
    const { on, leave } = await withHolder();
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    await leave();
    f.board.forbidden.add(PERSON);
    back();
    await until(() => expect(on.settled("w1")).toBeDefined());
    f.board.forbidden.clear();
    on.close();
    const again = f.tab();
    f.hold(again);
    again.open();
    await f.current(again);
    expect([f.muts(), await again.waiting(), (await again.query("cards.get", { id: "a" })).value.body]).toEqual([[], [], "house"]);
  });
});

describe("the list of waiting writes", () => {
  it("shows what waits, from this visit and the last, and takes back what was never sent", async () => {
    const before = await f.ready();
    await offline(before);
    await setBody(before, "w1", "a", "first");
    const on = await nextVisit();
    await until(async () => expect((await on.waiting()).map(({ id, sent }) => [id, sent])).toEqual([["w1", false]]));
    await until(() => expect(on.status()?.version).toBe(1));
    await setBody(on, "w2", "b", "second");
    expect(await on.waiting()).toMatchObject([
      { id: "w1", method: "cards.setBody", args: { id: "a", body: "first" }, sent: false },
      { id: "w2", method: "cards.setBody", args: { id: "b", body: "second" }, sent: false },
    ]);
    expect([await on.cancel("w1"), await on.cancel("w2"), await on.cancel("w2")]).toEqual([true, true, false]);
    expect(on.settled("w2")).toMatchObject({ outcome: "refused", error: { code: "cancelled" } });
    await until(async () => expect(await bodies(on)).toEqual(["house", "car", "cat"]));
    f.server.add(f.board);
    await f.current(on);
    expect([await on.waiting(), f.muts()]).toEqual([[], []]);
  });

  it("doesn't say a write was taken back while the replica still has it", async () => {
    const on = await f.ready();
    await offline(on);
    await setBody(on, "w1", "a", "first");
    // The disk refuses: the write goes on.
    const failing = vi.spyOn(ReplicaWrites.prototype, "forget").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect([await on.cancel("w1"), on.settled("w1")]).toEqual([false, undefined]);
    failing.mockRestore();
    f.server.add(f.board);
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" }));
  });

  it("doesn't take back one that was sent, in a later visit either", async () => {
    const before = await f.ready();
    f.board.holdMutations = true;
    await setBody(before, "w1", "a", "sent");
    await until(() => expect(f.board.held).toHaveLength(1));
    expect(await before.waiting()).toMatchObject([{ id: "w1", sent: true }]);
    expect(await before.cancel("w1")).toBe(false);
    await offline(before);
    await setBody(before, "w2", "b", "never sent");
    const on = await nextVisit();
    await until(async () => expect((await on.waiting()).map(({ id, sent }) => [id, sent])).toEqual([["w1", true], ["w2", false]]));
    expect([await on.cancel("w1"), await on.cancel("w2")]).toEqual([false, true]);
  });

  it("doesn't take back one that ran while no replica was open, though its link has closed since", async () => {
    const holding = await f.ready();
    const on = f.tab();
    on.open();
    await f.current(on);
    fakeClock();
    const back = await offline(on);
    await setBody(on, "w1", "a", "one");
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${holding.id}`);
    f.disk.files.release();
    back();
    await until(() => vi.advanceTimersByTimeAsync(1_000).then(() => expect(on.settled("w1")).toMatchObject({ outcome: "confirmed" })));
    on.close();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
    expect(f.server.openSockets(f.board)).toEqual([]);
    // Opened again with no connection: only the hub knows that it went out.
    f.server.objects.delete(f.board.path);
    f.hold(on);
    on.open();
    await until(async () => expect((await on.waiting()).map(({ id, sent }) => [id, sent])).toEqual([["w1", true]]));
    expect(await on.cancel("w1")).toBe(false);
  });

  for (const when of ["before", "after"])
    it(`doesn't send one again that the replica recorded as refused, when its tab sends it again to a hub that restarted, ${when} that has the replica`, async () => {
      const before = await f.ready();
      const made = f.tab();
      made.open();
      await f.current(made);
      const back = await offline(before);
      await setBody(made, "w1", "a", "refused");
      // The word never reaches it.
      await f.locks.letGo(`${TAB_LOCK_PREFIX}${made.id}`);
      f.board.role = "editor";
      f.board.refuse.add("cards.setBody");
      back();
      await until(() => expect(before.late()).toMatchObject([{ id: "w1", outcome: "refused" }]), 8_000);
      // What was refused then would be allowed now.
      f.board.refuse.clear();
      const sent = f.muts().length;
      f.hub.close();
      f.disk.files.release();
      f.restart();
      f.server.add(f.board);
      const same = f.tab();
      same.open();
      const again = () =>
        same.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "refused" }, now: Date.now() } });
      if (when === "before") again();
      f.hold(same);
      await f.current(same);
      if (when === "after") again();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([f.muts().length - sent, f.board.ran]).toEqual([0, []]);
    });

  it("doesn't send one again whose refusal the replica was given as its page was told to reload, and went before it recorded", async () => {
    const holder = f.holder();
    const on = f.tab();
    f.hold(on, holder);
    on.open();
    const made = f.tab();
    made.open();
    await f.current(made);
    // The write doesn't run there, and then its tab freezes.
    holder.drain = () => new Promise(() => undefined);
    holder.write = ({ keep }) => (keep ? holder.drain() : { local: false, reason: "unavailable" });
    f.board.refuse.add("cards.setBody");
    // Its last write: the hub reads it once it has heard that the tab went.
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${made.id}`);
    made.send({ t: "call", id: 900, op: "write", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "refused" } } });
    await until(() => expect(f.muts()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.board.broadcast({ t: "reload" });
    await until(() => expect(on.status()?.phase).toBe("reload"));
    // What was refused then would be allowed now.
    f.board.refuse.clear();
    const again = f.tab();
    again.open();
    await until(() => expect(again.status()).toBeTruthy());
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${on.id}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    f.disk.files.release();
    f.hold(again);
    await until(() => expect(again.late()).toMatchObject([{ id: "w1", outcome: "refused", error: { code: "forbidden" } }]));
    expect([f.muts().length, f.board.ran]).toEqual([1, []]);
  });

  it("doesn't take back one that its tab sent again to a hub that restarted, once that has sent it", async () => {
    const before = await f.ready();
    await offline(before);
    await setBody(before, "w1", "a", "waits");
    f.hub.close();
    f.disk.files.release();
    f.restart();
    f.board.holdMutations = true;
    f.server.add(f.board);
    const same = f.tab();
    same.open();
    const holder = f.holder();
    const open = holder.open.bind(holder);
    let lets;
    const listed = new Promise((resolve) => {
      holder.open = async (args) => {
        const opened = await open(args);
        resolve(opened.writes);
        await new Promise((go) => (lets = go));
        return opened;
      };
    });
    f.hold(same, holder);
    // The replica has it as never sent. The tab doesn't know whether the hub before sent it, and says so as the replica opens.
    expect(await listed).toMatchObject([{ id: "w1", sent: false }]);
    same.send({ t: "resend", object: { kind: "board", name: "home" }, write: { id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now() } });
    await until(async () => expect(await same.waiting()).toMatchObject([{ id: "w1" }]));
    lets();
    await until(() => expect(f.board.held).toHaveLength(1));
    f.server.objects.delete(f.board.path);
    const on = await nextVisit();
    await until(async () => expect(await on.waiting()).toMatchObject([{ id: "w1", sent: true }]));
    expect(await on.cancel("w1")).toBe(false);
  });

  describe("while a replica opens in another tab", () => {
    /** With no tab to hold the replicas the hub asked the object for its schema, and heard it once the next tab's replica was opening, which lasts until `lets()`. */
    async function opening(deps) {
      f.restart(deps);
      const holding = await f.ready();
      const on = f.tab();
      on.open();
      await f.current(on);
      const back = await offline(on);
      await setBody(on, "w1", "a", "waits");
      await f.locks.letGo(`${TAB_LOCK_PREFIX}${holding.id}`);
      f.disk.files.release();
      const answers = [];
      const receive = f.board.receive.bind(f.board);
      f.board.receive = (connection, message) => (message.t === "sync" ? void answers.push(() => receive(connection, message)) : receive(connection, message));
      f.board.holdMutations = true;
      back();
      await until(() => expect(answers).toHaveLength(1), 8_000);
      const holder = f.holder();
      const open = holder.open.bind(holder);
      let lets;
      const gate = new Promise((resolve) => (lets = resolve));
      const opens = new Promise((resolve) => {
        holder.open = async (args) => {
          resolve();
          await gate;
          return open(args);
        };
      });
      f.hold(on, holder);
      await opens;
      f.board.receive = receive;
      answers[0]();
      return { lets };
    }

    it("sends a write only once the replica has it as sent", async () => {
      const { lets } = await opening();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.muts()).toEqual([]);
      lets();
      await until(() => expect(f.board.held).toHaveLength(1));
      f.server.objects.delete(f.board.path);
      const on = await nextVisit();
      await until(async () => expect(await on.waiting()).toMatchObject([{ id: "w1", sent: true }]));
      expect(await on.cancel("w1")).toBe(false);
    });

    it("sends it all the same when the replica takes too long to open", async () => {
      await opening({ stallMs: 100 });
      await until(() => expect(f.board.held).toHaveLength(1));
    });
  });

  it("says a write may have run once it has gone out on a later socket", async () => {
    const before = await f.ready();
    const back = await offline(before);
    await setBody(before, "w1", "a", "waits");
    f.board.holdMutations = true;
    back();
    await until(() => expect(f.board.held).toHaveLength(1));
    f.server.objects.delete(f.board.path);
    const on = await nextVisit();
    await until(async () => expect(await on.waiting()).toMatchObject([{ id: "w1", sent: true }]));
  });
});

describe("a write whose answer was lost", () => {
  it("is asked about by its ID, for writes sent another way too", async () => {
    const on = await f.ready();
    f.board.mutations.set("over-http", null);
    expect(await on.outcome("over-http")).toEqual({ ran: true });
    expect(await on.outcome("never")).toEqual({ ran: false });
    await offline(on);
    expect(await on.outcome("over-http")).toBeNull();
  });

  it("is told as expired in a later visit only when the object says it didn't run", async () => {
    const before = await f.ready();
    f.board.holdMutations = true;
    await setBody(before, "w-ran", "a", "ran");
    await setBody(before, "w-lost", "b", "lost");
    await until(() => expect(f.board.held).toHaveLength(2));
    await offline(before);
    await setBody(before, "w-waits", "c", "never sent");
    f.board.mutations.set("w-ran", null);
    f.board.held = [];
    f.server.add(f.board);
    const on = await nextVisit({ deps: { app: { savedWrites: { maxAgeMs: -1 } } } });
    await until(() => expect(on.late()?.map(({ id, outcome }) => [id, outcome])).toEqual([["w-waits", "expired"], ["w-lost", "expired"]]));
    expect(f.muts().map(({ id }) => id)).toEqual(["w-ran", "w-lost"]);
  });

  /** A write that may have run, and the next visit's tab, which gives it up and asks. The object says nothing to the first `silent` questions. */
  async function askedInVain(silent) {
    const before = await f.ready();
    f.board.holdMutations = true;
    await setBody(before, "w1", "a", "ran?");
    await until(() => expect(f.board.held).toHaveLength(1));
    f.board.silent = silent;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const on = await nextVisit({ deps: { app: { savedWrites: { maxAgeMs: -1 } } } });
    await until(() => expect(f.asked()).toHaveLength(1));
    return on;
  }

  // A quiet object sends nothing else that would have it asked again.
  it.each([1, 3])("isn't told of while the object says nothing, and it is asked again: %i in vain", async (silent) => {
    const on = await askedInVain(silent);
    for (let left = silent - 1; left >= 0; left--) {
      await until(() => expect(f.board.silent).toBe(left));
      expect(on.late() ?? []).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await until(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "expired" }]));
    expect(f.asked()).toHaveLength(silent + 1);
  });

  it("is unknown once an object that answers pings was asked a few times", async () => {
    const on = await askedInVain(Number.POSITIVE_INFINITY);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(on.late() ?? []).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    await until(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "unknown" }]));
  });

  it("isn't told of while the connection is silent: the next one is asked", async () => {
    const on = await askedInVain(1);
    f.server.openSockets(f.board)[0].silent = true;
    for (let waited = 0; waited < 50_000; waited += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(on.late() ?? []).toEqual([]);
    }
    // Its keepalive finds it dead.
    await until(() => vi.advanceTimersByTimeAsync(1_000).then(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "expired" }])), 60_000);
    expect(f.server.sockets.length).toBeGreaterThan(2);
  });

  it("isn't told of while the object is still of the release before", async () => {
    const before = await f.ready();
    f.board.holdMutations = true;
    await setBody(before, "w1", "a", "ran");
    await until(() => expect(f.board.held).toHaveLength(1));
    f.board.schema = "0.0000000000000000";
    f.board.mutations.set("w1", null);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const on = await nextVisit({ deps: { app: { savedWrites: { maxAgeMs: -1 } } } });
    await until(() => expect(on.status()?.phase).toBe("schema-mismatch"));
    // It opens the replica again now and then, with no socket at first.
    for (let tries = 0; tries < 4; tries++) {
      await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS);
      await until(() => expect(on.status()?.phase).toBe("schema-mismatch"));
    }
    expect(on.late() ?? []).toEqual([]);
  });

  it("stays unknown when no receipt would still be there", async () => {
    const before = await f.ready();
    f.board.holdMutations = true;
    await setBody(before, "w1", "a", "ran?");
    await until(() => expect(f.board.held).toHaveLength(1));
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1, now: Date.now() + 8 * DAY });
    const on = await nextVisit();
    await until(() => expect(on.late()).toMatchObject([{ id: "w1", outcome: "unknown" }]));
  });
});

describe("a tab that stops", () => {
  it("hears that its writes are kept, and the hub sends them", async () => {
    await f.ready();
    const sync = tabSync(f.hub, f.ports);
    const replica = sync.open({ ...boardSpec(), instant: runner.instant });
    await until(() => expect(replica.status).toMatchObject({ phase: "current" }));
    await until(() => expect(sync.state.status).toBe("ready"));
    f.board.holdMutations = true;
    const written = await replica.write("cards.setBody", { id: "a", body: "left behind" });
    expect(await replica.pendingWrites()).toMatchObject([{ id: written.id, method: "cards.setBody", sent: true }]);
    expect(await replica.cancelWrite(written.id)).toBe(false);
    await until(() => expect(f.board.held).toHaveLength(1));
    expect(await replica.outcome(written.id)).toEqual({ ran: false });
    await sync.stop();
    expect(await written.settled).toEqual({ outcome: "kept" });
    expect([await replica.pendingWrites(), await replica.cancelWrite("x"), await replica.outcome("x")]).toEqual([[], false, null]);
    f.board.release();
    await until(() => expect(f.board.ran).toEqual([written.id]));
  });
});

describe("a write that waits while the replica is stopped", () => {
  it("goes out when the replica starts again, though its tab heard it was kept", async () => {
    const on = await f.ready();
    f.board.holdMutations = true;
    await setBody(on, "w1", "a", "kept");
    await until(() => expect(f.board.held).toHaveLength(1));
    fakeClock();
    f.board.broadcast({ t: "error", error: { code: "too_large" } });
    await until(() => expect(on.settled("w1")).toMatchObject({ outcome: "kept" }));
    f.board.held = [];
    f.board.holdMutations = false;
    await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS + 5_000);
    await until(() => expect(f.board.ran).toEqual(["w1"]));
  });
});
