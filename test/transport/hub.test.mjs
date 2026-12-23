import { describe, expect, it } from "vitest";
import { replicaPath } from "../../src/browser/index.ts";
import { CLOSE_OTHER_PERSON, CLOSE_TOKEN_EXPIRED, LOCATION, TAB_LOCK_PREFIX, TRANSPORT_VERSION } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { BOARD, boardSpec, HOUR, OTHER, PERSON, tabSync, tokenFor, until } from "../support/transport/test-hub.mjs";

// The hub between tabs, a holder and objects, in Node: real holders on real
// SQLite WebAssembly behind real message ports, fake sockets and snapshots
// from `FakeObject`.

const f = hubFixture();
const BOARD_PATH = () => replicaPath(LOCATION, PERSON, BOARD);
const currentRetried = (on, version = f.board.version) => untilRetried(() => expect(on.status()).toEqual({ phase: "current", version }));
const soonExpiring = (person, ms) => () => tokenFor(person, { exp: Math.floor((Date.now() + ms) / 1000) + 1 });

describe("two tabs", () => {
  it("share one socket and one replica, and both hear each change", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    await f.current(first);
    await f.current(second);
    expect(f.board.sockets).toBe(1);
    expect(f.board.snapshots).toBe(1);
    expect((await second.inspect()).tables.cards).toBe(2);

    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(first.changes().at(-1)).toEqual({ t: "changed", object: "board/home", tables: ["cards"], version: f.board.version, notice: ["cards"], changedRows: expect.any(Object) }));
    await until(() => expect(second.changes().at(-1)?.version).toBe(f.board.version));
    expect((await first.inspect()).tables.cards).toBe(3);
  });

  it("keeps the socket open while another tab still has the object", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    await f.current(first);
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.server.openSockets(f.board)).toHaveLength(1);
  });
});

