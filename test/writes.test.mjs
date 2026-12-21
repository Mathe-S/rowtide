import initialize from "@sqlite.org/sqlite-wasm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyStore, CopyWrites, LinkWrites, MAX_WAITING_MS, MAX_WAITING_WRITES, createSqliteLoader } from "../src/browser/index.ts";
import { createCopyRunner } from "../src/core/index.ts";

// A to-do list with its own schema, caller and methods: nothing here comes
// from a host application. It runs the client engine end to end.

const COLUMNS = ["id", "owner", "title", "done", "at"];
const migrations = {
  journal: { entries: [{ idx: 0, tag: "0000_items" }] },
  migrations: {
    m0000: [
      "CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0);",
      "CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, note TEXT NOT NULL);",
    ].join("--> statement-breakpoint\n"),
  },
};

class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const owned = (sql, id, caller) => {
  const [row] = sql.exec("SELECT owner FROM items WHERE id = ?", id).toArray();
  if (!row) throw new Refusal("not_found");
  if (row.owner !== caller?.user) throw new Refusal("forbidden");
};

const mutations = {
  "items.add": {
    read: [],
    written: ["items"],
    run(sql, { args, id, now, caller }) {
      sql.exec("INSERT INTO items (id, owner, title, done, at) VALUES (?, ?, ?, 0, ?)", id, caller.user, args.title, now);
      return { id, at: now };
    },
  },
  "items.rename": {
    read: ["items"],
    written: ["items"],
    run(sql, { args, caller }) {
      owned(sql, args.id, caller);
      sql.exec("UPDATE items SET title = ? WHERE id = ?", args.title, args.id);
      return args.title;
    },
  },
  "items.remove": {
    read: ["items"],
    written: ["items"],
    run(sql, { args, caller }) {
      owned(sql, args.id, caller);
      sql.exec("DELETE FROM items WHERE id = ?", args.id);
      return null;
    },
  },
  "items.log": {
    read: [],
    written: ["audit"],
    run(sql, { args }) {
      sql.exec("INSERT INTO audit (note) VALUES (?)", args.note);
      return null;
    },
  },
  "items.crash": {
    read: [],
    written: ["items"],
    run(sql) {
      sql.exec("DELETE FROM items");
      throw new Error("a bug, not a refusal");
    },
  },
};

const attempt = (run) => {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
};

const runner = createCopyRunner({
  kind: "list",
  schemaVersion: "v1",
  migrations,
  verdict: (role, tables) => (role === "member" && tables.every((table) => table === "items") ? null : "unruled"),
  query(method) {
    if (method !== "items.titles") return undefined;
    return (storage) => ({
      outcome: attempt(() =>
        storage.sql
          .exec("SELECT title FROM items ORDER BY id")
          .toArray()
          .map((row) => row.title),
      ),
      tables: ["items"],
    });
  },
  // `items.archive` exists on the server only: a confirmed write.
  instant: Object.keys(mutations).sort(),
  mutation(method) {
    const mutation = Object.hasOwn(mutations, method) ? mutations[method] : undefined;
    return mutation && ((storage, input) => ({ outcome: attempt(() => mutation.run(storage.sql, input)), read: mutation.read, written: mutation.written }));
  },
  refusal: (error) => (error instanceof Refusal ? { code: error.code } : null),
});

const ANN = { user: "ann" };
const NOW = 1_700_000_000_000;
const loadSqlite = createSqliteLoader(initialize);

const snapshot = (version) => ({
  schema: "v1:member",
  version,
  tables: [
    {
      table: "items",
      columns: COLUMNS,
      ids: ["a", "b"],
      rows: [
        ["a", "ann", "milk", 0, 1],
        ["b", "bob", "eggs", 0, 2],
      ],
    },
  ],
});
const delta = (from, to, rows, applied = [], remove = []) => ({
  t: "delta",
  from,
  to,
  tables: [{ table: "items", upsert: { columns: COLUMNS, ids: rows.map((row) => row[0]), rows }, remove }],
  applied,
});

let store;
let copy;
let writes;
let counter;

beforeEach(async () => {
  store = await CopyStore.open({ mode: "memory" }, { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 1000, loadSqlite });
  copy = await store.openCopy({ person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations });
  copy.applySnapshot(snapshot(1));
  writes = new CopyWrites(copy);
  counter = 0;
});
afterEach(() => store.close());

const write = (method, args) => ({ id: `w${++counter}`, method, args, now: NOW + counter, caller: ANN });
const rename = (id, title) => write("items.rename", { id, title });
const titles = () => Object.fromEntries(copy.db.selectArrays("SELECT id, title FROM items ORDER BY id"));
const drain = (...items) => writes.drain(runner, items);

