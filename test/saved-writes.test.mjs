import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REPLICA_FORMAT,
  ReplicaHolder,
  ReplicaStore,
  ReplicaWrites,
  DEFAULT_SAVED_WAITING_WRITES,
  LinkWrites,
  MAX_ENDED_WRITES,
  ObjectLink,
  PendingWrites,
  memoryFiles,
  noChannels,
} from "../src/browser/index.ts";
import { ANN, NOW, delta, loadSqlite, migrations, runner, snapshot } from "./support/todo-list.mjs";

// Waiting writes saved in the replica: what a browser that closed leaves behind,
// and what the next one does with it.

const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 1000, loadSqlite };
const OBJECT = { kind: "list", name: "home" };
const OPEN = { person: "ann", object: OBJECT, schemaVersion: "v1", migrations };

let store;
let replica;
let writes;
let counter;

beforeEach(async () => {
  store = await ReplicaStore.open({ mode: "memory" }, CONFIG);
  replica = await store.openReplica(OPEN);
  replica.applySnapshot(snapshot(1));
  writes = new ReplicaWrites(replica);
  counter = 0;
});
afterEach(() => {
  vi.useRealTimers();
  store.close();
});

const write = (method, args) => ({ id: `w${++counter}`, method, args, now: NOW + counter, caller: ANN });
const rename = (id, title) => write("items.rename", { id, title });
const add = (title) => write("items.add", { title });
const titles = (from = replica) => Object.fromEntries(from.db.selectArrays("SELECT id, title FROM items ORDER BY id"));
const saved = (from = replica) => from.savedWrites.all().map((entry) => entry.id);
/** A new worker over the same file: nothing of the old one's memory. */
const reopened = (options) => {
  const next = new ReplicaWrites(replica);
  return { next, opened: next.replace(runner, [], { adopt: true, ...options }) };
};

describe("saving", () => {
  it("saves a write with the rows it changed, and nothing for one that didn't run", () => {
    const first = rename("a", "oat milk");
    writes.write(runner, first);
    // With the schema it was made for: device code of a later one may read its arguments another way.
    expect(replica.savedWrites.all()).toEqual([{ ...first, schemaVersion: "v1" }]);
    writes.write(runner, rename("b", "bread")); // refused: not ann's
    writes.write(runner, write("items.archive", { id: "a" })); // no such instant method
    writes.write(runner, write("items.crash", null)); // throws
    expect(saved()).toEqual([first.id]);
    expect(titles()).toEqual({ a: "oat milk", b: "eggs" });
    expect(replica.undo.writes()).toEqual([first.id]);
  });

  it("forgets a write in the transaction that confirms it, in place or by rebase", () => {
    const first = rename("a", "oat milk");
    const second = add("tea");
    writes.write(runner, first);
    writes.write(runner, second);
    expect(writes.drain(runner, [delta(1, 2, [["a", "ann", "oat milk", 0, 1]], [first.id])]).inPlace).toBe(true);
    expect(saved()).toEqual([second.id]);
    // The server's row differs from the replica's: a rebase.
    const result = writes.drain(runner, [delta(2, 3, [[second.id, "ann", "TEA", 0, second.now]], [second.id])]);
    expect(result).toMatchObject({ inPlace: false, settled: [{ id: second.id, ok: true }], ended: [] });
    expect(saved()).toEqual([]);
    expect(replica.savedWrites.ended()).toEqual([]);
  });

  it("records a refused write as ended until a tab has heard of it", () => {
    vi.useFakeTimers({ now: NOW + 5_000 });
    const refused = rename("a", "oat milk");
    const kept = add("tea");
    writes.write(runner, refused);
    writes.write(runner, kept);
    const result = writes.drain(runner, [{ t: "refused", id: refused.id, error: { code: "forbidden" } }]);
    const late = { id: refused.id, method: "items.rename", madeAt: refused.now, endedAt: NOW + 5_000, outcome: "refused", error: { code: "forbidden" } };
    expect(result.ended).toEqual([late]);
    expect(replica.savedWrites.ended()).toEqual([late]);
    expect(saved()).toEqual([kept.id]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [kept.id]: "tea" });
    replica.savedWrites.clearEnded([refused.id]);
    expect(replica.savedWrites.ended()).toEqual([]);
  });

  it("keeps only the newest ended writes", () => {
    for (let index = 0; index < MAX_ENDED_WRITES + 5; index++) {
      replica.savedWrites.end({ id: `e${index}`, method: "items.add", madeAt: NOW, endedAt: NOW + index, outcome: "expired" });
    }
    const ended = replica.savedWrites.ended();
    expect(ended).toHaveLength(MAX_ENDED_WRITES);
    expect(ended[0].id).toBe("e5");
  });

  it("takes writes off the list when their tab was told they ended", () => {
    const first = rename("a", "oat milk");
    const second = add("tea");
    writes.write(runner, first);
    writes.write(runner, second);
    expect(writes.forget(runner, [first.id])).toEqual(["items"]);
    expect(writes.ids).toEqual([second.id]);
    expect(saved()).toEqual([second.id]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [second.id]: "tea" });
  });
});

