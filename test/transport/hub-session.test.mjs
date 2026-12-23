import { describe, expect, it } from "vitest";
import { replicaPath } from "../../src/browser/index.ts";
import { CLOSE_TOKEN_EXPIRED, LOCATION, runner, TRANSPORT_VERSION } from "../support/transport/app.mjs";
import { hubFixture } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, FakeLocks, OTHER, PERSON, testHolder, tokenFor, until } from "../support/transport/test-hub.mjs";

// A session that ends or changes with writes still waiting: nothing one
// person wrote on the device reaches the object, a file or a message under
// another session. Real holders on real SQLite WebAssembly; `FakeObject`
// stands in for the object.

const f = hubFixture([
  ["a", PERSON, "house", 0],
  ["n", OTHER, "cat", 0],
]);
const bodyOf = (id) => f.board.cards.get(id)?.[2];

/** Ada with a current replica, offline, and one write waiting for the object. */
async function adaWithWaitingWrite() {
  const ada = await f.ready();
  const back = f.drop();
  await until(() => expect(ada.status()?.phase).toBe("retrying"));
  expect(await ada.write("cards.setBody", { id: "a", body: "my house" }, "w-waiting")).toMatchObject({ local: true });
  expect(ada.writes()).toMatchObject({ pending: 1 });
  return { ada, back };
}

