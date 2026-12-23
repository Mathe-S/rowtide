import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplicaStore, ReplicaWrites, LinkWrites, MAX_WAITING_MS, MAX_WAITING_WRITES } from "../src/browser/index.ts";
import { ANN, NOW, delta, loadSqlite, migrations, runner, snapshot } from "./support/todo-list.mjs";

let store;
let replica;
let writes;
let counter;

beforeEach(async () => {
  store = await ReplicaStore.open({ mode: "memory" }, { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 1000, loadSqlite });
  replica = await store.openReplica({ person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations });
  replica.applySnapshot(snapshot(1));
  writes = new ReplicaWrites(replica);
  counter = 0;
});
afterEach(() => store.close());

const write = (method, args) => ({ id: `w${++counter}`, method, args, now: NOW + counter, caller: ANN });
const rename = (id, title) => write("items.rename", { id, title });
const titles = () => Object.fromEntries(replica.db.selectArrays("SELECT id, title FROM items ORDER BY id"));
const drain = (...items) => writes.drain(runner, items);

describe("an independent runner", () => {
  it("answers queries from the replica and sends unknown ones to the server", () => {
    const input = { objectName: "home", role: "member", args: null, caller: ANN };
    expect(runner.run(replica.storage(), { ...input, method: "items.titles" })).toEqual({ local: true, value: ["milk", "eggs"], tables: ["items"] });
    expect(runner.run(replica.storage(), { ...input, method: "items.titles", role: "guest" })).toEqual({ local: false, reason: "unruled" });
    expect(runner.run(replica.storage(), { ...input, method: "items.secrets" })).toEqual({ local: false, reason: "no-method" });
  });

  it("runs a write with its arguments, ID, caller and time, and returns the method's value", () => {
    const add = write("items.add", { title: "tea" });
    expect(writes.write(runner, add)).toEqual({ local: true, value: { id: add.id, at: add.now }, tables: ["items"], changedRows: expect.any(Object) });
    expect(replica.db.selectArrays("SELECT id, owner, title, at FROM items WHERE id = ?", [add.id])).toEqual([[add.id, "ann", "tea", add.now]]);
    expect(writes.ids).toEqual([add.id]);
    expect(replica.undo.writes()).toEqual([add.id]);
  });

  it("leaves nothing behind for a write that is refused, confirmed-only, unruled or broken", () => {
    const before = titles();
    expect(writes.write(runner, rename("b", "bread"))).toEqual({ local: true, error: { code: "forbidden" } });
    expect(writes.write(runner, write("items.archive", { id: "a" }))).toEqual({ local: false, reason: "no-method" });
    expect(writes.write(runner, write("items.log", { note: "x" }))).toEqual({ local: false, reason: "unruled" });
    expect(writes.write(runner, write("items.crash", null))).toEqual({ local: false, reason: "unavailable" });
    expect(titles()).toEqual(before);
    expect(replica.db.selectValue("SELECT count(*) FROM audit")).toBe(0);
    expect(writes.ids).toEqual([]);
    expect(replica.undo.writes()).toEqual([]);
  });
});

describe("a row that holds a BLOB", () => {
  // Any bytes, and bytes SQLite would take for its binary JSON (0x00 is JSONB's null).
  for (const bytes of ["ff00ff", "00"]) {
    it(`is left to the server when a write changes or deletes it (x'${bytes}')`, () => {
      replica.db.exec(`UPDATE items SET title = x'${bytes}' WHERE id = 'a'`);
      expect(writes.write(runner, rename("a", "oat milk"))).toEqual({ local: false, reason: "unavailable" });
      expect(writes.write(runner, write("items.remove", { id: "a" }))).toEqual({ local: false, reason: "unavailable" });
      expect(replica.db.selectValue("SELECT hex(title) FROM items WHERE id = 'a'")).toBe(bytes.toUpperCase());
      expect(replica.undo.writes()).toEqual([]);
      // Other rows of the table are written as ever.
      expect(writes.write(runner, write("items.add", { title: "tea" }))).toMatchObject({ local: true });
    });
  }
});