describe("an independent runner", () => {
  it("answers queries from the copy and sends unknown ones to the server", () => {
    const input = { objectName: "home", role: "member", args: null, caller: ANN };
    expect(runner.run(copy.storage(), { ...input, method: "items.titles" })).toEqual({ local: true, value: ["milk", "eggs"], tables: ["items"] });
    expect(runner.run(copy.storage(), { ...input, method: "items.titles", role: "guest" })).toEqual({ local: false, reason: "unruled" });
    expect(runner.run(copy.storage(), { ...input, method: "items.secrets" })).toEqual({ local: false, reason: "no-method" });
  });

  it("runs a write with its arguments, ID, caller and time, and returns the method's value", () => {
    const add = write("items.add", { title: "tea" });
    expect(writes.write(runner, add)).toEqual({ local: true, value: { id: add.id, at: add.now }, tables: ["items"] });
    expect(copy.db.selectArrays("SELECT id, owner, title, at FROM items WHERE id = ?", [add.id])).toEqual([[add.id, "ann", "tea", add.now]]);
    expect(writes.ids).toEqual([add.id]);
    expect(copy.undo.writes()).toEqual([add.id]);
  });

  it("leaves nothing behind for a write that is refused, confirmed-only, unruled or broken", () => {
    const before = titles();
    expect(writes.write(runner, rename("b", "bread"))).toEqual({ local: true, error: { code: "forbidden" } });
    expect(writes.write(runner, write("items.archive", { id: "a" }))).toEqual({ local: false, reason: "no-method" });
    expect(writes.write(runner, write("items.log", { note: "x" }))).toEqual({ local: false, reason: "unruled" });
    expect(writes.write(runner, write("items.crash", null))).toEqual({ local: false, reason: "unavailable" });
    expect(titles()).toEqual(before);
    expect(copy.db.selectValue("SELECT count(*) FROM audit")).toBe(0);
    expect(writes.ids).toEqual([]);
    expect(copy.undo.writes()).toEqual([]);
  });
});

describe("settling", () => {
  it("confirms in place when the server's rows equal the copy's", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const result = drain(delta(1, 2, [["a", "ann", "oat milk", 0, 1]], [first.id]));
    expect(result).toEqual({ status: "applied", version: 2, tables: [], rows: [], deltas: true, settled: [{ id: first.id, ok: true }], inPlace: true });
    expect(copy.undo.writes()).toEqual([]);
  });

  it("keeps the later of two overlapping edits while the first is confirmed", () => {
    const first = rename("a", "oat milk");
    const second = rename("a", "soy milk");
    writes.write(runner, first);
    writes.write(runner, second);
    const result = drain(delta(1, 2, [["a", "ann", "oat milk", 0, 1]], [first.id]));
    expect(result).toMatchObject({ inPlace: false, settled: [{ id: first.id, ok: true }] });
    expect(titles().a).toBe("soy milk");
    expect(writes.ids).toEqual([second.id]);
  });

  it("takes the server's result when it differs", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    expect(drain(delta(1, 2, [["a", "ann", "Oat milk", 0, 1]], [first.id]))).toMatchObject({ inPlace: false, settled: [{ id: first.id, ok: true }] });
    expect(titles().a).toBe("Oat milk");
    expect(copy.undo.writes()).toEqual([]);
  });

  it("undoes a refused write and reports the refusal", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const error = { code: "conflict" };
    expect(drain({ t: "refused", id: first.id, error })).toMatchObject({ settled: [{ id: first.id, ok: false, error }], tables: ["items"] });
    expect(titles().a).toBe("milk");
    expect(writes.ids).toEqual([]);
  });

  it("waits for the copy to reach a late answer's version, and ignores answers to writes it no longer holds", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    expect(drain({ t: "answered", id: first.id, version: 3 }, { t: "answered", id: "gone", version: 3 }).settled).toEqual([]);
    expect(drain(delta(1, 2, [])).settled).toEqual([]);
    expect(titles().a).toBe("oat milk");
    // The receipt for the write was lost: the catch-up carries its row without naming it.
    expect(drain(delta(2, 3, [["a", "ann", "oat milk", 0, 1]])).settled).toEqual([{ id: first.id, ok: true }]);
    expect(titles().a).toBe("oat milk");
    expect(writes.ids).toEqual([]);
    expect(copy.undo.writes()).toEqual([]);
  });

  it("keeps a write whose row was deleted, with no effect, until the server answers", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    expect(drain(delta(1, 2, [], [], ["a"])).settled).toEqual([]);
    expect(titles()).toEqual({ b: "eggs" });
    expect(writes.ids).toEqual([first.id]);
    expect(copy.undo.writes()).toEqual([]);
    expect(drain({ t: "refused", id: first.id, error: { code: "not_found" } }).settled).toHaveLength(1);
  });

  it("rebases waiting writes over an incoming change", () => {
    const add = write("items.add", { title: "tea" });
    const first = rename("a", "oat milk");
    writes.write(runner, add);
    writes.write(runner, first);
    expect(drain(delta(1, 2, [["b", "bob", "six eggs", 0, 2]]))).toMatchObject({
      status: "applied",
      version: 2,
      inPlace: false,
      settled: [],
      tables: ["items"],
    });
    expect(titles()).toEqual({ a: "oat milk", b: "six eggs", [add.id]: "tea" });
    expect(copy.undo.writes()).toEqual([add.id, first.id]);
  });

  it("applies a batch entirely or not at all", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const bad = { t: "delta", from: 2, to: 3, tables: [{ table: "missing", upsert: { columns: ["id"], ids: ["x"], rows: [["x"]] }, remove: [] }], applied: [] };
    expect(() => drain(delta(1, 2, [["b", "bob", "six eggs", 0, 2]]), bad)).toThrow();
    expect(titles()).toEqual({ a: "oat milk", b: "eggs" });
    expect(copy.version).toBe(1);
    expect(writes.ids).toEqual([first.id]);
    expect(copy.undo.writes()).toEqual([first.id]);
  });

  it("empties the copy on an undo conflict and runs the writes again over the snapshot", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    copy.db.exec("DELETE FROM items WHERE id = 'a'");
    expect(drain(delta(1, 2, []))).toMatchObject({ status: "reset", version: null });
    expect([copy.label, copy.version, titles()]).toEqual([null, null, {}]);
    expect(writes.applySnapshot(runner, snapshot(4)).status).toBe("applied");
    expect(titles().a).toBe("oat milk");
    expect(copy.undo.writes()).toEqual([first.id]);
  });
});

