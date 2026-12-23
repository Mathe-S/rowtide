import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Backoff, ReplicaHolder, ReplicaStore, openStoreRetrying, startDeviceSync, watchReplica } from "../../src/browser/index.ts";
import { diskFiles, migrations, SCHEMA } from "../support/replicas.mjs";
import { LOCATION, tabApp } from "../support/transport/app.mjs";
import { FakeObject } from "../support/transport/fake-object.mjs";
import { BOARD, FakeServer, loadSqlite, PERSON, testHolder, tokenFor } from "../support/transport/test-hub.mjs";
import { uncaughtIn } from "../support/uncaught.mjs";

// The transport's smaller parts: backoff, the holder's store and snapshot
// handling, watched queries, and a tab that can't start or talks to a hub of
// another build. Calls over ports, token sources, URLs and the sign-out
// record have their own tests (test/workers.test.mjs, test/session.test.mjs,
// test/sign-out.test.mjs).

let sqlite3;
const CONFIG = () => ({ location: LOCATION, loadSqlite: async () => sqlite3, unusedMs: 30 * 24 * 60 * 60_000 });
const OBJECT = { ...BOARD, schemaVersion: SCHEMA, migrations };

beforeAll(async () => {
  sqlite3 = await loadSqlite();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("backoff", () => {
  it("jitters each delay by up to a fifth either way, at the cap too", () => {
    const low = new Backoff({ random: () => 0 });
    expect([low.next(), low.next(), low.next()]).toEqual([400, 800, 1600]);
    for (let i = 0; i < 10; i++) low.next();
    expect(low.next()).toBe(24_000);
    low.reset();
    expect(low.next()).toBe(400);
    expect(new Backoff({ random: () => 1 }).next()).toBeCloseTo(600);
  });
});

describe("the holder", () => {
  it("tries the saved store again while the files are busy, then falls back to memory", async () => {
    const opened = [];
    let busy = 2;
    const open = async ({ mode }) => {
      opened.push(mode);
      if (mode === "saved" && busy-- > 0) throw new Error("NoModificationAllowedError");
      return ReplicaStore.open({ mode, sqlite3, files: mode === "saved" ? diskFiles(sqlite3).files : undefined }, CONFIG());
    };
    expect((await openStoreRetrying("saved", open, [1, 1, 1])).saved).toBe(true);
    expect(opened).toEqual(["saved", "saved", "saved"]);
    busy = 10;
    opened.length = 0;
    expect((await openStoreRetrying("saved", open, [1, 1])).saved).toBe(false);
    expect(opened).toEqual(["saved", "saved", "saved", "memory"]);
  });

  it("fetches a snapshot with the token in Authorization only, and reports refusals by code", async () => {
    const server = new FakeServer();
    const board = server.add(new FakeObject(BOARD.kind, BOARD.name, [["a", PERSON, "house", 0]]));
    const fetched = [];
    const disk = diskFiles(sqlite3);
    const holder = new ReplicaHolder({
      openStore: (mode) => ReplicaStore.open({ mode, sqlite3, files: disk.files }, CONFIG()),
      fetch: async (input, init) => {
        fetched.push({ url: String(input), headers: new Headers(init?.headers), credentials: init?.credentials });
        return server.fetch(input, init);
      },
      loadRunner: async () => null,
    });
    const replica = await holder.open({ person: PERSON, object: OBJECT, mode: "saved" });
    const token = tokenFor(PERSON);
    const url = `https://app.example${board.snapshotPath}`;
    expect(await holder.snapshot({ id: replica.id, url, token })).toMatchObject({ status: "applied", version: 1, tables: expect.arrayContaining(["cards"]) });
    expect(fetched[0]).toMatchObject({ url, credentials: "omit" });
    expect(fetched[0].headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(fetched[0].url).not.toContain(token);
    board.forbidden.add(PERSON);
    expect(await holder.snapshot({ id: replica.id, url, token })).toEqual({ status: "refused", code: "forbidden", httpStatus: 403 });
    server.snapshotAnswers.push(new Response("<html>", { status: 502 }));
    expect(await holder.snapshot({ id: replica.id, url, token })).toEqual({ status: "refused", code: "http", httpStatus: 502 });
    expect((await holder.inspect({ id: replica.id })).tables.cards).toBe(1);
    await holder.close();
  });

  it("wipes only the memory store for a view, so the saved files aren't touched", async () => {
    const disk = diskFiles(sqlite3);
    const holder = testHolder(sqlite3, disk, new FakeServer());
    await holder.open({ person: PERSON, object: OBJECT, mode: "memory" });
    expect(await holder.wipePerson({ person: PERSON, modes: ["memory"] })).toBe(1);
    expect(disk.opened).toEqual([]);
    await holder.open({ person: PERSON, object: OBJECT, mode: "saved" });
    expect(await holder.wipeReplica({ person: PERSON, object: OBJECT, modes: ["saved"] })).toBe(true);
    expect(disk.disk.size).toBe(0);
    await holder.close();
    await expect(holder.open({ person: PERSON, object: OBJECT, mode: "saved" })).rejects.toThrow(/closed/);
  });
});

describe("starting in a tab", () => {
  it("is unsupported without Web Locks or workers, and opens nothing", async () => {
    vi.stubGlobal("navigator", {});
    const getToken = vi.fn();
    const sync = startDeviceSync({ person: PERSON, viewAs: false, getToken }, tabApp(() => null));
    await vi.waitFor(() => expect(sync.state.status).toBe("unsupported"));
    expect(sync.open(OBJECT).status.phase).toBe("waiting");
    expect(getToken).not.toHaveBeenCalled();
    await sync.stop();
    expect(sync.state.status).toBe("stopped");
  });
});

/** A watch source a test drives: each run waits for the test to answer it. */
function drivenSource() {
  const runs = [];
  const changes = new Set();
  const statuses = new Set();
  const source = {
    run: () => new Promise((resolve) => runs.push(resolve)),
    onChange: (listener) => {
      changes.add(listener);
      return () => changes.delete(listener);
    },
    onStatus: (listener) => {
      statuses.add(listener);
      return () => statuses.delete(listener);
    },
  };
  return {
    source,
    runs,
    /** Answers the oldest waiting run. */
    answer: async (answer) => {
      runs.shift()(answer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    change: (...tables) => changes.forEach((listener) => listener(tables)),
    /** The change that brings the rows to `point`: per table, the values its rows had or have. */
    changeRows: (point, tables) => changes.forEach((listener) => listener(Object.keys(tables), { point, tables })),
    status: (outdated = false) => statuses.forEach((listener) => listener(outdated)),
    listening: () => changes.size + statuses.size,
  };
}

const local = (version, value = version, tables = ["cards"]) => ({ local: true, value, tables, version });

describe("a watched query", () => {
  it("gives an answer only when it says something else than the last", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer));
    await driven.answer(local(1, { a: [1, { b: null }], c: 2 }));
    const next = async (answer) => {
      driven.change("cards");
      await driven.answer(answer);
      return seen.splice(0).length;
    };
    expect(seen.splice(0)).toHaveLength(1);
    expect(await next(local(2, { c: 2, a: [1, { b: null }] }))).toBe(0);
    expect(await next(local(3, { a: [1, { b: null }], c: 2, d: null }))).toBe(1);
    expect(await next(local(4, { a: [{ b: null }, 1], c: 2, d: null }))).toBe(1);
    expect(await next(local(5, { a: [{ b: null }], c: 2, d: null }))).toBe(1);
    expect(await next(local(6, null))).toBe(1);
    expect(await next(local(7, []))).toBe(1);
    expect(await next(local(8, {}))).toBe(1);
    expect(await next({ local: true, error: { code: "forbidden" }, tables: ["cards"], version: 9 })).toBe(1);
    expect(await next({ local: true, error: { code: "forbidden" }, tables: ["cards"], version: 10 })).toBe(0);
    expect(await next({ local: true, error: { code: "forbidden", data: "x" }, tables: ["cards"], version: 11 })).toBe(1);
    // One that isn't local asks for something to be done, every time.
    expect(await next({ local: false, reason: "not-ready" })).toBe(1);
    expect(await next({ local: false, reason: "not-ready" })).toBe(1);
    expect(await next({ local: true, error: { code: "forbidden", data: "x" }, tables: ["cards"], version: 12 })).toBe(1);
  });

  it("follows the tables of an answer it didn't give", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer));
    await driven.answer(local(1, "same"));
    driven.change("cards");
    await driven.answer(local(2, "same", ["cards", "scores"]));
    expect(seen).toHaveLength(1);
    driven.change("scores");
    expect(driven.runs).toHaveLength(1);
  });

  const at = (changes, opening = 1) => ({ opening, changes });
  const read = (point, rows) => ({ ...local(point.changes), rows, point });

  it("doesn't run again for a change to other rows than it looked for", async () => {
    const driven = drivenSource();
    watchReplica(driven.source, () => undefined);
    await driven.answer(read(at(1), { cards: [{ owner: ["ann"], archived: [0] }, { id: ["x", "y"] }] }));
    let change = 1;
    const runsFor = (tables) => {
      driven.changeRows(at(++change), tables);
      return driven.runs.length > 0;
    };
    expect(runsFor({ cards: { owner: ["bob"], archived: [0], id: ["a"] } })).toBe(false);
    expect(runsFor({ cards: { owner: ["ann"], archived: [1], id: ["b"] } })).toBe(false);
    // Written, and the same after it.
    expect(runsFor({ cards: null })).toBe(false);
    expect(runsFor({ scores: {} })).toBe(false);
    expect(runsFor({ cards: { owner: ["bob", "ann"], archived: [1, 0], id: ["a"] } })).toBe(true);
    const again = async () => driven.answer(read(at(change), { cards: [{ owner: ["ann"], archived: [0] }, { id: ["x", "y"] }] }));
    await again();
    expect(runsFor({ cards: { owner: ["bob"], archived: [0], id: ["Y "] } })).toBe(true);
    await again();
    // A column that isn't told of may have any value.
    expect(runsFor({ cards: { owner: ["ann"], id: ["a"] } })).toBe(true);
    await again();
    expect(runsFor({ cards: { owner: ["bob"] } })).toBe(true);
  });

  it("runs again for any row of a table it, or the change, says no more of", async () => {
    const driven = drivenSource();
    watchReplica(driven.source, () => undefined);
    await driven.answer(read(at(1), undefined));
    driven.changeRows(at(2), { cards: { owner: ["bob"] } });
    expect(driven.runs).toHaveLength(1);
    await driven.answer(read(at(2), { cards: [{ owner: ["ann"] }] }));
    driven.change("cards");
    expect(driven.runs).toHaveLength(1);
    await driven.answer(read(at(3), { cards: [{ owner: ["ann"] }] }));
    driven.changeRows(at(4), {});
    expect(driven.runs).toHaveLength(0);
  });

  it.each([
    ["numbers and text", 7, "7.0"],
    ["true and 1", true, 1],
    ["upper and lower case", "ANN", "ann"],
    ["spaces at the end", "ann", "ann  "],
    ["large integers", 2n ** 60n, 2 ** 60],
    ["bytes, which come in several forms", new Uint8Array([1]), "other"],
  ])("takes %s for the same value, as SQL may", async (_, looked, changed) => {
    const driven = drivenSource();
    watchReplica(driven.source, () => undefined);
    await driven.answer(read(at(1), { cards: [{ owner: [looked] }] }));
    driven.changeRows(at(2), { cards: { owner: [changed] } });
    expect(driven.runs).toHaveLength(1);
  });

  it("runs again when a change before this one never came, or came from another opening", async () => {
    const driven = drivenSource();
    watchReplica(driven.source, () => undefined);
    const other = { cards: { owner: ["bob"] } };
    const rows = { cards: [{ owner: ["ann"] }] };
    await driven.answer(read(at(1), rows));
    driven.changeRows(at(3), other);
    expect(driven.runs).toHaveLength(1);
    await driven.answer(read(at(3), rows));
    driven.changeRows(at(4, 2), other);
    expect(driven.runs).toHaveLength(1);
  });

  it("gives another opening's answer though its version trails, and none that is older in the same one", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer.value));
    await driven.answer({ ...local(5, "shown"), point: at(3) });
    driven.change("cards");
    // It syncs again from its saved version.
    await driven.answer({ ...local(4, "older"), point: at(4) });
    expect(seen).toEqual(["shown"]);
    driven.status();
    // A new holder says the saved version, of a file with every row that was shown.
    await driven.answer({ ...local(4, "with a new write"), point: at(1, 2) });
    expect(seen).toEqual(["shown", "with a new write"]);
    driven.change("cards");
    await driven.answer({ ...local(3, "older"), point: at(2, 2) });
    expect(seen).toHaveLength(2);
  });

  it("goes on after a listener threw, and gives it the answer again", async () => {
    const seen = [];
    const threw = await uncaughtIn(async () => {
      const driven = drivenSource();
      watchReplica(driven.source, (answer) => {
        seen.push(answer.value);
        if (seen.length === 1) throw new Error("the page's own");
      });
      await driven.answer(local(1, "same"));
      driven.change("cards");
      await driven.answer(local(2, "same"));
    });
    expect(threw).toEqual(["the page's own"]);
    expect(seen).toEqual(["same", "same"]);
  });

  it("doesn't run again for a change its answer was read after", async () => {
    const driven = drivenSource();
    watchReplica(driven.source, () => undefined);
    const mine = { cards: { owner: ["ann"] } };
    const rows = { cards: [{ owner: ["ann"] }] };
    // The change is heard while the query runs, which read after it.
    driven.changeRows(at(2), mine);
    await driven.answer(read(at(2), rows));
    expect(driven.runs).toHaveLength(0);
    driven.changeRows(at(2), mine);
    expect(driven.runs).toHaveLength(0);
    // This one read before it.
    driven.changeRows(at(3), mine);
    driven.changeRows(at(4), mine);
    await driven.answer(read(at(3), rows));
    expect(driven.runs).toHaveLength(1);
    await driven.answer(read(at(4), rows));
    expect(driven.runs).toHaveLength(0);
  });

  it("runs again only when a table it read changes, coalescing changes during a run into one more", async () => {
    const driven = drivenSource();
    const seen = [];
    const stop = watchReplica(driven.source, (answer) => seen.push(answer));
    expect(driven.runs).toHaveLength(1);
    await driven.answer(local(1));
    driven.change("scores");
    expect(driven.runs).toHaveLength(0);
    driven.change("cards", "scores");
    expect(driven.runs).toHaveLength(1);
    driven.change("cards");
    driven.change("cards");
    driven.change("scores");
    expect(driven.runs).toHaveLength(1);
    await driven.answer(local(2));
    expect(driven.runs).toHaveLength(1);
    await driven.answer(local(4));
    expect(driven.runs).toHaveLength(0);
    expect(seen.map((answer) => answer.local && answer.version)).toEqual([1, 2, 4]);
    stop();
    expect(driven.listening()).toBe(0);
  });

  it("never gives an answer older than one it gave, and runs again on the next status", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer));
    await driven.answer(local(5));
    driven.change("cards");
    // The replica syncs again from its saved version.
    await driven.answer(local(4));
    expect(seen).toEqual([local(5)]);
    driven.status();
    await driven.answer(local(5, "again"));
    expect(seen).toEqual([local(5), local(5, "again")]);
  });

  it("tries again after not ready on any change or status, and not after the code decided", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer));
    await driven.answer({ local: false, reason: "not-ready" });
    driven.status();
    await driven.answer({ local: false, reason: "unavailable" });
    driven.change("anything");
    await driven.answer({ local: false, reason: "unruled" });
    driven.change("cards");
    driven.status();
    expect(driven.runs).toHaveLength(0);
    expect(seen.map((answer) => !answer.local && answer.reason)).toEqual(["not-ready", "unavailable", "unruled"]);
  });

  it("runs again after a local answer only when that is outdated", async () => {
    const driven = drivenSource();
    const seen = [];
    watchReplica(driven.source, (answer) => seen.push(answer));
    await driven.answer(local(3));
    driven.status();
    expect(driven.runs).toHaveLength(0);
    // A frozen holder: the local answer may be behind, so the read goes to the object.
    driven.status(true);
    await driven.answer({ local: false, reason: "unavailable" });
    expect(seen).toEqual([local(3), { local: false, reason: "unavailable" }]);
    // The holder answers again: the replica takes back over.
    driven.status();
    await driven.answer(local(5));
    expect(seen.at(-1)).toEqual(local(5));
  });

  it("gives nothing after it stops, even an answer already under way", async () => {
    const driven = drivenSource();
    const seen = [];
    const stop = watchReplica(driven.source, (answer) => seen.push(answer));
    stop();
    await driven.answer(local(1));
    driven.change("cards");
    expect(seen).toEqual([]);
    expect(driven.runs).toHaveLength(0);
  });

  it("treats a failed run as unavailable", async () => {
    const seen = [];
    watchReplica({ run: () => Promise.reject(new Error("gone")), onChange: () => () => undefined, onStatus: () => () => undefined }, (answer) => seen.push(answer));
    await vi.waitFor(() => expect(seen).toEqual([{ local: false, reason: "unavailable" }]));
  });
});

describe("a tab of another build", () => {
  it("reads other-build, holds nothing and answers no query from a replica", async () => {
    vi.stubGlobal("Worker", class {});
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      if (event.data.t === "hello") channel.port1.postMessage({ t: "state", state: { holder: true, saved: true, fallback: null, ended: "other-build" } });
    };
    let painted;
    const createWorker = vi.fn();
    const sync = startDeviceSync(
      {
        person: PERSON,
        viewAs: false,
        getToken: async () => null,
        workers: { sharedWorker: () => ({ port: channel.port2 }), sqliteWorker: createWorker },
        locks: { request: (_name, callback) => callback() },
        afterFirstPaint: () => new Promise((resolve) => (painted = resolve)),
      },
      tabApp(() => null),
    );
    await vi.waitFor(() => expect(sync.state.status).toBe("other-build"));
    const replica = sync.open(OBJECT);
    expect(await replica.query("cards.mine", {})).toEqual({ local: false, reason: "not-ready" });
    painted();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(createWorker).not.toHaveBeenCalled();
    expect(sync.state.holding).toBe(false);
    await sync.stop();
    channel.port1.close();
  });
});
