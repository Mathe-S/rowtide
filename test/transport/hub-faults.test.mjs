import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { diskFiles } from "../support/replicas.mjs";
import { runner, TAB_LOCK_PREFIX } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { BOARD, FakeLocks, FakeServer, loadSqlite, OTHER, PERSON, testHolder, testHub, TestTab, tokenFor, until } from "../support/transport/test-hub.mjs";

// Two faults at once: a write interrupted at one of three points, crossed
// with a second fault while the device is cut off, and another person
// writing meanwhile from their own browser. Whatever the pair, each
// person's replica shows their own write at once, both replicas end at the
// object's rows, and the object runs each write once. Real holders on real
// SQLite WebAssembly; `FakeObject` stands in for the object, so roles and
// visibility are not part of this.

let sqlite3;
let server;
let board;
const ports = [];
const hubs = [];

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

beforeEach(() => {
  server = new FakeServer();
  board = server.add(
    new FakeObject(BOARD.kind, BOARD.name, [
      ["a", PERSON, "house", 0],
      ["c", OTHER, "cat", 0],
    ]),
  );
});

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const port of ports.splice(0)) port.close();
});

/** One person's browser: its own hub, files and locks. */
function browser(person) {
  const disk = diskFiles(sqlite3);
  const locks = new FakeLocks();
  const hub = testHub(server, { locks });
  hubs.push(hub);
  // The first token is the one the object may come to refuse; a forced refresh gives another.
  const stale = tokenFor(person);
  const fresh = tokenFor(person, { exp: Math.floor(Date.now() / 1000) + 3_601 });
  const tab = () => {
    const created = new TestTab(hub, person, { token: (force) => (force ? fresh : stale) });
    ports.push(created.port);
    return created;
  };
  const hold = (on) => {
    const channel = on.hold(testHolder(sqlite3, disk, server, Date.now, runner));
    ports.push(channel.port1, channel.port2);
  };
  return { disk, locks, tab, hold, stale };
}

const body = async (on, id) => (await on.query("cards.get", { id })).value?.body ?? null;
const current = (on) => until(() => expect(on.status()).toEqual({ phase: "current", version: board.version }));
const socketsOf = (person) => server.openSockets(board).filter((socket) => socket.connection.person === person);

/** Where Ada's write is when her socket goes. New sockets already fail (the object's path is gone). */
const interruptions = {
  "before it is sent": async ({ first }) => {
    socketsOf(PERSON)[0].connection.close(1006, "gone");
    await until(() => expect(first.status()?.phase).toBe("retrying"));
    expect(await first.write("cards.setBody", { id: "a", body: "my house" }, "w-ada")).toMatchObject({ local: true });
    expect(board.cards.get("a")?.[2]).toBe("house");
  },
  "after the object committed it, before the answer": async ({ first }) => {
    board.loseNextReply = true;
    expect(await first.write("cards.setBody", { id: "a", body: "my house" }, "w-ada")).toMatchObject({ local: true });
    await until(() => expect(board.ran).toEqual(["w-ada"]));
    await until(() => expect(first.status()?.phase).toBe("retrying"));
    expect(board.cards.get("a")?.[2]).toBe("my house");
  },
  "after it is sent, before the object runs it": async ({ first }) => {
    board.holdMutations = true;
    expect(await first.write("cards.setBody", { id: "a", body: "my house" }, "w-ada")).toMatchObject({ local: true });
    await until(() => expect(board.held.map(({ message }) => message.id)).toEqual(["w-ada"]));
    socketsOf(PERSON)[0].connection.close(1006, "gone");
    // The held write's socket is gone: the object never runs that copy of it.
    board.release();
    await until(() => expect(first.status()?.phase).toBe("retrying"));
    expect(board.cards.get("a")?.[2]).toBe("house");
  },
};

