import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opfsFiles, replicaPath, ReplicaStore } from "../../src/browser/index.ts";
import { SavedWrites } from "../../src/browser/saved-writes.ts";
import { browserSqlite, PrivateFiles } from "../support/private-files.mjs";
import { label, migrations, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/replicas.mjs";
import { LOCATION, storeConfig } from "../support/replica/cards.mjs";

// More replicas than a browser gives files. WebKit gives a page's process 251
// handles, and the pool keeps one on every file it has, open or not: one file
// too many, and it never opened again.

const GIVEN = 251;
/** What the page needs for itself: with none left WebKit draws wrong letters. */
const LEFT = 16;
const START = Date.UTC(2026, 10, 14, 12);
let clock;
let files;
let store;

// Hundreds of replicas each: a slow machine needs more than the usual five seconds.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  clock = START;
  useFiles(new PrivateFiles({ handles: GIVEN }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function useFiles(given) {
  files = given;
  for (const [name, value] of Object.entries(files.globals)) vi.stubGlobal(name, value);
}
/** A page's worker opens the store; the one before, if any, just ended. `others`: how many handles the page has of its own by then. */
async function visit(others = 0) {
  files.endWorker();
  for (const n of upTo(others)) files.take({ name: `the page's ${n}` });
  store = await ReplicaStore.open({ mode: "saved", sqlite3: await browserSqlite(), now: () => ++clock }, storeConfig);
  return store;
}
/** The next visit, with what `change` makes of the files. */
async function visitOver(change) {
  const sqlite3 = await browserSqlite();
  files.endWorker();
  const given = await opfsFiles(sqlite3, LOCATION);
  store = await ReplicaStore.open({ mode: "saved", sqlite3, files: await change(given, sqlite3), now: () => ++clock }, storeConfig);
}
const objectOf = (n) => ({ kind: "deck", name: `deck-${n}` });
const fileOf = async (n) => files.fileOf(LOCATION.poolName, await replicaPath(LOCATION, "mia", objectOf(n)));
const openOne = (n) => store.openReplica({ person: "mia", object: objectOf(n), schemaVersion: SCHEMA, migrations });
/** A replica with a row of its own, closed again as when no page needs it. */
async function save(n, before = () => undefined) {
  const replica = await openOne(n);
  replica.applySnapshot({ schema: label("reader"), version: 1, tables: [{ table: "cards", columns: READER_CARD_COLUMNS, ids: [`card-${n}`], rows: [[`card-${n}`, "mia", "house", 0]] }] });
  before(replica);
  replica.close();
}
const wait = (replica) => new SavedWrites(replica.db).add({ id: "w1", method: "cards.create", args: {}, now: clock, caller: { user: "mia" } });
const endUntold = (replica) => new SavedWrites(replica.db).end({ id: "w2", method: "cards.create", madeAt: clock, endedAt: clock, outcome: "expired" });
/** Which of these still have their row. */
async function held(numbers) {
  const found = [];
  for (const n of numbers) {
    const replica = await openOne(n);
    if (rowsOf(replica.db, "cards").length) found.push(n);
    replica.close();
  }
  return found;
}
const upTo = (count) => Array.from({ length: count }, (_, n) => n);

describe("more replicas than the browser gives files", () => {
  it("are each saved, in place of those used least recently, but never of one with a write that waits or that no one heard of", async () => {
    await visit();
    for (const n of upTo(300)) await save(n, n === 1 ? wait : n === 2 ? endUntold : undefined);
    // As an application has it: used again later.
    (await openOne(1)).close();
    await visit();
    expect(store.saved).toBe(true);
    expect(await store.writesSaved("mia", objectOf(1))).toEqual(["w1"]);
    const recent = upTo(300).slice(-200);
    expect(await held(recent)).toEqual(recent);
    expect(await held([0, 1, 2, 3, 4])).toEqual([1, 2]);
  });

  it("aren't deleted for others when they can't be read, since that says nothing of what waits in them", async () => {
    await visit();
    for (const name of ["unread", "unread later"]) await save(name, wait);
    for (const n of upTo(20)) await save(n);
    const [first, later] = [await fileOf("unread"), await fileOf("unread later")];
    await visitOver((given) => {
      first.unreadable = true;
      return given;
    });
    later.unreadable = true;
    for (const n of upTo(260)) await save(`more-${n}`);
    first.unreadable = later.unreadable = false;
    for (const name of ["unread", "unread later"]) expect(await store.writesSaved("mia", objectOf(name))).toEqual(["w1"]);
    expect(await held([0, 1, 2])).toEqual([]);
  });

  it("aren't deleted by a store that can't read them first", async () => {
    await visit();
    for (const n of upTo(230)) await save(n);
    await visitOver(({ peek: _, ...given }) => given);
    let saved = 230;
    await expect(
      (async () => {
        for (;;) await save(saved++);
      })(),
    ).rejects.toMatchObject({ name: "NoMoreFilesError" });
    for (const n of upTo(saved - 1)) expect(await fileOf(n), `deck-${n}`).toBeDefined();
    // Nor do they take the page's own handles, when it can't be told that a write waits in them.
    const opened = await Promise.allSettled(upTo(3).map(openOne));
    expect(opened.at(-1).reason).toMatchObject({ name: "NoMoreFilesError" });
    expect(GIVEN - files.open.size).toBeGreaterThanOrEqual(LEFT);
  });

  it("never take the place of one that is being opened at the same time", async () => {
    await visit();
    for (const n of upTo(260)) await save(n);
    let oldest = 0;
    while (!(await fileOf(oldest))) oldest++;
    let begin;
    const begins = new Promise((resolve) => (begin = resolve));
    await visitOver((given) => ({ ...given, open: async (path) => (await begins, given.open(path)) }));
    // Two new ones are in line before it, and it was used longest ago.
    const before = ["one", "two"].map(openOne);
    const opening = openOne(oldest);
    await new Promise((resolve) => setTimeout(resolve, 20));
    begin();
    await Promise.all(before);
    expect(rowsOf((await opening).db, "cards")).toHaveLength(1);
  });

  it("never take the place of one that is open, or that is being opened", async () => {
    await visit();
    for (const n of upTo(2)) await save(n);
    // Were one that is open only read, it would show no write.
    await visitOver((given, { oo1 }) => ({ ...given, peek: (path) => new oo1.DB({ filename: `file:${path}?immutable=1`, flags: "r", vfs: LOCATION.poolName }) }));
    const open = await openOne(0);
    for (const n of upTo(260).slice(2)) await save(n);
    expect([rowsOf(open.db, "cards").length, (await fileOf(0)) !== undefined]).toEqual([1, true]);
    let oldest = 1;
    while (!(await fileOf(oldest))) oldest++;
    expect(oldest).toBeGreaterThan(2);
    expect(await held([oldest])).toEqual([oldest]);
  });

  it("leave the page handles of its own after every opening", async () => {
    await visit();
    let most = 0;
    for (const n of upTo(300)) {
      await save(n);
      most = Math.max(most, files.open.size);
    }
    expect(GIVEN - most).toBeGreaterThanOrEqual(LEFT);
    // So does a store that opens as full as that.
    await visit();
    expect(GIVEN - files.open.size).toBeGreaterThanOrEqual(LEFT);
  });

  it("have it give one too few on one day a month at most, since the page has none left then, and it gets its own back first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await visit();
    // What is deleted next, and how many the page has then.
    const first = [];
    files.removing = () => {
      if (files.refusals > first.length) first.push(GIVEN - files.open.size);
    };
    const more = async (name) => {
      for (const n of upTo(20)) await save(`${name}-${n}`);
    };
    for (const n of upTo(260)) await save(n);
    await visit();
    await more("next");
    // Twice: the first time something else might have been wrong.
    expect(first).toEqual([1, 1]);
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60_000);
    await visit();
    await more("a month later");
    await visit();
    await more("and again");
    expect(first).toEqual([1, 1, 1, 1]);
    expect(await files.beside(LOCATION.poolName)).toHaveLength(1);
  });

  it("are all there at the next visit, also when the page has taken its own handles first", async () => {
    await visit();
    for (const n of upTo(260)) await save(n);
    await visit(LEFT);
    expect([store.saved, files.refusals > 2]).toEqual([true, false]);
    const recent = upTo(260).slice(-200);
    expect(await held(recent)).toEqual(recent);
  });

  it("leave them too when the browser doesn't delete a file", async () => {
    await visit();
    files.removing = () => {
      throw new DOMException("The operation failed.", "UnknownError");
    };
    let most = 0;
    for (const n of upTo(260)) {
      await save(n);
      most = Math.max(most, files.open.size);
    }
    expect(GIVEN - most).toBeGreaterThanOrEqual(LEFT);
  });

  it("can't all be open: one more fails to open, and the others go on", async () => {
    await visit();
    // None can make way, and with these there is no file to spare.
    for (const name of ["waits", "waits too"]) await save(name, wait);
    await save("untold", endUntold);
    const open = [];
    let error = null;
    while (!error && open.length < 200) await openOne(open.length).then((replica) => open.push(replica), (cause) => (error = cause));
    expect(error).toMatchObject({ name: "NoMoreFilesError" });
    expect(open.length).toBeGreaterThan(110);
    // To read one takes none.
    expect(files.open.size).toBe(GIVEN - LEFT);
    expect(await store.writesSaved("mia", objectOf("waits"))).toEqual(["w1"]);
    expect(files.open.size).toBe(GIVEN - LEFT);
    open[0].applySnapshot({ schema: label("reader"), version: 1, tables: [] });
    // One makes way for another, once no page has it open.
    open[3].leftAt = clock;
    const next = await openOne("next");
    expect([open[3].closed, open[4].closed, next.closed]).toEqual([true, false, false]);
    // Nor does one that a page has open again.
    open[4].leftAt = clock;
    expect(await openOne(4)).toBe(open[4]);
    await expect(openOne("one more")).rejects.toMatchObject({ name: "NoMoreFilesError" });
    expect(open[4].closed).toBe(false);
    store.close();
    expect(files.open.size).toBe(0);
  });

  it("open again after the browser closed on as many as can be open at once, each with its write", async () => {
    await visit();
    const open = async () => {
      const opened = [];
      for (let error = null; !error && opened.length < 200; ) await openOne(opened.length).then((replica) => opened.push(replica), (cause) => (error = cause));
      return opened;
    };
    const opened = await open();
    for (const replica of opened) wait(replica);
    // An open one has two files, which a worker that is ended leaves as they are.
    expect(opened.length).toBe(Math.floor((GIVEN - LEFT) / 2));
    for (const _ of upTo(2)) {
      await visit();
      const written = await Promise.all(upTo(opened.length).map((n) => store.writesSaved("mia", objectOf(n)).catch(({ name }) => name)));
      expect(written).toEqual(opened.map(() => ["w1"]));
      expect(await open()).toHaveLength(opened.length);
    }
  });

  it("make room again once they are closed, if they were open as the browser closed", async () => {
    await visit();
    for (const n of upTo(100)) await openOne(`open-${n}`);
    await visit();
    for (const n of upTo(200)) await save(n);
    expect(await held(upTo(200))).toEqual(upTo(200));
  });

  it("open for the writes in them when every one holds some, and none can make way", async () => {
    await visitOfBefore();
    for (const n of upTo(240)) await save(n, wait);
    await visit();
    // As the objects that a page opens do, at once.
    const opened = await Promise.all(upTo(5).map(openOne));
    expect(opened.map(({ savedWrites }) => savedWrites.all().map(({ id }) => id))).toEqual(opened.map(() => ["w1"]));
    await expect(openOne("new")).rejects.toMatchObject({ name: "NoMoreFilesError" });
    // They went out, and the page opens others.
    for (const replica of opened) {
      replica.savedWrites.remove(["w1"]);
      replica.leftAt = clock;
    }
    expect((await openOne(5)).savedWrites.all()).toHaveLength(1);
    expect(await Promise.all(upTo(240).slice(5).map((n) => store.writesSaved("mia", objectOf(n))))).toEqual(upTo(235).map(() => ["w1"]));
  });

  it("have all they need in two files each, with none to spare", async () => {
    useFiles(new PrivateFiles({ handles: 2 * 100 + LEFT }));
    await visit();
    for (const n of upTo(99)) await openOne(n);
    const replica = await openOne("full");
    await expect(openOne("one more")).rejects.toMatchObject({ name: "NoMoreFilesError" });
    const ids = Array.from({ length: 2_000 }, (_, n) => `card-${n}`);
    replica.applySnapshot({ schema: label("reader"), version: 1, tables: [{ table: "cards", columns: READER_CARD_COLUMNS, ids, rows: ids.map((id) => [id, "mia", `house ${id} `.repeat(50), 0]) }] });
    replica.db.exec("BEGIN; SAVEPOINT one; UPDATE cards SET owner = 'noah'; ROLLBACK TO one; UPDATE cards SET body = body || 'x'; COMMIT");
    wait(replica);
    replica.close();
    // Cleared and made again in its place, with the write.
    const again = await store.openReplica({ person: "mia", object: objectOf("full"), schemaVersion: "another", migrations });
    expect(again.savedWrites.all().map(({ id }) => id)).toEqual(["w1"]);
  });

  it("close before any is deleted, when no page has them open any more", async () => {
    await visit();
    for (const n of upTo(100)) await save(n);
    for (const n of upTo(100)) (await openOne(`open-${n}`)).leftAt = ++clock;
    expect(await held(upTo(100))).toEqual(upTo(100));
  });
});

it("is left as it is by each visit in a browser that gives as many as it is asked for", async () => {
  useFiles(new PrivateFiles());
  await visit();
  for (const n of upTo(300)) await save(n);
  store.close();
  const now = async () => [[...(await files.pool(LOCATION.poolName)).keys()], await files.beside(LOCATION.poolName)];
  const before = await now();
  await visit();
  expect(await now()).toEqual(before);
  expect(await held(upTo(300))).toEqual(upTo(300));
});

it("keeps no more files than its replicas may take, from the visit after a sign-out on", async () => {
  await visit();
  for (const n of upTo(200)) await save(n);
  await store.wipePerson("mia");
  for (const n of upTo(10)) await save(n);
  await visit();
  expect(files.open.size).toBeLessThan(40);
  // Nor fewer than they take when all of them are open.
  let made = 0;
  files.making = () => made++;
  for (const n of upTo(10)) await openOne(n);
  expect(made).toBe(0);
});

it("has what a worker that ended left in the WAL, also of a replica that has nothing else yet", async () => {
  await visit();
  await save(1);
  for (const n of [1, 2]) wait(await openOne(n));
  await visit();
  expect([await store.writesSaved("mia", objectOf(1)), await store.writesSaved("mia", objectOf(2))]).toEqual([["w1"], ["w1"]]);
  expect(await held([1, 2])).toEqual([1]);
});

/** A visit of 0.3.0-beta.5, which took files until the browser gave none, and had no replica make way. */
async function visitOfBefore() {
  files.endWorker();
  const sqlite3 = await browserSqlite();
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: LOCATION.poolName, initialCapacity: 8, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true });
  const before = {
    kind: "opfs",
    async open(path) {
      await pool.reserveMinimumCapacity(Number(pool.getFileCount()) + 3);
      const db = new pool.OpfsSAHPoolDb(path);
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("PRAGMA journal_mode = WAL");
      return db;
    },
    close: (_path, db) => db.close(),
    list: () => pool.getFileNames().filter((path) => path.startsWith(LOCATION.root) && path.endsWith(LOCATION.suffix)),
    remove: (path) => pool.getFileNames().filter((name) => name.startsWith(path)).forEach((name) => pool.unlink(name)),
    release: () => pool.pauseVfs(),
  };
  store = await ReplicaStore.open({ mode: "saved", sqlite3, files: before, now: () => ++clock }, storeConfig);
}