describe("a browser that closed with writes waiting", () => {
  it("runs them again in order when the replica next opens, as the session's caller", () => {
    const first = rename("a", "oat milk");
    const second = add("tea");
    const third = rename("a", "soy milk");
    for (const made of [first, second, third]) writes.write(runner, made);
    const { next, opened } = reopened({ caller: { user: "ann", fresh: true } });
    expect(opened.writes.map((entry) => entry.id)).toEqual([first.id, second.id, third.id]);
    expect(opened.writes.every((entry) => entry.caller.fresh)).toBe(true);
    expect(opened.writes[1]).toMatchObject({ method: "items.add", args: { title: "tea" }, now: second.now });
    expect(next.ids).toEqual([first.id, second.id, third.id]);
    expect(titles()).toEqual({ a: "soy milk", b: "eggs", [second.id]: "tea" });
    expect(replica.undo.writes()).toEqual([first.id, second.id, third.id]);
    // The object ran them: the catch-up confirms each under its first ID.
    const rows = [
      ["a", "ann", "soy milk", 0, 1],
      [second.id, "ann", "tea", 0, second.now],
    ];
    expect(next.drain(runner, [delta(1, 4, rows, [first.id, second.id, third.id])]).settled).toHaveLength(3);
    expect(saved()).toEqual([]);
    expect(replica.undo.writes()).toEqual([]);
  });

  it("puts the writes a tab sent again after the saved ones, each once", () => {
    const old = rename("a", "oat milk");
    writes.write(runner, old);
    const resent = add("tea");
    const next = new ReplicaWrites(replica);
    const opened = next.replace(runner, [old, resent], { adopt: true });
    expect(opened.writes.map((entry) => entry.id)).toEqual([old.id, resent.id]);
    expect(saved()).toEqual([old.id, resent.id]);
  });

  it("keeps the saved order whatever that of the writes sent again, with one it lacks after every one given before it", () => {
    const [first, second, third] = [rename("a", "oat milk"), add("tea"), add("coffee")];
    for (const made of [first, second, third]) writes.write(runner, made);
    const [between, late, last] = [add("cocoa"), add("juice"), add("water")];
    const ids = (list) => list.map((entry) => entry.id);
    const listed = (given) => ids(new ReplicaWrites(replica).replace(runner, given, { adopt: true }).writes);
    // The tab that made the third may have made the last too, on top of it.
    expect(listed([third, first, last])).toEqual(ids([first, second, third, last]));
    expect(saved()).toEqual(ids([first, second, third, last]));
    expect(listed([first, between, second])).toEqual(ids([first, between, second, third, last]));
    expect(listed([late, last])).toEqual(ids([first, between, second, third, late, last]));
  });

  it("runs a write sent again before its tab had a token as the person it was made by", () => {
    const made = rename("a", "oat milk");
    writes.write(runner, made);
    expect(new ReplicaWrites(replica).replace(runner, [{ ...made, caller: null }], { adopt: true }).writes).toMatchObject([{ id: made.id, caller: ANN }]);
    expect(titles()).toEqual({ a: "oat milk", b: "eggs" });
  });

  it("drops a saved write older than the host's limit, undone and recorded as expired", () => {
    vi.useFakeTimers({ now: NOW + 10_000 });
    const old = { ...rename("a", "oat milk"), sent: false };
    const recent = add("tea");
    writes.write(runner, old);
    writes.write(runner, recent);
    const { opened } = reopened({ oldest: recent.now });
    expect(opened.writes.map((entry) => entry.id)).toEqual([recent.id]);
    expect(opened.ended).toEqual([{ id: old.id, method: "items.rename", madeAt: old.now, endedAt: NOW + 10_000, outcome: "expired" }]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [recent.id]: "tea" });
    expect(saved()).toEqual([recent.id]);
  });

  it("tells a saved write's age by the device's own clock, however far that is from the object's", () => {
    const DAYS = 24 * 60 * 60_000;
    // The device's clock is ten days ahead, so the write's `now` is ten days before the device's.
    const made = { ...add("tea"), now: NOW, clockOffset: -10 * DAYS, sent: false };
    const deviceTime = NOW + 10 * DAYS;
    writes.write(runner, made);
    expect(replica.savedWrites.all()).toMatchObject([made]);
    expect(reopened({ oldest: deviceTime - 1 }).opened).toMatchObject({ writes: [{ id: made.id, now: NOW, clockOffset: -10 * DAYS }], ended: [] });
    expect(reopened({ oldest: deviceTime + 1 }).opened).toMatchObject({ writes: [], ended: [{ id: made.id, madeAt: NOW, outcome: "expired" }] });
  });

  it("keeps what it knows of the device's clock when a tab sends the write again without it", () => {
    const { clockOffset, ...resent } = { ...add("tea"), clockOffset: -5_000 };
    writes.write(runner, { ...resent, clockOffset });
    new ReplicaWrites(replica).replace(runner, [resent], { adopt: true });
    expect(replica.savedWrites.all()).toEqual([{ ...resent, clockOffset, schemaVersion: "v1" }]);
  });

  it("keeps that a write went out, though the list it is given is from before that", () => {
    const made = { ...add("tea"), sent: false };
    writes.write(runner, made);
    writes.markSent([made.id]);
    expect(new ReplicaWrites(replica).replace(runner, [made], { adopt: true }).writes).toMatchObject([{ id: made.id, sent: true }]);
    expect(replica.savedWrites.all()).toMatchObject([{ id: made.id, sent: true }]);
  });

  it("treats the hub's list as the whole truth once a link has taken the saved writes up", () => {
    const settledAway = rename("a", "oat milk");
    const kept = add("tea");
    writes.write(runner, settledAway);
    writes.write(runner, kept);
    // A hand-over in a running browser: the hub settled the first while no holder had the replica.
    const next = new ReplicaWrites(replica);
    expect(next.replace(runner, [kept], { adopt: false }).writes).toEqual([kept]);
    expect(saved()).toEqual([kept.id]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [kept.id]: "tea" });
  });

  it("leaves the saved writes alone for a hub from before they existed, without running them", () => {
    const savedOnly = rename("a", "oat milk");
    const known = add("tea");
    writes.write(runner, savedOnly);
    const next = new ReplicaWrites(replica);
    expect(next.replace(runner, [known]).writes).toEqual([known]);
    expect(titles()).toEqual({ a: "milk", b: "eggs", [known.id]: "tea" });
    expect(saved()).toEqual([savedOnly.id, known.id]);
    // A hub that knows of them takes them up later.
    expect(new ReplicaWrites(replica).replace(runner, [], { adopt: true }).writes.map((entry) => entry.id)).toEqual([savedOnly.id, known.id]);
  });

  it("keeps the saved writes through a reset, and runs them over the snapshot", () => {
    const made = add("tea");
    writes.write(runner, made);
    replica.reset();
    const { next, opened } = reopened();
    expect(opened.writes.map((entry) => entry.id)).toEqual([made.id]);
    expect(replica.version).toBeNull();
    next.applySnapshot(runner, snapshot(4));
    expect(titles()).toEqual({ a: "milk", b: "eggs", [made.id]: "tea" });
    expect(saved()).toEqual([made.id]);
  });

  // Where the browser closed, as the replica sees it on the next visit.
  describe("at each point of a write's way to the object", () => {
    const serverRow = (made) => [made.id, "ann", "tea", 0, made.now];

    it("before it was sent: sent now, and confirmed by the delta that carries it", () => {
      const made = add("tea");
      writes.write(runner, made);
      const { next } = reopened();
      expect(next.drain(runner, [delta(1, 2, [serverRow(made)], [made.id])]).settled).toEqual([{ id: made.id, ok: true }]);
      expect(titles()[made.id]).toBe("tea");
      expect(saved()).toEqual([]);
    });

    it("after it was sent and before the answer: the object answers the repeat from its receipt", () => {
      const made = add("tea");
      writes.write(runner, made);
      const { next } = reopened();
      // The catch-up carries the row; the write ran long enough ago that no delta names it.
      expect(next.drain(runner, [delta(1, 2, [serverRow(made)])]).settled).toEqual([]);
      expect(saved()).toEqual([made.id]);
      expect(next.drain(runner, [{ t: "answered", id: made.id, version: 2 }]).settled).toEqual([{ id: made.id, ok: true }]);
      expect(titles()).toEqual({ a: "milk", b: "eggs", [made.id]: "tea" });
      expect(saved()).toEqual([]);
      expect(replica.undo.writes()).toEqual([]);
    });

    it("after the answer and before its delta: the answer waits for the replica to reach its version", () => {
      const made = add("tea");
      writes.write(runner, made);
      const { next } = reopened();
      expect(next.drain(runner, [{ t: "answered", id: made.id, version: 3 }]).settled).toEqual([]);
      expect(next.drain(runner, [delta(1, 3, [serverRow(made)])]).settled).toEqual([{ id: made.id, ok: true }]);
      expect(replica.db.selectValue("SELECT count(*) FROM items WHERE id = ?", [made.id])).toBe(1);
      expect(saved()).toEqual([]);
    });
  });
});