/** The holder tab closes; the second tab takes the files over. With `evicted`, the browser deleted them in between. */
async function handOver(ada, evicted = false) {
  ada.disk.files.release();
  if (evicted) ada.disk.disk.clear();
  await ada.locks.letGo(`${TAB_LOCK_PREFIX}${ada.first.id}`);
  await until(() => expect(ada.second.state()?.holder).toBe(false));
  ada.hold(ada.second);
}

/** A second fault while Ada is cut off. Answers the tab Ada reads from afterwards, and what to do once the object is back. */
const seconds = {
  "nothing else": async (ada) => ({ tab: ada.first }),
  "the holder tab closes and another takes over": async (ada) => {
    await handOver(ada);
    return { tab: ada.second };
  },
  "the object refuses the kept token": async (ada) => {
    server.refusedTokens.add(ada.stale);
    return { tab: ada.first };
  },
  "the object's history no longer reaches the replica": async (ada) => {
    board.answerNextSync = { t: "snapshot", path: board.snapshotPath, schema: board.label };
    return { tab: ada.first };
  },
  "the browser evicted the replica's files": async (ada) => {
    await handOver(ada, true);
    return { tab: ada.second };
  },
  "her role changed": async (ada) => {
    board.role = "editor";
    return { tab: ada.first };
  },
  "the new socket drops again": async (ada) => ({
    tab: ada.first,
    after: async () => {
      const before = board.sockets;
      await until(() => expect(board.sockets).toBeGreaterThan(before));
      socketsOf(PERSON)[0]?.connection.close(1006, "gone again");
    },
  }),
};

describe("a write interrupted, with a second fault before the object is back", () => {
  for (const [interruption, interrupt] of Object.entries(interruptions)) {
    for (const [second, fault] of Object.entries(seconds)) {
      it(`${interruption}; ${second}`, async () => {
        const mine = browser(PERSON);
        const ada = { ...mine, first: mine.tab(), second: mine.tab() };
        ada.hold(ada.first);
        ada.first.open();
        ada.second.open();
        const theirs = browser(OTHER);
        const ben = theirs.tab();
        theirs.hold(ben);
        ben.open();
        await Promise.all([current(ada.first), current(ada.second), current(ben)]);

        // New sockets and requests fail from here; the open ones stay.
        server.objects.delete(board.path);
        await interrupt(ada);
        // Ada's own replica shows her write at once, sent or not.
        expect(await body(ada.first, "a")).toBe("my house");

        // Ben writes meanwhile, on his open socket.
        expect(await ben.write("cards.setBody", { id: "c", body: "my cat" }, "w-ben")).toMatchObject({ local: true });
        await until(() => expect(ben.settled("w-ben")).toMatchObject({ outcome: "confirmed" }));
        await current(ben);
        // Ben sees Ada's write only if the object has it.
        expect(await body(ben, "a")).toBe(board.cards.get("a")?.[2]);

        const { tab, after } = await fault(ada);
        server.add(board);
        await after?.();

        // The tab that wrote hears `settled`; after a hand-over it has closed, and the link's queue empties instead.
        if (tab === ada.first) await until(() => expect(tab.settled("w-ada")).toMatchObject({ outcome: "confirmed" }));
        await until(async () => expect((await tab.inspect()).link.pending).toEqual([]));
        await Promise.all([current(tab), current(ben)]);
        // Each write ran once, whatever was sent twice.
        expect([...board.ran].sort()).toEqual(["w-ada", "w-ben"]);
        expect([...board.cards.values()].map((row) => [row[0], row[2]])).toEqual([
          ["a", "my house"],
          ["c", "my cat"],
        ]);
        // Both replicas end at the object's rows, with nothing waiting and nothing late.
        for (const on of [tab, ben]) {
          expect([await body(on, "a"), await body(on, "c")]).toEqual(["my house", "my cat"]);
          expect(await on.inspect()).toMatchObject({ writes: [], link: { pending: [] } });
          expect(on.late() ?? []).toEqual([]);
        }
      });
    }
  }
});