describe("a store that an earlier version left with more files than the browser gives", () => {
  /** It saves `closed` replicas, has as many open as it can with a write in each, and tries one more `tries` times. Then come visits that can't open it. Returns how many replicas there are. */
  async function breakStore(closed, { tries = 1, visits = 0 } = {}) {
    await visitOfBefore();
    for (const n of upTo(closed)) await save(n);
    let saved = closed;
    for (let failed = 0; failed < tries; )
      await openOne(saved).then((replica) => {
        wait(replica);
        saved++;
      }, () => failed++);
    for (const _ of upTo(visits)) await expect(visitOfBefore()).rejects.toMatchObject({ name: "UnknownError" });
    files.refusals = 0;
    return saved;
  }

  it.each(
    [
      [249, GIVEN],
      [150, GIVEN],
      [0, GIVEN],
      // That of macOS itself.
      [0, 253],
    ].flatMap(([closed, given]) => [[closed, given, 0], [closed, given, 2]]),
  )("opens with all it has, %s of them closed, in a browser that gives %s, after %s visits that failed", async (closed, given, visits) => {
    files.handles = given;
    const saved = await breakStore(closed, { tries: 3, visits });
    await visit();
    expect([store.saved, files.refusals]).toEqual([true, 0]);
    const open = upTo(saved).slice(closed);
    expect(await Promise.all(open.map((n) => store.writesSaved("mia", objectOf(n)).catch(({ name }) => name)))).toEqual(open.map(() => ["w1"]));
    await save("another");
    const recent = upTo(closed).slice(-100);
    expect(await held(["another", ...recent])).toEqual(["another", ...recent]);
    expect(given - files.open.size).toBeGreaterThanOrEqual(LEFT);
  });

  it("opens too when this version ran before, and knew how many there are", async () => {
    await visit();
    for (const n of upTo(260)) await save(n);
    await breakStore(0, { visits: 1 });
    await visit();
    expect([store.saved, files.refusals]).toEqual([true, 0]);
    expect(await held([259])).toEqual([259]);
  });

  it("opens at the next visit when a browser gives fewer than WebKit does", async () => {
    await visit();
    for (const n of upTo(190)) await save(n);
    store.close();
    files.handles = 193;
    expect((await files.pool(LOCATION.poolName)).size).toBeGreaterThan(files.handles);
    await expect(visit()).rejects.toMatchObject({ name: "UnknownError" });
    await visit();
    const recent = upTo(190).slice(-150);
    expect(await held(recent)).toEqual(recent);
  });

  it("can't be opened while another worker has it, and is whole once that has ended", async () => {
    await breakStore(180);
    files.endWorker();
    const pool = await files.pool(LOCATION.poolName);
    for (const file of [...pool.values()].slice(0, 100)) files.take(file);
    await expect(ReplicaStore.open({ mode: "saved", sqlite3: await browserSqlite() }, storeConfig)).rejects.toMatchObject({ name: "InvalidStateError" });
    await visit();
    expect(await held(upTo(180))).toEqual(upTo(180));
  });
});