/** The header under its name before format 4, and nothing that came with it. */
const LEFT_BY_0_2 = "ALTER TABLE _replica RENAME TO _copy; ALTER TABLE _copy DROP COLUMN life; ALTER TABLE _copy DROP COLUMN whole_at; ALTER TABLE _copy DROP COLUMN caller; ALTER TABLE _copy DROP COLUMN caller_at; DROP TABLE _scopes";

describe("the replica's layout", () => {
  it("upgrades a replica from before saved writes in place, with its rows and version", async () => {
    writes.write(runner, rename("a", "oat milk"));
    writes.drain(runner, [delta(1, 2, [["a", "ann", "oat milk", 0, 1]], ["w1"])]);
    // As 0.1 left it.
    replica.db.exec(`DROP TABLE _pending; DROP TABLE _pending_ended; ${LEFT_BY_0_2}; PRAGMA user_version = 2`);
    const savedVersion = replica.savedVersion;
    replica.close();
    let created = null;
    const again = await store.openReplica({ ...OPEN, afterOpen: (_replica, opened) => (created = opened.created) });
    expect(created).toBe(false);
    expect(Number(again.db.selectValue("PRAGMA user_version"))).toBe(REPLICA_FORMAT);
    expect(again.version).toBe(savedVersion);
    expect(titles(again)).toEqual({ a: "oat milk", b: "eggs" });
    const next = new ReplicaWrites(again);
    const made = { id: "later", method: "items.add", args: { title: "tea" }, now: NOW, caller: ANN };
    next.write(runner, made);
    expect(saved(again)).toEqual(["later"]);
  });

  it("adds the clock column to a replica that saved writes before it, and keeps them", async () => {
    const made = rename("a", "oat milk");
    writes.write(runner, made);
    // As 0.2.0-alpha.0 left it.
    replica.db.exec(`ALTER TABLE _pending DROP COLUMN clock_offset; ALTER TABLE _pending DROP COLUMN schema_version; ALTER TABLE _pending DROP COLUMN life; ALTER TABLE _pending DROP COLUMN sent; ${LEFT_BY_0_2}; PRAGMA user_version = 3`);
    replica.close();
    let created = null;
    const again = await store.openReplica({ ...OPEN, afterOpen: (_replica, opened) => (created = opened.created) });
    expect(created).toBe(false);
    expect(again.savedWrites.all()).toEqual([{ ...made, schemaVersion: "v1" }]);
    const next = new ReplicaWrites(again);
    next.replace(runner, [], { adopt: true });
    next.write(runner, { ...add("tea"), id: "later", clockOffset: 7 });
    expect(again.savedWrites.all()).toMatchObject([{ id: made.id }, { id: "later", clockOffset: 7 }]);
  });

  it("carries the saved writes into the replica built for a new schema", async () => {
    const made = add("tea");
    writes.write(runner, made);
    replica.savedWrites.end({ id: "old", method: "items.add", madeAt: NOW, endedAt: NOW, outcome: "expired" });
    replica.close();
    let created = null;
    const rebuilt = await store.openReplica({ ...OPEN, schemaVersion: "v2", afterOpen: (_replica, opened) => (created = opened.created) });
    expect(created).toBe(true);
    expect(rebuilt.version).toBeNull();
    expect(titles(rebuilt)).toEqual({});
    expect(rebuilt.savedWrites.all()).toEqual([{ ...made, schemaVersion: "v1" }]);
    expect(rebuilt.savedWrites.ended().map((entry) => entry.id)).toEqual(["old"]);
  });

  it("carries nothing into another person's replica", async () => {
    writes.write(runner, add("tea"));
    replica.close();
    const theirs = await store.openReplica({ ...OPEN, person: "bob" });
    expect(theirs.savedWrites.all()).toEqual([]);
  });
});