describe("a person's tabs", () => {
  it("are counted for each tab as they come and go, so only the last one warns before leaving", async () => {
    const first = f.tab();
    await until(() => expect(first.state()?.tabs).toBe(1));
    const second = f.tab();
    await until(() => expect(second.state()?.tabs).toBe(2));
    await until(() => expect(first.state()?.tabs).toBe(2));
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${second.id}`);
    await until(() => expect(first.state()?.tabs).toBe(1));
  });

  it("make a tab's sync read as the last tab only while no other of the person's tabs shares the hub", async () => {
    const sync = tabSync(f.hub, f.ports);
    await until(() => expect(sync.state).toMatchObject({ status: "waiting", lastTab: true }));
    const other = f.tab();
    await until(() => expect(sync.state.lastTab).toBe(false));
    other.send({ t: "bye" });
    await until(() => expect(sync.state.lastTab).toBe(true));
    await sync.stop();
  });

  it("read as the last tab when an older hub doesn't count them", async () => {
    // A hub that answers hello with a state without `tabs`.
    const older = {
      connect(port) {
        port.onmessage = (event) => {
          if (event.data.t === "hello") port.postMessage({ t: "state", state: { holder: true, saved: true, fallback: null, ended: null } });
        };
      },
    };
    const sync = tabSync(older, f.ports, { getToken: async () => null });
    await until(() => expect(sync.state).toMatchObject({ status: "ready", lastTab: true }));
    await sync.stop();
  });
});

describe("catch-up", () => {
  it("opens the replica and asks for a snapshot, then catches up over the socket", async () => {
    await f.ready();
    expect(f.syncs()).toEqual([expect.objectContaining({ t: "sync", version: null }), expect.objectContaining({ t: "sync", schema: f.board.label, version: 1 })]);
  });

  it("connects the socket while the replica is still opening, and sends sync once", async () => {
    const given = f.holder();
    const open = given.open.bind(given);
    let release = () => {};
    const opened = new Promise((resolve) => {
      release = resolve;
    });
    given.open = async (args) => {
      await opened;
      return open(args);
    };
    const on = f.tab();
    f.hold(on, given);
    on.open();
    // The socket is up and authenticated before the replica has opened; no sync can go yet.
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(1));
    await until(() => expect(f.board.received.some(({ message }) => message.t === "auth")).toBe(true));
    expect(f.syncs()).toEqual([]);
    expect(on.status()?.phase).toBe("connecting");
    release();
    await f.current(on);
    expect(f.syncs()).toEqual([expect.objectContaining({ t: "sync", version: null }), expect.objectContaining({ t: "sync", schema: f.board.label, version: 1 })]);
  });

  it("reconnects after a drop with backoff and catches up from the saved version", async () => {
    fakeClock();
    const on = await f.ready();
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await f.current(on, 2);
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    f.board.commit({ remove: ["a"] });
    await currentRetried(on, 3);
    expect(f.board.sockets).toBe(2);
    expect(f.board.snapshots).toBe(1);
    expect((await on.inspect()).tables.cards).toBe(2);
    // The saved version trails the shown one by a delta, so the catch-up resumed from 1 or 2.
    const resumed = f.syncs().at(-1);
    expect(resumed).toMatchObject({ t: "sync", schema: f.board.label });
    expect(resumed.version).toBeGreaterThanOrEqual(1);
  });

  it("says anything may have changed after a reconnect that finds the version as it was", async () => {
    // A commit to tables without a visibility rule leaves the version as it was:
    // made while the socket was down, its notice reached no one, and the catch-up shows nothing of it.
    fakeClock();
    const on = await f.ready();
    const before = on.changes().length;
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    await untilRetried(() => expect(f.board.sockets).toBe(2));
    await until(() => expect(on.changes().length).toBeGreaterThan(before));
    const heard = on.changes().at(-1);
    // No `notice` names: reads that went to the object ask again; no version: an answer from before doesn't hold it.
    expect(heard).toMatchObject({ t: "changed", object: "board/home", version: null });
    expect(heard).not.toHaveProperty("notice");
  });

  it("sends sync again when a delta is out of step", async () => {
    const on = await f.ready();
    const before = f.syncs().length;
    f.board.broadcast({ t: "delta", from: 40, to: 41, tables: [], applied: [] });
    await until(() => expect(f.syncs()).toHaveLength(before + 1));
    await f.current(on);
  });

  it("asks for the rows a visible list names and the replica lacks", async () => {
    const on = await f.ready();
    // A row the device never got a delta for (as after a dependency changed).
    f.board.cards.set("z", ["z", PERSON, "zebra", 0]);
    f.board.version++;
    for (const connection of f.board.connections) connection.synced = f.board.version;
    f.board.sendVisible();
    await until(() => expect(f.board.received.some(({ message }) => message.t === "rows" && message.ids.includes("z"))).toBe(true));
    await until(async () => expect((await on.inspect()).tables.cards).toBe(3));
  });

  it("tells the tabs once the rows it asked for are here, also when they turn out to be gone", async () => {
    const on = await f.ready();
    const before = on.changes().length;
    // Queries aren't answered from here until the object says what row `z` is.
    f.board.broadcast({ t: "visible", version: 1, table: "cards", rows: [["a", 0], ["b", 0], ["z", 0]] });
    await until(() => expect(on.changes().slice(before)).toContainEqual({ t: "changed", object: "board/home", tables: [], version: f.board.version, notice: [] }));
    expect(await on.query("cards.count")).toMatchObject({ local: true, value: 2 });
  });

  it("sends sync again later after unavailable or internal", async () => {
    fakeClock();
    const on = await f.ready();
    const before = f.syncs().length;
    f.board.broadcast({ t: "error", error: { code: "unavailable" } });
    await until(() => expect(on.status()?.phase).toBe("retrying"));
    await untilRetried(() => expect(f.syncs()).toHaveLength(before + 1));
    f.board.broadcast({ t: "error", error: { code: "internal" } });
    await untilRetried(() => expect(f.syncs()).toHaveLength(before + 2));
    await f.current(on);
  });

  it("retries a failed snapshot download", async () => {
    fakeClock();
    f.server.snapshotAnswers.push(new Response("busy", { status: 503 }));
    const on = f.tab();
    f.hold(on);
    on.open();
    await currentRetried(on);
    expect(f.server.fetches).toBe(2);
  });
});

describe("tokens", () => {
  it("puts the token in the socket's protocols and the snapshot's Authorization, and asks the newest tab", async () => {
    const older = f.tab();
    const newer = f.tab();
    f.hold(older);
    older.open();
    await f.current(older);
    expect(newer.tokenAsks).toBeGreaterThan(0);
    expect(older.tokenAsks).toBe(0);
    expect(f.server.sockets[0].url).toBe("wss://app.example/live/board/home");
  });

  it("sends a fresh token a minute before expiry", async () => {
    const on = f.tab(PERSON, { token: soonExpiring(PERSON, 60_500) });
    f.hold(on);
    on.open();
    await f.current(on);
    // The first `auth` goes as the socket opens; the refresh is the second.
    const auths = () => f.board.received.filter(({ message }) => message.t === "auth");
    await until(() => expect(auths().length).toBeGreaterThanOrEqual(2), 4_000);
    expect(f.board.sockets).toBe(1);
  });

  it("reconnects with a fresh token after the object closes for an expired one", async () => {
    const forced = [];
    const on = f.tab(PERSON, {
      token: (force) => {
        forced.push(force);
        return tokenFor(PERSON);
      },
    });
    f.hold(on);
    on.open();
    await f.current(on);
    f.server.openSockets(f.board)[0].connection.close(CLOSE_TOKEN_EXPIRED, "token expired");
    await until(() => expect(f.board.sockets).toBe(2));
    expect(forced.at(-1)).toBe(true);
    await f.current(on);
  });

  it("asks for a fresh token after the object refuses the socket's, instead of retrying the one it kept", async () => {
    // Good on this device's clock, refused on the object's: a device running slow.
    fakeClock();
    const refused = tokenFor(PERSON);
    f.server.refusedTokens.add(refused);
    const forced = [];
    const on = f.tab(PERSON, {
      token: (force) => {
        forced.push(force);
        return forced.length === 1 ? refused : tokenFor(PERSON, { exp: Math.floor((Date.now() + HOUR) / 1000) + 1 });
      },
    });
    f.hold(on);
    on.open();
    await currentRetried(on);
    expect(forced).toEqual([true, true]);
    expect(f.board.sockets).toBe(1);
  });

  it("reconnects with a fresh token when the object answers token_expired, closing its channels as a 4001 close does", async () => {
    const forced = [];
    const on = f.tab(PERSON, {
      token: (force) => {
        forced.push(force);
        return tokenFor(PERSON);
      },
    });
    f.hold(on);
    on.open();
    await f.current(on);
    const heard = [];
    const closes = [];
    await on.liveSocket({ message: (data) => heard.push(data), close: (code) => closes.push(code) });
    // An object refuses the one call on an expired socket.
    f.server.openSockets(f.board)[0].connection.send({ t: "error", id: "q1", error: { code: "token_expired" } });
    await until(() => expect(f.board.sockets).toBe(2));
    expect(forced.at(-1)).toBe(true);
    // The channel's client reconnects and asks again; it never hears a refusal.
    expect(closes).toEqual([CLOSE_TOKEN_EXPIRED]);
    expect(heard).toEqual([]);
    await f.current(on);
  });
});

describe("wipes", () => {
  it("deletes the replica when the object answers forbidden", async () => {
    const on = await f.ready();
    const path = await BOARD_PATH();
    expect(f.disk.disk.has(path)).toBe(true);
    f.board.forbidden.add(PERSON);
    f.board.broadcast({ t: "error", error: { code: "forbidden" } });
    await until(() => expect(on.status()).toEqual({ phase: "forbidden", version: null }));
    await until(() => expect(f.disk.disk.has(path)).toBe(false));
    expect(f.server.openSockets(f.board)).toHaveLength(0);
  });

  it("deletes the replica when the snapshot is refused as forbidden", async () => {
    f.board.forbidden.add(PERSON);
    f.board.answerNextSync = { t: "snapshot", path: f.board.snapshotPath, schema: f.board.label };
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(on.status()?.phase).toBe("forbidden"));
    await until(async () => expect(f.disk.disk.has(await BOARD_PATH())).toBe(false));
  });

  it("deletes the person's replicas on sign-out and tells tabs to forget the record", async () => {
    const on = f.tab();
    const ACCOUNT = { ...boardSpec(), kind: "account", name: PERSON };
    const account = f.server.add(new FakeObject("account", PERSON, [["p", PERSON, "order", 0]]));
    f.hold(on);
    on.open();
    on.open(ACCOUNT);
    await f.current(on);
    await until(() => expect(on.status(ACCOUNT)?.phase).toBe("current"));
    expect(f.disk.disk.size).toBe(2);
    on.send({ t: "sign-out", id: 7, person: PERSON });
    await until(() => expect(on.messages).toContainEqual({ t: "signed-out", id: 7, wiped: true }));
    expect(f.disk.disk.size).toBe(0);
    expect(on.messages).toContainEqual({ t: "wiped", persons: [PERSON] });
    expect(on.state()?.ended).toBe("signed-out");
    expect(f.server.openSockets(f.board)).toHaveLength(0);
    expect(f.server.openSockets(account)).toHaveLength(0);
  });

  it("deletes the person's replicas when the token is gone (signed out elsewhere)", async () => {
    let signedIn = true;
    const on = f.tab(PERSON, { token: () => (signedIn ? tokenFor(PERSON) : null) });
    f.hold(on);
    on.open();
    await f.current(on);
    signedIn = false;
    f.server.openSockets(f.board)[0].connection.close(CLOSE_TOKEN_EXPIRED, "token expired");
    await until(() => expect(on.state()?.ended).toBe("signed-out"));
    await until(() => expect(f.disk.disk.size).toBe(0));
  });

  it("finishes a sign-out recorded while no holder was alive, before anything opens", async () => {
    // A replica of the earlier person, left on the disk.
    const before = f.tab(OTHER);
    const first = f.hold(before);
    before.open();
    await until(() => expect(before.status()?.phase).toBe("current"));
    await first.close();
    before.send({ t: "bye" });
    expect(f.disk.disk.size).toBe(1);

    const on = f.tab(PERSON, { wipes: [OTHER] });
    on.open();
    f.hold(on);
    await f.current(on);
    expect(on.messages).toContainEqual({ t: "wiped", persons: [OTHER] });
    expect([...f.disk.disk.keys()]).toEqual([await BOARD_PATH()]);
  });

  it("empties the replica and stops, without downloading, when the object's schema isn't this code's", async () => {
    fakeClock();
    const on = await f.ready();
    // Same migrations, other rules: not newer by its count, so no reload either.
    f.board.schema = "2.00000000000000bb";
    f.server.openSockets(f.board)[0].connection.close(1006, "deploy");
    await untilRetried(() => expect(on.status()).toEqual({ phase: "schema-mismatch", version: null }));
    expect(f.board.snapshots).toBe(1);
    expect((await on.inspect().catch(() => null))?.tables.cards ?? 0).toBe(0);
  });

  it("asks to reload when the object's schema has more migrations than this code knows", async () => {
    f.board.schema = "9.00000000000000ff";
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(on.messages).toContainEqual({ t: "reload" }));
    expect(on.state()?.ended).toBe("reload");
  });

  it("syncs again for a page that was reloaded, once the object is back at this code's schema", async () => {
    const holding = await f.ready();
    const ours = f.board.schema;
    f.board.schema = "9.00000000000000ff";
    f.server.openSockets(f.board)[0].connection.close(1006, "deploy");
    await until(() => expect(holding.messages).toContainEqual({ t: "reload" }));
    // The site still gives out this build: the object asks for the next one again.
    const early = f.tab();
    early.open();
    await until(() => expect(early.messages).toContainEqual({ t: "reload" }));
    f.board.schema = ours;
    const reloaded = f.tab();
    reloaded.open();
    await f.current(reloaded);
    expect(reloaded.state().ended).toBe(null);
    expect((await reloaded.query("cards.mine")).value).toHaveLength(2);
    expect([holding, early].map((tab) => tab.state().ended)).toEqual(["reload", "reload"]);
  });
});

describe("view as", () => {
  it("keeps replicas in memory and never touches the saved files", async () => {
    const on = f.tab(PERSON, { viewAs: true });
    f.hold(on);
    on.open();
    await f.current(on);
    expect((await on.inspect()).tables.cards).toBe(2);
    expect(f.disk.disk.size).toBe(0);
    expect(f.disk.opened).toEqual([]);
    expect(on.state()).toMatchObject({ holder: true, saved: false, fallback: null });
  });

  it("moves to memory replicas when a token says view as, even if the tab didn't", async () => {
    const on = f.tab(PERSON, { token: () => tokenFor(PERSON, { view: "someone-else" }) });
    f.hold(on);
    on.open();
    await f.current(on);
    expect((await on.inspect()).tables.cards).toBe(2);
    expect(f.disk.opened).toEqual([]);
    expect(f.disk.disk.size).toBe(0);
    await until(() => expect(on.state()?.saved).toBe(false));
  });
});

describe("hand-over", () => {
  it("reopens the replica under the next holder on the same socket, keeping pending writes", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    await f.current(second);
    first.send({ t: "test:pending", object: BOARD, id: "write-1" });
    const before = await second.inspect();
    expect(before.link).toMatchObject({ sockets: 1, socketOpen: true, pending: ["write-1"] });

    // The holder tab closes: its worker ends (the browser releases the files) and its lock is let go.
    f.disk.files.release();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.state()?.holder).toBe(false));
    await until(() => expect(second.status()?.phase).toBe("waiting"));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });

    f.hold(second);
    await f.current(second, f.board.version);
    const after = await second.inspect();
    expect(after.link).toMatchObject({ sockets: 1, socketOpen: true, pending: ["write-1"] });
    expect(after.link.holderGeneration).toBeGreaterThan(before.link.holderGeneration);
    expect(after.tables.cards).toBe(3);
    expect(f.board.snapshots).toBe(1);
  });

  it("tells the tabs that any row may differ under the next holder: what the last one saved may not have been told", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    await f.current(second);
    f.disk.files.release();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.status()?.phase).toBe("waiting"));
    const before = second.changes().length;
    f.hold(second);
    await f.current(second);
    // At the version the tabs know already.
    expect(second.changes().slice(before)).toContainEqual({ t: "changed", object: "board/home", tables: expect.arrayContaining(["cards"]), version: null, notice: [] });
  });

  it("hands over gracefully when the holder tab stops syncing", async () => {
    const first = f.tab();
    const second = f.tab();
    const firstHolder = f.holder();
    f.ports.push(...Object.values(first.hold(firstHolder, "g1")));
    second.open();
    await f.current(second);
    // A release naming another holder changes nothing.
    first.send({ t: "holder-release", generation: "other" });
    await until(() => expect(first.messages).toContainEqual({ t: "holder-released", generation: "other" }));
    expect(second.state()?.holder).toBe(true);

    first.send({ t: "holder-release", generation: "g1" });
    await until(() => expect(second.state()?.holder).toBe(false));
    // The tab closes its worker's stores, then lets the lock go.
    await firstHolder.close();
    f.hold(second);
    f.board.commit({ remove: ["a"] });
    await f.current(second, f.board.version);
    expect((await second.inspect()).tables.cards).toBe(1);
    expect(f.board.sockets).toBe(1);
  });
});

describe("people", () => {
  it("never shares a file between two people, and a new person's hello deletes the last person's replicas", async () => {
    const ada = await f.ready();
    const adaPath = await BOARD_PATH();

    const ben = f.tab(OTHER);
    ben.open();
    await until(() => expect(ben.status()?.phase).toBe("current"));
    expect(ada.state()?.ended).toBe("replaced");
    const benPath = await replicaPath(LOCATION, OTHER, BOARD);
    expect(benPath).not.toBe(adaPath);
    await until(() => expect([...f.disk.disk.keys()]).toEqual([benPath]));
  });

  it("ends the session when the object closes for another person", async () => {
    const on = await f.ready();
    f.server.openSockets(f.board)[0].connection.close(CLOSE_OTHER_PERSON, "another person");
    await until(() => expect(on.state()?.ended).toBe("replaced"));
    await until(() => expect(f.disk.disk.size).toBe(0));
  });

  it("ends the session when a token names another person", async () => {
    const on = f.tab(PERSON, { token: () => tokenFor(OTHER) });
    f.hold(on);
    on.open();
    await until(() => expect(on.state()?.ended).toBe("replaced"));
    expect(f.board.sockets).toBe(0);
  });
});

describe("reload", () => {
  it("stops every replica and tells every tab", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    await f.current(first);
    f.board.broadcast({ t: "reload" });
    await until(() => expect(second.messages).toContainEqual({ t: "reload" }));
    await until(() => expect(first.status()?.phase).toBe("reload"));
    expect(f.server.openSockets(f.board)).toHaveLength(0);
  });
});

describe("queries", () => {
  it("answer from the replica with its version once it has a snapshot, and show each commit after it", async () => {
    const on = f.tab();
    on.open();
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    f.hold(on);
    await f.current(on);
    expect(await on.query("cards.mine")).toEqual({
      local: true,
      value: [
        { id: "a", body: "house" },
        { id: "b", body: "car" },
      ],
      tables: ["cards"],
      version: 1,
      point: expect.any(Object),
    });
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]], remove: ["a"] });
    await until(() => expect(on.changes().at(-1)?.version).toBe(2));
    expect(await on.query("cards.mine")).toEqual({
      local: true,
      value: [
        { id: "b", body: "car" },
        { id: "c", body: "cat" },
      ],
      tables: ["cards"],
      version: 2,
      point: expect.any(Object),
    });
  });

  it("run as the person the token names, and a 'view as' token still reads", async () => {
    const on = f.tab(PERSON, { token: () => tokenFor(PERSON, { view: "someone-else" }) });
    f.hold(on);
    on.open();
    await f.current(on);
    expect(await on.query("cards.mine")).toMatchObject({ local: true, value: [{ id: "a" }, { id: "b" }] });
    expect(f.disk.disk.size).toBe(0);
  });

  it("aren't ready while no holder has the replica, and answer again under the next", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    second.open();
    await f.current(second);
    f.disk.files.release();
    await f.locks.letGo(`${TAB_LOCK_PREFIX}${first.id}`);
    await until(() => expect(second.state()?.holder).toBe(false));
    expect(await second.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
    f.hold(second);
    await f.current(second);
    expect(await second.query("cards.mine")).toMatchObject({ local: true, version: f.board.version });
  });

  it("aren't ready once the person may no longer read the object", async () => {
    fakeClock();
    const on = await f.ready();
    f.board.forbidden.add(PERSON);
    f.server.openSockets(f.board)[0].connection.close(1006, "gone");
    await untilRetried(() => expect(on.status()?.phase).toBe("forbidden"));
    expect(await on.query("cards.mine")).toEqual({ local: false, reason: "not-ready" });
  });
});

describe("builds", () => {
  it("tells a tab speaking another transport version that it is of another build", async () => {
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    const messages = [];
    channel.port2.onmessage = (event) => messages.push(event.data);
    f.hub.connect(channel.port1);
    channel.port2.postMessage({ t: "hello", v: TRANSPORT_VERSION + 1, tab: "old", person: PERSON, viewAs: false, wipes: [] });
    await until(() => expect(messages).toContainEqual({ t: "state", state: expect.objectContaining({ ended: "other-build" }) }));
  });
});