describe("settling", () => {
  it("confirms in place when the server's rows equal the replica's", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const result = drain(delta(1, 2, [["a", "ann", "oat milk", 0, 1]], [first.id]));
    expect(result).toEqual({ status: "applied", version: 2, tables: [], rows: [], deltas: true, settled: [{ id: first.id, ok: true }], inPlace: true, ended: [] });
    expect(replica.undo.writes()).toEqual([]);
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
    expect(replica.undo.writes()).toEqual([]);
  });

  it("undoes a refused write and reports the refusal", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const error = { code: "conflict" };
    expect(drain({ t: "refused", id: first.id, error })).toMatchObject({ settled: [{ id: first.id, ok: false, error }], tables: ["items"] });
    expect(titles().a).toBe("milk");
    expect(writes.ids).toEqual([]);
  });

  it("waits for the replica to reach a late answer's version, and ignores answers to writes it no longer holds", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    expect(drain({ t: "answered", id: first.id, version: 3 }, { t: "answered", id: "gone", version: 3 }).settled).toEqual([]);
    expect(drain(delta(1, 2, [])).settled).toEqual([]);
    expect(titles().a).toBe("oat milk");
    // The receipt for the write was lost: the catch-up carries its row without naming it.
    expect(drain(delta(2, 3, [["a", "ann", "oat milk", 0, 1]])).settled).toEqual([{ id: first.id, ok: true }]);
    expect(titles().a).toBe("oat milk");
    expect(writes.ids).toEqual([]);
    expect(replica.undo.writes()).toEqual([]);
  });

  it("keeps a write whose row was deleted, with no effect, until the server answers", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    expect(drain(delta(1, 2, [], [], ["a"])).settled).toEqual([]);
    expect(titles()).toEqual({ b: "eggs" });
    expect(writes.ids).toEqual([first.id]);
    expect(replica.undo.writes()).toEqual([]);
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
    expect(replica.undo.writes()).toEqual([add.id, first.id]);
  });

  it("applies a batch entirely or not at all", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    const bad = { t: "delta", from: 2, to: 3, tables: [{ table: "missing", upsert: { columns: ["id"], ids: ["x"], rows: [["x"]] }, remove: [] }], applied: [] };
    expect(() => drain(delta(1, 2, [["b", "bob", "six eggs", 0, 2]]), bad)).toThrow();
    expect(titles()).toEqual({ a: "oat milk", b: "eggs" });
    expect(replica.version).toBe(1);
    expect(writes.ids).toEqual([first.id]);
    expect(replica.undo.writes()).toEqual([first.id]);
  });

  it("empties the replica on an undo conflict and runs the writes again over the snapshot", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    replica.db.exec("DELETE FROM items WHERE id = 'a'");
    expect(drain(delta(1, 2, []))).toMatchObject({ status: "reset", version: null });
    expect([replica.label, replica.version, titles()]).toEqual([null, null, {}]);
    expect(writes.applySnapshot(runner, snapshot(4)).status).toBe("applied");
    expect(titles().a).toBe("oat milk");
    expect(replica.undo.writes()).toEqual([first.id]);
  });
});

describe("a holder that died", () => {
  it("is recovered from the undo log and the surviving list, under the first IDs", () => {
    const lost = rename("a", "never sent");
    const kept = write("items.add", { title: "tea" });
    writes.write(runner, lost);
    writes.write(runner, kept);
    // A new worker: the replica still shows both writes, and only the hub's list survives.
    const next = new ReplicaWrites(replica);
    expect(next.replace(runner, [kept])).toEqual({ tables: ["items"], writes: [kept], ended: [] });
    expect(titles()).toEqual({ a: "milk", b: "eggs", [kept.id]: "tea" });
    expect(replica.undo.writes()).toEqual([kept.id]);
    expect(replica.db.selectValue("SELECT at FROM items WHERE id = ?", [kept.id])).toBe(kept.now);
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
      tell: (tab, message) => heard.push({ tab, ...message }) > 0,
    };
    return { writes: new LinkWrites("list/home", host, limits), sent, heard, open: (value) => (open = value) };
  }

  it("sends each write again on a new socket under its first ID and time, in order", () => {
    vi.useFakeTimers({ now: NOW });
    const { writes: waiting, sent, heard, open } = link();
    waiting.learnClock(NOW + 500);
    const first = waiting.stamp({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab1");
    expect(first).toEqual({ id: "w1", method: "items.add", args: { title: "tea" }, now: NOW + 500, clockOffset: 500, sent: false, caller: ANN, tab: "tab1" });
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
      { tab: "tab1", t: "settled", object: "list/home", id: "w1", outcome: "confirmed" },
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