describe("the hub's list", () => {
  function link(limits) {
    const sent = [];
    const heard = [];
    const tabs = new Set(["tab1"]);
    let open = false;
    const host = {
      send: (message) => open && sent.push(message) > 0,
      socketOpen: () => open,
      notify: (message) => heard.push(message),
      tell: (tab, message) => tabs.has(tab) && heard.push({ tab, ...message }) > 0,
    };
    return { waiting: new LinkWrites("list/home", host, limits), sent, heard, tabs, open: (value) => (open = value) };
  }
  const stamped = (id, tab) => ({ id, method: "items.add", args: { title: id }, now: NOW, caller: ANN, tab });

  it("takes up the replica's writes with no tab, in the replica's order, and sends them", () => {
    const { waiting, sent, open } = link();
    waiting.keep(stamped("mine", "tab1"));
    open(true);
    waiting.flush();
    sent.length = 0;
    waiting.adopt([
      { id: "saved1", method: "items.add", args: null, now: NOW - 2, caller: ANN },
      { id: "saved2", method: "items.add", args: null, now: NOW - 1, caller: ANN },
      { id: "mine", method: "items.add", args: { title: "mine" }, now: NOW, caller: ANN },
    ]);
    waiting.flush();
    expect(waiting.pending.all().map((entry) => [entry.id, entry.tab])).toEqual([
      ["saved1", null],
      ["saved2", null],
      ["mine", "tab1"],
    ]);
    // The socket's own writes had gone: the taken-up ones follow.
    expect(sent.map((message) => message.id)).toEqual(["saved1", "saved2"]);
    // A new socket gets everything from the first, in the replica's order.
    waiting.socketLost();
    sent.length = 0;
    waiting.flush();
    expect(sent.map((message) => message.id)).toEqual(["saved1", "saved2", "mine"]);
  });

  it("lets the tab that made a taken-up write hear how it ends", () => {
    const pending = new PendingWrites();
    pending.adopt([{ id: "saved", method: "items.add", args: null, now: NOW, caller: ANN }]);
    pending.claim("saved", "tab1");
    pending.claim("saved", "tab2");
    expect(pending.all()[0].tab).toBe("tab1");
  });

  it("says which writes a tab heard of, when they settle and when the link stops", () => {
    const { waiting, tabs } = link();
    for (const entry of [stamped("a", "tab1"), stamped("b", "gone"), stamped("c", null), stamped("d", "tab1"), stamped("e", null)]) waiting.keep(entry);
    const error = { code: "forbidden" };
    expect([
      ...waiting.settle([
        { id: "a", ok: false, error },
        { id: "b", ok: false, error },
        { id: "c", ok: false, error },
      ]),
    ]).toEqual(["a"]);
    tabs.add("gone");
    expect(waiting.drop({ code: "unavailable" }, false)).toMatchObject({ forget: ["d"], untold: [{ id: "e", outcome: "unknown", error: { code: "unavailable" } }] });
  });

  it("has no time limit when the replica saves its writes, only the host's count", () => {
    vi.useFakeTimers({ now: NOW });
    const { waiting, open } = link(() => ({ writes: 3, ms: Number.POSITIVE_INFINITY }));
    waiting.keep(stamped("a", "tab1"));
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(waiting.lost).toBe(false);
    expect(waiting.refusal("b")).toBeNull();
    waiting.keep(stamped("b", "tab1"));
    waiting.keep(stamped("c", "tab1"));
    expect(waiting.refusal("d")).toBe("lost");
    open(true);
    waiting.flush();
    expect(waiting.lost).toBe(false);
    expect(DEFAULT_SAVED_WAITING_WRITES).toBe(1_000);
  });
});

