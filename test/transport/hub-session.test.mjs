import { describe, expect, it } from "vitest";
import { copyPath } from "../../src/browser/index.ts";
import { LOCATION, runner } from "../support/transport/app.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { BOARD, FakeLocks, OTHER, PERSON, testHolder, until } from "../support/transport/test-hub.mjs";

// A session that ends or changes with writes still waiting: nothing one
// person wrote on the device reaches the object, a file or a message under
// another session. Real holders on real SQLite WebAssembly; `FakeObject`
// stands in for the object.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["n", OTHER, "cat", 0],
]);
const bodyOf = (id) => f.board.cards.get(id)?.[2];

/** Ada with a current copy, offline, and one write waiting for the object. */
async function adaWithWaitingWrite() {
  const ada = await f.ready();
  const back = f.drop();
  await until(() => expect(ada.status()?.phase).toBe("retrying"));
  expect(await ada.write("cards.setBody", { id: "a", body: "my house" }, "w-waiting")).toMatchObject({ local: true });
  expect(ada.writes()).toMatchObject({ pending: 1 });
  return { ada, back };
}

describe("a session that ends with a write waiting", () => {
  it("never sends the write after a sign-out, and deletes the copy that held it", async () => {
    const { ada, back } = await adaWithWaitingWrite();
    ada.send({ t: "sign-out", id: 3, person: PERSON });
    await until(() => expect(ada.messages).toContainEqual({ t: "signed-out", id: 3, wiped: true }));
    // The write was saved in the copy: it went with it.
    expect(f.disk.disk.size).toBe(0);
    back();

    // The same browser, signed in again as Ada: a new copy from the object, without the write.
    const again = f.tab();
    f.hold(again);
    again.open();
    await f.current(again);
    expect(f.muts()).toEqual([]);
    expect(bodyOf("a")).toBe("house");
    expect(again.writes()?.pending ?? 0).toBe(0);
    expect(await again.query("cards.get", { id: "a" })).toMatchObject({ value: { body: "house" } });
    expect(again.late() ?? []).toEqual([]);
  });

  it("never sends one person's write once another person signs in on the device", async () => {
    const { ada, back } = await adaWithWaitingWrite();
    const adaPath = await copyPath(LOCATION, PERSON, BOARD);
    back();
    const ben = f.tab(OTHER);
    f.hold(ben);
    ben.open();
    await until(() => expect(ben.status()).toEqual({ phase: "current", version: f.board.version }));

    expect(ada.state()?.ended).toBe("replaced");
    expect(f.muts()).toEqual([]);
    expect(bodyOf("a")).toBe("house");
    // Ben's socket and copy are his own: his rows, his file, none of Ada's.
    expect(f.server.openSockets(f.board).map((socket) => socket.connection.person)).toEqual([OTHER]);
    await until(() => expect([...f.disk.disk.keys()]).not.toContain(adaPath));
    expect(ben.writes()?.pending ?? 0).toBe(0);
    expect(ben.messages.some((message) => JSON.stringify(message).includes("w-waiting"))).toBe(false);
  });
});

describe("a view-as session", () => {
  it("stays in memory when a tab without the view joins it, so nothing is saved until the session ends", async () => {
    const view = f.tab(PERSON, { viewAs: true });
    f.hold(view);
    view.open();
    await f.current(view);
    const plain = f.tab(PERSON);
    plain.open();
    await f.current(plain);
    expect(plain.state()).toMatchObject({ saved: false });
    expect(f.disk.opened).toEqual([]);
    expect(f.disk.disk.size).toBe(0);
  });
});

describe("a later visit while the object can't be reached", () => {
  it("tells the tab the saved copy's version, so its reads come from the copy", async () => {
    const ada = f.tab();
    const first = testHolder(f.sqlite3, f.disk, f.server, Date.now, runner);
    f.hold(ada, first);
    ada.open();
    await f.current(ada);
    f.hub.close();
    await first.close();

    // The browser was closed. On the next visit the device is offline: no socket opens, so the copy's phase never moves.
    f.server.objects.delete(f.board.path);
    f.restart({ locks: new FakeLocks(), online: () => false });
    const later = f.tab();
    f.hold(later);
    later.open();
    // A tab reads a copy only once it knows the copy's version.
    await until(() => expect(later.status()?.version).toBe(f.board.version));
    expect(later.status()?.phase).not.toBe("current");
    expect(await later.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house" } });
  });
});
