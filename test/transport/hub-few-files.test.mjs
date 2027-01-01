import { describe, expect, it, vi } from "vitest";
import { IDLE_CLOSE_MS, ReplicaStore } from "../../src/browser/index.ts";
import { SavedWrites } from "../../src/browser/saved-writes.ts";
import { migrations, OTHER_SCHEMA } from "../support/replicas.mjs";
import { LOCATION } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { fakeClock, hubFixture } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, HOUR, PERSON, testHolder, until } from "../support/transport/test-hub.mjs";

// More objects than the browser gives files for (WebKit's limit): those no
// page has open any more make way, and never one with a write that waits.

const f = hubFixture();
const NAMES = ["one", "two", "three"];
/** Files for two open replicas. */
const TWO_OPEN = 4;
let holder;

/** A tab that holds the replicas, with these boards on the server beside `home`. */
async function scene(loadRunner) {
  fakeClock();
  for (const name of NAMES) f.server.add(new FakeObject(BOARD.kind, name, [[`card of ${name}`, PERSON, name, 0]]));
  f.disk.given.most = TWO_OPEN;
  const on = f.tab();
  holder = f.hold(on, loadRunner && testHolder(f.sqlite3, f.disk, f.server, undefined, null, { loadRunner }));
  on.open();
  await f.current(on);
  return on;
}
const isCurrent = (on, name) => until(() => expect(on.status(boardSpec(name))?.phase).toBe("current"));
async function visit(on, name) {
  on.open(boardSpec(name));
  await isCurrent(on, name);
}
/** Long enough for its link to close. What the tab heard of it isn't taken for its next visit's. */
async function leave(on, name) {
  on.close(boardSpec(name));
  await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1_000);
  on.messages.length = 0;
}
const bodyIn = async (on, name, id) => (await on.query("cards.get", { id }, boardSpec(name))).value?.body;

describe("an object that no page has open any more", () => {
  it("makes way for the next, and the one that is open stays", async () => {
    const on = await scene();
    for (const name of NAMES) {
      await visit(on, name);
      expect(await bodyIn(on, name, `card of ${name}`)).toBe(name);
      await leave(on, name);
    }
    expect(f.disk.openNow()).toHaveLength(2);
    expect(await bodyIn(on, "home", "a")).toBe("house");
    // Its rows come again.
    await visit(on, "one");
    expect(await bodyIn(on, "one", "card of one")).toBe("one");
    expect(f.board.snapshots).toBe(1);
  });

  it("is only closed while that is enough, and has its rows when it is opened again", async () => {
    const on = await scene();
    f.disk.given.most = TWO_OPEN + 1;
    await visit(on, "one");
    await leave(on, "one");
    await visit(on, "two");
    expect(f.disk.disk.size).toBe(3);
    expect(f.disk.openNow()).toHaveLength(2);
    await leave(on, "two");
    const { snapshots } = f.server.objects.get(`/live/${BOARD.kind}/one`);
    f.disk.given.most++;
    await visit(on, "one");
    expect([await bodyIn(on, "one", "card of one"), f.server.objects.get(`/live/${BOARD.kind}/one`).snapshots]).toEqual(["one", snapshots]);
  });

  it("makes way too when its link had closed before it was open", async () => {
    const on = await scene();
    const { open } = f.disk.files;
    let opens;
    f.disk.files.open = async (path) => {
      await new Promise((resolve) => (opens = resolve));
      return open(path);
    };
    on.open(boardSpec("one"));
    await until(() => expect(opens).toBeDefined());
    await leave(on, "one");
    f.disk.files.open = open;
    opens();
    await until(() => expect(f.disk.openNow()).toHaveLength(2));
    await visit(on, "two");
    expect(f.disk.openNow()).toHaveLength(2);
  });

  it("makes way too when it couldn't be used, for a write in it whose code didn't load", async () => {
    const on = await scene(async () => {
      throw new Error("404");
    });
    // Closed, it still has one, with its write.
    f.disk.given.most = TWO_OPEN + 1;
    const store = await ReplicaStore.open({ mode: "saved", sqlite3: f.sqlite3, files: f.disk.files }, { location: LOCATION, unusedMs: 30 * 24 * HOUR });
    const before = await store.openReplica({ person: PERSON, object: boardSpec("one"), schemaVersion: OTHER_SCHEMA, migrations });
    new SavedWrites(before.db).add({ id: "w1", method: "cards.setBody", args: { id: "a", body: "waits" }, now: Date.now(), caller: { user: PERSON } });
    before.close();
    on.open(boardSpec("one"));
    await until(() => expect(f.disk.opened.filter((path) => path === before.path).length).toBeGreaterThan(1));
    await leave(on, "one");
    await visit(on, "two");
    expect(f.disk.openNow()).toHaveLength(2);
    // With its write still there.
    expect(await store.writesSaved(PERSON, boardSpec("one"))).toEqual(["w1"]);
  });

  it("makes way too when it was the shared worker before this one that had it open", async () => {
    await visit(await scene(), "one");
    // The browser ended it: nothing it says arrives any more.
    for (const port of f.ports.splice(0)) port.close();
    f.restart();
    const on = f.tab();
    f.hold(on, holder);
    await visit(on, BOARD.name);
    await visit(on, "two");
    expect(f.disk.openNow()).toHaveLength(2);
    expect([await bodyIn(on, "home", "a"), await bodyIn(on, "two", "card of two")]).toEqual(["house", "two"]);
  });

  it("isn't deleted with a write that waits: the next one can't be saved, and the write goes out later", async () => {
    const on = await scene();
    await visit(on, "one");
    const one = f.server.objects.get(`/live/${BOARD.kind}/one`);
    one.holdMutations = true;
    expect(await on.write("cards.setBody", { id: "card of one", body: "waits" }, "w1", boardSpec("one"))).toMatchObject({ local: true });
    await leave(on, "one");
    on.open(boardSpec("two"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(on.status(boardSpec("two"))?.version).toBeNull();
    expect(f.disk.openNow()).toHaveLength(2);
    one.release();
    await until(() => expect(one.ran).toEqual(["w1"]));
    // Nothing waits in it any more: it makes way as its link closes.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await isCurrent(on, "two");
  });
});

describe("one that a page has open", () => {
  it("isn't taken from it", async () => {
    const on = await scene();
    await visit(on, "one");
    on.open(boardSpec("two"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(on.status(boardSpec("two"))?.version).toBeNull();
    expect([await bodyIn(on, "home", "a"), await bodyIn(on, "one", "card of one")]).toEqual(["house", "one"]);
    await leave(on, "one");
    await vi.advanceTimersByTimeAsync(60_000);
    await isCurrent(on, "two");
  });
});