describe("a browser that gives fewer files than it did, since the page or another has some", () => {
  /** How many of 60 new ones are saved. */
  const saveMore = async (name) => {
    const saved = await Promise.allSettled(upTo(60).map((n) => save(`${name}-${n}`)));
    return saved.filter(({ status }) => status === "fulfilled").length;
  };

  it("has as many as there are now, in place of those used least recently", async () => {
    await visit();
    for (const n of upTo(200)) await save(n, n === 0 ? wait : undefined);
    // More than it has files for now: what it kept ready goes.
    await expect(visit(40)).rejects.toMatchObject({ name: "UnknownError" });
    for (const name of ["next", "later"]) {
      await visit(40);
      expect(await saveMore(name)).toBe(60);
      expect(GIVEN - files.open.size).toBeGreaterThanOrEqual(LEFT);
    }
    expect(await store.writesSaved("mia", objectOf(0))).toEqual(["w1"]);
  });

  it("has as many as before once they are there again", async () => {
    await visit(60);
    for (const n of upTo(200)) await save(n);
    // The version before knows nothing of a limit, and saves more.
    await visitOfBefore();
    for (const n of upTo(225)) await save(`before-${n}`).catch(() => undefined);
    await visit();
    await save("another");
    expect([...(await files.pool(LOCATION.poolName)).values()].filter(({ bytes }) => bytes[0]).length).toBeGreaterThan(230);
  });
});