// A link and a holder over one file, as a browser runs them: closing the
// browser throws both away, and the next one has only the file.
describe("a link over a saved replica", () => {
  const SPEC = { ...OBJECT, schemaVersion: "v1", migrations, instant: runner.instant };
  const wire = {
    openSocket: async () => {
      throw new Error("the host opens sockets");
    },
    protocols: (token) => [token],
    ping: "ping",
    pong: "pong",
    keepalive: () => ({ heard() {}, probe() {}, stop() {} }),
    close: { noKeepalive: 4000, otherPerson: 4003, tokenExpired: 4001 },
    expiryOf: () => null,
    refreshBeforeExpiryMs: 60_000,
    refreshAtLeastAfterMs: 1_000,
  };
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  let disk;
  beforeEach(async () => {
    const sqlite3 = await loadSqlite();
    // Kept between "browsers", and reported as saved to the device.
    disk = await ReplicaStore.open({ mode: "saved", files: { ...memoryFiles(sqlite3), kind: "opfs" } }, CONFIG);
    const first = await disk.openReplica(OPEN);
    first.applySnapshot(snapshot(1));
  });
  afterEach(() => disk.close());

  /** A browser: one tab, a holder and a link. `online: false` keeps its socket from opening. */
  function browser({ online = true, savedWrites, slow } = {}) {
    const holderEngine = new ReplicaHolder({ openStore: async () => disk, fetch: undefined, loadRunner: async () => runner });
    const handlers = holderEngine.handlers();
    const holder = { generation: 1, saved: true, call: async (op, args) => {
      await slow?.(op);
      return handlers[op](structuredClone(args));
    } };
    const sockets = [];
    const notices = [];
    const told = [];
    const tabs = new Set(["tab"]);
    const host = {
      wire,
      channels: () => noChannels,
      session: () => ({ person: "ann", mode: "saved" }),
      holder: () => holder,
      token: async () => "token",
      socketUrl: () => "wss://example.test/live/list/home",
      snapshotUrl: () => null,
      openSocket: async (_url, _protocols, socketHandlers) => {
        if (!online) throw new Error("offline");
        const socket = { sent: [], handlers: socketHandlers };
        sockets.push(socket);
        const send = (data) => {
          const message = data === "ping" ? data : JSON.parse(data);
          socket.sent.push(message);
          // Nothing new, as an object with this code's schema says it: the waiting writes may go.
          if (message.t === "sync" && message.version !== null) setTimeout(() => socketHandlers.message(JSON.stringify({ ...delta(message.version, message.version, []), n: message.n })), 0);
        };
        return { send, close() {} };
      },
      notify: (message) => notices.push(message),
      tell: (tab, message) => tabs.has(tab) && told.push(message) > 0,
      wipeReplica: async () => {},
      signedOut() {},
      otherPerson() {},
      reload() {},
      schemaMismatch() {},
      caller: async () => ANN,
      savedWrites,
      online: () => online,
    };
    const made = new ObjectLink(SPEC, host);
    made.want("tab");
    const muts = () => sockets.flatMap((socket) => socket.sent.filter((message) => message.t === "mut"));
    const receive = (message) => sockets.at(-1).handlers.message(JSON.stringify(message));
    const late = () => notices.findLast((message) => message.t === "late")?.outcomes;
    return { link: made, sockets, notices, told, tabs, muts, receive, late, close: () => made.close() };
  }
  const file = async () => disk.openReplica(OPEN);

  it("sends a write the browser closed on, under its first ID and time, and confirms it", async () => {
    const before = browser({ online: false });
    await settle();
    const answer = await before.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    expect(answer).toMatchObject({ local: true });
    expect(before.link.pending.ids()).toEqual(["w1"]);
    // The browser closes: nothing of the hub or the holder is left, only the file.
    const after = browser();
    await settle();
    expect(after.link.pending.all().map((entry) => [entry.id, entry.tab])).toEqual([["w1", null]]);
    expect(after.muts()).toEqual([{ t: "mut", id: "w1", method: "items.add", args: { title: "tea" }, now: answer.now }]);
    expect(after.notices.findLast((message) => message.t === "writes")).toMatchObject({ pending: 1, lost: false });
    after.receive(delta(1, 2, [["w1", "ann", "tea", 0, answer.now]], ["w1"]));
    await settle();
    expect(after.link.pending.size).toBe(0);
    expect((await file()).savedWrites.all()).toEqual([]);
    expect(after.late()).toBeUndefined();
  });

  it("tells the next visit about a write the object refused while no tab waited", async () => {
    const before = browser({ online: false });
    await settle();
    await before.link.write({ id: "w1", method: "items.rename", args: { id: "a", title: "oat milk" } }, ANN, "tab");
    const after = browser();
    await settle();
    after.receive({ t: "error", id: "w1", error: { code: "forbidden" } });
    await settle();
    expect(after.late()).toMatchObject([{ id: "w1", method: "items.rename", outcome: "refused", error: { code: "forbidden" } }]);
    expect(after.told).toEqual([]);
    expect(Object.fromEntries((await file()).db.selectArrays("SELECT id, title FROM items"))).toEqual({ a: "milk", b: "eggs" });
    // Still there for a third visit, until the person has seen it.
    const third = browser();
    await settle();
    expect(third.late()).toHaveLength(1);
    third.link.clearLate(["w1"]);
    await settle();
    expect(third.late()).toEqual([]);
    expect((await file()).savedWrites.ended()).toEqual([]);
  });

  it("shows a dismissed record until the replica has forgotten it, so a reload can't bring it back", async () => {
    const before = browser({ online: false });
    await settle();
    await before.link.write({ id: "w1", method: "items.rename", args: { id: "a", title: "oat milk" } }, ANN, "tab");
    const after = browser();
    await settle();
    after.receive({ t: "error", id: "w1", error: { code: "forbidden" } });
    await settle();
    let forget;
    const forgotten = new Promise((resolve) => (forget = resolve));
    const next = browser({ slow: (op) => (op === "clearEnded" ? forgotten : undefined) });
    await settle();
    next.link.clearLate(["w1"]);
    await settle();
    // The browser could close here, with the record still in the file.
    expect((await file()).savedWrites.ended()).toHaveLength(1);
    expect(next.late()).toHaveLength(1);
    forget();
    await settle();
    expect(next.late()).toEqual([]);
    expect((await file()).savedWrites.ended()).toEqual([]);
  });

  it("clears a seen record once a replica is open, when none was at the time", async () => {
    const before = browser({ online: false });
    await settle();
    await before.link.write({ id: "w1", method: "items.rename", args: { id: "a", title: "oat milk" } }, ANN, "tab");
    const after = browser();
    await settle();
    after.receive({ t: "error", id: "w1", error: { code: "forbidden" } });
    await settle();
    // The holder goes; the person dismisses the notice before the next one has the replica.
    after.link.holderChanged();
    after.link.clearLate(["w1"]);
    await settle();
    expect(after.late()).toEqual([]);
    expect((await file()).savedWrites.ended()).toEqual([]);
  });

  it("clears the record when the tab that made a refused write heard of it", async () => {
    const one = browser();
    await settle();
    await one.link.write({ id: "w1", method: "items.rename", args: { id: "a", title: "oat milk" } }, ANN, "tab");
    one.receive({ t: "error", id: "w1", error: { code: "forbidden" } });
    await settle();
    expect(one.told).toEqual([{ t: "settled", object: "list/home", id: "w1", outcome: "refused", error: { code: "forbidden" } }]);
    expect(one.late()).toBeUndefined();
    expect((await file()).savedWrites.ended()).toEqual([]);
  });

  it("drops a saved write past the host's age limit and says so", async () => {
    const before = browser({ online: false });
    await settle();
    await before.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    const after = browser({ savedWrites: { maxAgeMs: -1 } });
    await settle();
    expect(after.muts()).toEqual([]);
    expect(after.link.pending.size).toBe(0);
    expect(after.late()).toMatchObject([{ id: "w1", outcome: "expired" }]);
  });

  it("keeps a new write on a device whose clock is days ahead of the object's", async () => {
    const DAYS = 24 * 60 * 60_000;
    const before = browser();
    await settle();
    before.receive({ t: "authOk", now: Date.now() - 10 * DAYS });
    const answer = await before.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    expect(answer.now).toBeLessThan(Date.now() - 9 * DAYS);
    const after = browser();
    await settle();
    // The object still gets the time as its own clock has it, and nothing more.
    expect(after.muts()).toEqual([{ t: "mut", id: "w1", method: "items.add", args: { title: "tea" }, now: answer.now }]);
    expect(after.late()).toBeUndefined();
  });

  it("keeps every write when it closes, and says so to the tab that waits", async () => {
    const one = browser({ online: false });
    await settle();
    await one.link.write({ id: "heard", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    await one.link.write({ id: "unheard", method: "items.add", args: { title: "jam" } }, ANN, "closed-tab");
    one.link.close();
    await settle();
    expect(one.told).toEqual([{ t: "settled", object: "list/home", id: "heard", outcome: "kept" }]);
    expect((await file()).savedWrites.all().map((entry) => entry.id)).toEqual(["heard", "unheard"]);
    const next = browser();
    await settle();
    expect(next.muts().map((message) => message.id)).toEqual(["heard", "unheard"]);
  });

  it("leaves out a saved write whose tab got no answer and sends it another way", async () => {
    const before = browser({ online: false });
    await settle();
    await before.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    const after = browser();
    after.link.forgetUnanswered(["w1"]);
    await settle();
    expect(after.muts()).toEqual([]);
    expect((await file()).savedWrites.all()).toEqual([]);
    expect(Object.keys(Object.fromEntries((await file()).db.selectArrays("SELECT id, title FROM items")))).toEqual(["a", "b"]);
  });

  it("gives a tab that sends its write again the outcome of the one taken up", async () => {
    const before = browser({ online: false });
    await settle();
    const answer = await before.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    const after = browser();
    await settle();
    await after.link.resend({ id: "w1", method: "items.add", args: { title: "tea" }, now: answer.now }, ANN, "tab");
    after.receive(delta(1, 2, [["w1", "ann", "tea", 0, answer.now]], ["w1"]));
    await settle();
    expect(after.told).toEqual([{ t: "settled", object: "list/home", id: "w1", outcome: "confirmed" }]);
    expect(after.muts()).toHaveLength(1);
  });

  it("keeps a hand-over's list as the truth: a write settled while no holder had the replica is not sent again", async () => {
    const one = browser();
    await settle();
    await one.link.write({ id: "w1", method: "items.add", args: { title: "tea" } }, ANN, "tab");
    expect(one.link.pending.size).toBe(1);
    // The same hub gets a new holder: the link opens the replica a second time.
    one.link.holderChanged();
    await settle();
    expect(one.link.pending.ids()).toEqual(["w1"]);
    expect((await file()).savedWrites.all().map((entry) => entry.id)).toEqual(["w1"]);
  });
});