describe("a session that ends with a write waiting", () => {
  it("never sends the write after a sign-out, and deletes the replica that held it", async () => {
    const { ada, back } = await adaWithWaitingWrite();
    ada.send({ t: "sign-out", id: 3, person: PERSON });
    await until(() => expect(ada.messages).toContainEqual({ t: "signed-out", id: 3, wiped: true }));
    // The write was saved in the replica: it went with it.
    expect(f.disk.disk.size).toBe(0);
    back();

    // The same browser, signed in again as Ada: a new replica from the object, without the write.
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
    const adaPath = await replicaPath(LOCATION, PERSON, BOARD);
    back();
    const ben = f.tab(OTHER);
    f.hold(ben);
    ben.open();
    await until(() => expect(ben.status()).toEqual({ phase: "current", version: f.board.version }));

    expect(ada.state()?.ended).toBe("replaced");
    expect(f.muts()).toEqual([]);
    expect(bodyOf("a")).toBe("house");
    // Ben's socket and replica are his own: his rows, his file, none of Ada's.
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

  /** Ada with a saved replica, whose session a second tab then turns into a view. */
  async function adaThenAView() {
    let signedIn = true;
    const token = () => (signedIn ? tokenFor(PERSON) : null);
    const ada = f.tab(PERSON, { token });
    f.hold(ada);
    ada.open();
    await f.current(ada);
    expect(f.disk.disk.size).toBe(1);
    const view = f.tab(PERSON, { viewAs: true, token });
    view.open();
    await until(() => expect(view.state()).toMatchObject({ saved: false }));
    await f.current(view);
    return { ada, view, signOut: () => (signedIn = false) };
  }

  it("that began as the person's own deletes their saved replicas when the token is gone", async () => {
    const { view, signOut } = await adaThenAView();
    signOut();
    f.server.openSockets(f.board)[0].connection.close(CLOSE_TOKEN_EXPIRED, "token expired");
    await until(() => expect(view.state()?.ended).toBe("signed-out"));
    await until(() => expect(f.disk.disk.size).toBe(0));
    await until(() => expect(view.messages).toContainEqual({ t: "wiped", persons: [PERSON] }));
  });

  it("that began as the person's own deletes their saved replicas when another person signs in", async () => {
    await adaThenAView();
    const adaPath = await replicaPath(LOCATION, PERSON, BOARD);
    const ben = f.tab(OTHER);
    ben.open();
    await until(() => expect(ben.status()?.phase).toBe("current"));
    await until(() => expect([...f.disk.disk.keys()]).not.toContain(adaPath));
  });

  it("that was a view from the start says nothing of the person's saved replicas when it ends", async () => {
    // Ada's replica, left by an earlier visit.
    const ada = f.tab();
    const first = f.hold(ada);
    ada.open();
    await f.current(ada);
    f.hub.close();
    await first.close();
    f.restart();

    let signedIn = true;
    const view = f.tab(PERSON, { viewAs: true, token: () => (signedIn ? tokenFor(PERSON) : null) });
    f.hold(view);
    view.open();
    await f.current(view);
    signedIn = false;
    f.server.openSockets(f.board)[0].connection.close(CLOSE_TOKEN_EXPIRED, "token expired");
    await until(() => expect(view.state()?.ended).toBe("signed-out"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Her files are still there, so no tab may drop a sign-out it has on record for her.
    expect(f.disk.disk.size).toBe(1);
    expect(view.messages.filter((message) => message.t === "wiped")).toEqual([]);
  });
});

describe("a wipe still owed to a person", () => {
  it("is done when the session is only a view of them, and the view keeps its own replicas", async () => {
    const ada = f.tab();
    const first = f.hold(ada);
    ada.open();
    await f.current(ada);
    f.hub.close();
    await first.close();
    f.restart();

    const view = f.tab(PERSON, { viewAs: true, wipes: [PERSON] });
    view.open();
    f.hold(view);
    await f.current(view);
    await until(() => expect(f.disk.disk.size).toBe(0));
    expect(view.messages).toContainEqual({ t: "wiped", persons: [PERSON] });
    expect((await view.inspect()).tables.cards).toBe(2);
  });
});

describe("a later visit while the object can't be reached", () => {
  it("tells the tab the saved replica's version, so its reads come from the replica", async () => {
    const ada = f.tab();
    const first = testHolder(f.sqlite3, f.disk, f.server, Date.now, runner);
    f.hold(ada, first);
    ada.open();
    await f.current(ada);
    f.hub.close();
    await first.close();

    // The browser was closed. On the next visit the device is offline: no socket opens, so the replica's phase never moves.
    f.server.objects.delete(f.board.path);
    f.restart({ locks: new FakeLocks(), online: () => false });
    const later = f.tab();
    f.hold(later);
    later.open();
    // A tab reads a replica only once it knows the replica's version.
    await until(() => expect(later.status()?.version).toBe(f.board.version));
    expect(later.status()?.phase).not.toBe("current");
    expect(await later.query("cards.get", { id: "a" })).toMatchObject({ local: true, value: { body: "house" } });
  });
});

const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a tab that isn't of the hub's session", () => {
  /** Ada's write is refused after its tab closed: her other tab is to say so. */
  async function withLate() {
    const second = await f.ready();
    const first = f.tab();
    first.open();
    await f.current(first);
    f.board.holdMutations = true;
    expect((await first.write("cards.setBody", { id: "a", body: "private" }, "w1")).local).toBe(true);
    await until(() => expect(f.board.held).toHaveLength(1));
    first.send({ t: "bye" });
    await pause(50);
    f.board.refuse.add("cards.setBody");
    f.board.release();
    await until(() => expect(second.late()).toMatchObject([{ id: "w1", outcome: "refused" }]));
    return second;
  }
  /** Ben's page, of a build with another transport version, on the same shared worker. */
  function bens() {
    const channel = new MessageChannel();
    f.hub.connect(channel.port1);
    f.ports.push(channel.port1, channel.port2);
    const heard = [];
    channel.port2.onmessage = ({ data }) => heard.push(data);
    const send = (message) => channel.port2.postMessage(message);
    send({ t: "hello", v: TRANSPORT_VERSION + 1, tab: "ben's", person: OTHER, viewAs: false, wipes: [] });
    send({ t: "open", object: boardSpec() });
    return { heard, send };
  }
  const nothingIn = (phase) => [{ t: "status", object: "board/home", status: { phase, version: null } }];
  const told = (heard) => heard.filter(({ t }) => !["hello?", "state", "step", "wiped"].includes(t));

  it("another person's, of another build, hears nothing of the session", async () => {
    await withLate();
    const { heard } = bens();
    f.board.commit({ upsert: [["secret", PERSON, "ada's card", 0]] });
    await pause();
    expect(heard.find(({ t }) => t === "state").state.ended).toBe("other-build");
    expect(told(heard)).toEqual(nothingIn("waiting"));
  });

  it("can't dismiss the outcome of a write that its person hasn't seen", async () => {
    const adas = await withLate();
    bens().send({ t: "late-clear", object: { kind: "board", name: "home" }, ids: ["w1"] });
    await pause();
    expect(adas.late()).toHaveLength(1);
  });

  it("whose session another person replaced, hears nothing of theirs when it opens an object", async () => {
    const old = f.tab(OTHER);
    await until(() => expect(old.state()?.ended).toBe(null));
    await withLate();
    await until(() => expect(old.state()?.ended).toBe("replaced"));
    old.open();
    await until(() => expect(old.status()).toBeDefined());
    await pause();
    expect(told(old.messages)).toEqual(nothingIn("signed-out"));
  });
});