describe("a file the browser can't make for another reason", () => {
  const full = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };

  it.each([
    ["few", 20],
    ["many", 180],
  ])("costs no replica, with %s of them", async (_many, saved) => {
    await visit();
    for (const n of upTo(saved)) await save(n);
    let left = 6;
    files.making = () => {
      if (left-- <= 0) full();
    };
    let error = null;
    const more = [];
    while (!error) await openOne(`more-${more.length}`).then((replica) => more.push(replica), (cause) => (error = cause));
    expect(error).toMatchObject({ name: "QuotaExceededError" });
    // Not before those it could make were taken, but for one or two, which aren't enough.
    expect([...(await files.pool(LOCATION.poolName)).values()].filter(({ bytes }) => !bytes[0]).length).toBeLessThan(3);
    files.making = null;
    expect(await held(upTo(saved))).toEqual(upTo(saved));
  });

  it("costs none when it is some other failure, once, among many files", async () => {
    useFiles(new PrivateFiles());
    await visit();
    for (const n of upTo(180)) await save(n);
    let failures = 0;
    files.making = () => {
      if (!failures++) throw new DOMException("The operation failed.", "UnknownError");
    };
    for (const n of upTo(60)) await save(`more-${n}`);
    expect(failures).toBeGreaterThan(0);
    await visit();
    expect(await held(upTo(180))).toEqual(upTo(180));
  });

  it("costs none when it lasts for a moment", async () => {
    useFiles(new PrivateFiles());
    await visit();
    for (const n of upTo(180)) await save(n);
    let until = null;
    files.making = () => {
      until ??= performance.now() + 30;
      if (performance.now() < until) throw new DOMException("The operation failed.", "UnknownError");
    };
    for (const n of upTo(60)) await save(`more-${n}`);
    expect(until).not.toBeNull();
    await visit();
    expect(await held(upTo(180))).toEqual(upTo(180));
  });

  it("costs none either when it is some other failure among few files", async () => {
    await visit();
    for (const n of upTo(20)) await save(n);
    files.making = () => {
      throw new DOMException("The operation failed.", "UnknownError");
    };
    const open = [];
    let error = null;
    while (!error) await openOne(`more-${open.length}`).then((replica) => open.push(replica), (cause) => (error = cause));
    expect(error).toMatchObject({ name: "UnknownError" });
    files.making = null;
    expect(await held(upTo(20))).toEqual(upTo(20));
  });
});