describe("a holder that died", () => {
  it("is recovered from the undo log and the surviving list, under the first IDs", () => {
    const lost = rename("a", "never sent");
    const kept = write("items.add", { title: "tea" });
    writes.write(runner, lost);
    writes.write(runner, kept);
    // A new worker: the copy still shows both writes, and only the hub's list survives.
    const next = new CopyWrites(copy);
    expect(next.replace(runner, [kept])).toEqual(["items"]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [kept.id]: "tea" });
    expect(copy.undo.writes()).toEqual([kept.id]);
    expect(copy.db.selectValue("SELECT at FROM items WHERE id = ?", [kept.id])).toBe(kept.now);
    // A tab resends a write the hub already knows: it runs once.
    expect(next.write(runner, kept, { keep: true })).toEqual({ local: false, reason: "unavailable" });
    expect(next.ids).toEqual([kept.id]);
    expect(next.drain(runner, [delta(1, 2, [[kept.id, "ann", "tea", 0, kept.now]], [kept.id])]).inPlace).toBe(true);
  });
});

describe("a link", () => {
  afterEach(() => vi.useRealTimers());

  function link(limits) {
    const sent = [];
    const heard = [];
    let open = false;
    const host = {
      send: (message) => open && sent.push(message) > 0,
      socketOpen: () => open,
      notify: (message) => heard.push(message),
      tell: (tab, message) => heard.push({ tab, ...message }),
    };
    return { writes: new LinkWrites("list/home", host, limits), sent, heard, open: (value) => (open = value) };
  }

  it("sends each write again on a new socket under its first ID and time, in order", () => {
    vi.useFakeTimers({ now: NOW });
    const { writes: waiting, sent, heard, open } = link();
    waiting.learnClock(NOW + 500);
    const first = waiting.stamp({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab1");
    expect(first).toEqual({ id: "w1", method: "items.add", args: { title: "tea" }, now: NOW + 500, caller: ANN, tab: "tab1" });
    waiting.keep(first);
    open(true);
    waiting.flush();
    waiting.socketLost();
    vi.setSystemTime(NOW + 60_000);
    waiting.keep(waiting.stamp({ id: "w2", method: "items.remove", args: { id: "a" } }, ANN, "tab1"));
    waiting.flush();
    const mut = { t: "mut", id: "w1", method: "items.add", args: { title: "tea" }, now: NOW + 500 };
    expect(sent).toEqual([mut, mut, { t: "mut", id: "w2", method: "items.remove", args: { id: "a" }, now: NOW + 60_500 }]);
    waiting.settle([{ id: "w1", ok: true }]);
    expect(heard.slice(-2)).toEqual([
      { tab: "tab1", t: "settled", object: "list/home", id: "w1", ok: true },
      { t: "writes", object: "list/home", pending: 1, lost: false },
    ]);
  });

  it("is lost past 200 waiting writes or two minutes, until a socket takes them", () => {
    expect([MAX_WAITING_WRITES, MAX_WAITING_MS]).toEqual([200, 120_000]);
    vi.useFakeTimers({ now: NOW });
    const { writes: waiting, sent, open } = link();
    for (let n = 0; n < 200; n++) {
      expect(waiting.refusal(`w${n}`)).toBeNull();
      waiting.keep(waiting.stamp({ id: `w${n}`, method: "items.add", args: null }, ANN, null));
    }
    expect(waiting.refusal("w0")).toBe("lost");
    open(true);
    waiting.flush();
    expect([sent.length, waiting.lost, waiting.refusal("w0")]).toEqual([200, false, "unavailable"]);

    const timed = link();
    timed.writes.keep(timed.writes.stamp({ id: "w1", method: "items.add", args: null }, ANN, null));
    vi.advanceTimersByTime(MAX_WAITING_MS - 1);
    expect(timed.writes.lost).toBe(false);
    vi.advanceTimersByTime(1);
    expect(timed.writes.lost).toBe(true);
  });
});