it.each([
  ["few", 0, 2],
  // It looks for 32 more than it needs.
  ["many", 60, 34],
])("takes no more files once the store has closed, and keeps none that it was taking, among %s", async (_many, others, asked) => {
  await visit();
  const pool = await files.pool(LOCATION.poolName);
  let made = 0;
  let before;
  files.making = () => {
    if (pool.size < 2 * others || made++) return;
    before = pool.size;
    store.close();
  };
  const opened = await Promise.allSettled(upTo(others + 12).map(openOne));
  const refused = opened.filter(({ status }) => status === "rejected").map(({ reason }) => reason.message);
  expect(refused.length).toBeGreaterThan(5);
  expect(new Set(refused)).toEqual(new Set(["The files were released", "The replica store is closed"]));
  // Those it had asked for at once.
  expect(made).toBeLessThanOrEqual(asked);
  expect([files.open.size, pool.size - before]).toEqual([0, 0]);
});

it("takes none either once the store has closed while it waits to ask for more again", async () => {
  useFiles(new PrivateFiles({ handles: 130 }));
  await visit();
  const opened = Promise.allSettled(upTo(80).map(openOne));
  while (!files.refusals) await new Promise((resolve) => setImmediate(resolve));
  store.close();
  let made = 0;
  files.making = () => made++;
  await opened;
  expect([made, files.open.size]).toEqual([0, 0]);
});

it("opens again in the same worker, which still takes files for a replica that was being opened as it closed", async () => {
  const sqlite3 = await browserSqlite();
  const open = () => ReplicaStore.open({ mode: "saved", sqlite3, now: () => ++clock }, storeConfig);
  const pool = await files.pool(LOCATION.poolName);
  files.waits = () => new Promise((resolve) => setImmediate(resolve));
  store = await open();
  const closed = new Promise((resolve) => {
    files.making = () => {
      if (pool.size < 120) return;
      files.making = null;
      store.close();
      resolve();
    };
  });
  const before = Promise.allSettled(upTo(70).map(openOne));
  await closed;
  // It has some again by then.
  for (const _ of upTo(5)) await files.waits();
  store = await open();
  await save("again", wait);
  await before;
  expect(await store.writesSaved("mia", objectOf("again"))).toEqual(["w1"]);
});

describe("a damaged replica that is built again with its writes", () => {
  let again;
  let others;
  let closed;

  /**
   * It waits for the opening of another, which the browser takes its time
   * over, and twenty more wait behind it. Of the files the browser gives
   * `more` than are taken. Returns once the replica is found to be damaged.
   */
  async function amongOthers(more) {
    useFiles(new PrivateFiles());
    await visit();
    await save("damaged", wait);
    store.close();
    const damaged = await replicaPath(LOCATION, "mia", objectOf("damaged"));
    again = null;
    closed = [];
    let found;
    const isFound = new Promise((resolve) => (found = resolve));
    await visitOver((given) => ({
      ...given,
      close(path, db) {
        closed.push(db);
        given.close(path, db);
      },
      async open(path) {
        const db = await given.open(path);
        const exec = db.exec.bind(db);
        if (path === damaged)
          db.exec = (statement, ...rest) => {
            if (!again || !/^DROP TABLE/.test(String(statement))) return exec(statement, ...rest);
            found();
            throw Object.assign(new Error("database disk image is malformed"), { resultCode: 11 });
          };
        return db;
      },
    }));
    const pool = await files.pool(LOCATION.poolName);
    const used = () => [...pool.values()].filter(({ bytes }) => bytes[0]).length;
    // Until the next one has the pool look for more.
    for (let n = 0; used() < 120 || pool.size - used() > 1; n++) await openOne(n);
    files.handles = used() + more;
    let given;
    const isGiven = new Promise((resolve) => (given = resolve));
    files.waits = () => isGiven;
    others = ["first"].map(openOne);
    await turns();
    again = store.openReplica({ person: "mia", object: objectOf("damaged"), schemaVersion: "another", migrations });
    await turns();
    others.push(...upTo(20).map((n) => openOne(`new-${n}`)));
    await turns();
    files.waits = oneTurn;
    given();
    await isFound;
  }
  const oneTurn = () => new Promise((resolve) => setImmediate(resolve));
  /** Enough for an opening to be in line. */
  const turns = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("keeps the room it has, whoever else waits for some", async () => {
    await amongOthers(1 + LEFT);
    expect((await again).savedWrites.all().map(({ id }) => id)).toEqual(["w1"]);
    expect((await Promise.allSettled(others)).map(({ reason }) => reason?.name)).toEqual(others.map(() => "NoMoreFilesError"));
    store.close();
    expect(closed).toHaveLength(new Set(closed).size);
  });

  it("is there with them for the next worker when the store closes at that moment", async () => {
    await amongOthers(Number.POSITIVE_INFINITY);
    store.close();
    expect(files.open.size).toBe(0);
    await Promise.allSettled([again, ...others]);
    files.waits = null;
    await visit();
    expect(await store.writesSaved("mia", objectOf("damaged"))).toEqual(["w1"]);
  });
});

it("opens as many new replicas at once as a page asks for", async () => {
  files.waits = () => new Promise((resolve) => setImmediate(resolve));
  await visit();
  const opened = await Promise.allSettled(upTo(12).map(openOne));
  expect(opened.filter(({ status }) => status === "rejected").map(({ reason }) => String(reason))).toEqual([]);
});
