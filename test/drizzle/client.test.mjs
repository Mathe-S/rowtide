// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The kit's hooks (src/drizzle/react) over a stand-in for the tab's sync. */

const engine = vi.hoisted(() => ({ started: [], startFails: false, signOutReplicas: vi.fn(async () => "folder") }));
vi.mock("../../src/browser/index.ts", async (original) => ({
  ...(await original()),
  startDeviceSync: (options, host) => {
    if (engine.startFails) throw new Error("no workers here");
    const sync = fakeSync({ options, host });
    engine.started.push(sync);
    return sync;
  },
  signOuts: ({ personKey }) => ({ personKey, signOutReplicas: engine.signOutReplicas }),
}));

const { createClient, createSync } = await import("../../src/drizzle/react/index.ts");
const { kitDefinition } = await import("../workers/kit-definition.mjs");
// Loaded before the first test, which waits only a moment for it.
const { appNames } = await import("../../src/drizzle/browser/index.ts");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function fakeSync(made) {
  const sync = {
    ...made,
    state: { pendingWrites: 0, lost: false, saved: true, holding: true, lastTab: true },
    subscribe: () => () => undefined,
    handles: [],
    open(spec) {
      const listeners = new Set();
      const handle = {
        spec,
        status: { phase: "current", version: 1 },
        instant: spec.instant,
        closed: false,
        subscribe: () => () => undefined,
        onChange: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
        change: (notice) => listeners.forEach((listener) => listener({ version: 2, tables: ["items"], notice })),
        watch(method, args, listener) {
          handle.watching = { method, args, listener };
          return () => undefined;
        },
        write: vi.fn(async () => ({ local: false, reason: "confirmed-only" })),
        query: async () => ({ local: false, reason: "not-ready" }),
        noteWrite: vi.fn(),
        lateOutcomes: () => [],
        onLateOutcomes: () => () => undefined,
        close: () => (handle.closed = true),
      };
      sync.handles.push(handle);
      return handle;
    },
    stop: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
  };
  return sync;
}

const token = (person) => `x.${btoa(JSON.stringify({ sub: person, exp: 9_999_999_999 }))}.x`;
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

let root;
let page;
let asked;
let answer;
let getToken;
let client;

function Page() {
  const { person, name = "home", object = client } = page;
  return createElement(object.SyncProvider, { person }, person === null ? null : createElement(Inside, { name, object }));
}
function Inside({ name, object }) {
  const replica = object.useReplica(name);
  Object.assign(page, { replica, list: object.useQuery(replica, "list"), write: object.useWrite(replica, (end) => page.ends.push(end)), status: object.useStatus(replica) });
  return null;
}
const show = async (props) => {
  Object.assign(page, props);
  await act(async () => root.render(createElement(Page)));
  await settle();
};

beforeEach(() => {
  engine.started = [];
  engine.startFails = false;
  page = { ends: [] };
  asked = [];
  answer = () => ({ ok: true, value: [{ id: "s", title: "server" }], version: 1 });
  getToken = vi.fn(async () => token(page.person));
  client = createClient(kitDefinition, { app: "one", getToken, workers: {}, onProblem: vi.fn() });
  vi.stubGlobal("fetch", async (url, init) => {
    asked.push({ url, person: JSON.parse(atob(init.headers.authorization.split(".")[1])).sub, ...JSON.parse(init.body) });
    return { json: async () => answer(JSON.parse(init.body)) };
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  engine.signOutReplicas.mockClear();
});

/** What the page sends from now on, each answered or lost by the test. */
const heldBack = () => {
  const sent = [];
  vi.stubGlobal(
    "fetch",
    (_url, { headers, body, signal }) =>
      new Promise((resolve, lose) => sent.push({ person: JSON.parse(atob(headers.authorization.split(".")[1])).sub, ...JSON.parse(body), signal, lose, answer: (said) => resolve({ json: async () => said }) })),
  );
  return sent;
};
/** Past the wait before a second try. */
const retried = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 1_050))));
const MAYBE = { ok: false, error: { code: "unavailable", data: expect.stringContaining("may not") }, undone: false };

describe("useReplica and useQuery", () => {
  it("open the object and show what its replica answers", async () => {
    await show({ person: "owner1" });
    const [sync] = engine.started;
    expect(sync.options.person).toBe("owner1");
    expect(sync.handles[0].spec).toMatchObject({ kind: "kit", name: "home", instant: ["add"] });
    expect(page.list).toEqual({ value: undefined, error: null, from: null });
    await act(async () => sync.handles[0].watching.listener({ local: true, value: [{ id: "a" }], tables: ["items"], version: 1 }));
    expect(page.list).toEqual({ value: [{ id: "a" }], error: null, from: "replica" });
    expect(asked).toEqual([]);
    expect(page.status).toEqual({ phase: "current", version: 1, waiting: 0, lost: false, saved: true, holding: true });
  });

  it("ask the server when the replica can't answer, and again after a change", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    await act(async () => handle.watching.listener({ local: false, reason: "unruled" }));
    await settle();
    expect(asked).toEqual([{ url: "/live/kit/home/call", person: "owner1", method: "list", args: null }]);
    expect(page.list).toMatchObject({ value: [{ id: "s", title: "server" }], from: "server" });
    answer = () => ({ error: { code: "forbidden" } });
    await act(async () => handle.change());
    await settle();
    expect(page.list).toEqual({ value: undefined, error: { code: "forbidden" }, from: "server" });
  });

  it("keep what was shown while the server is asked and when it can't be reached, and not once it is refused", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const tell = (given) => act(async () => handle.watching.listener(given));
    await tell({ local: true, value: ["kept"], tables: ["items"], version: 1 });
    const answers = [];
    vi.stubGlobal("fetch", () => new Promise((resolve, reject) => answers.push({ reject, resolve: (body) => resolve({ json: async () => body }) })));
    await tell({ local: false, reason: "unavailable" });
    await settle();
    expect(page.list).toMatchObject({ value: ["kept"], error: null });
    answers[0].reject(new TypeError("down"));
    await settle();
    expect(page.list).toEqual({ value: ["kept"], error: { code: "unavailable" }, from: "server" });
    // Back on the replica, and off again: what the server said the time before is old.
    await tell({ local: true, value: ["newer"], tables: ["items"], version: 2 });
    await tell({ local: false, reason: "unavailable" });
    await settle();
    expect(page.list).toMatchObject({ value: ["newer"], error: null });
    answers[1].resolve({ error: { code: "forbidden" } });
    await settle();
    expect(page.list).toEqual({ value: undefined, error: { code: "forbidden" }, from: "server" });
    await act(async () => handle.change());
    await settle();
    answers[2].reject(new TypeError("down"));
    await settle();
    expect(page.list).toEqual({ value: undefined, error: { code: "unavailable" }, from: "server" });
  });

  it("ask every so often while the connection is down, and not when changes are told", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const every = vi.spyOn(globalThis, "setInterval");
    await act(async () => handle.watching.listener({ local: false, reason: "unruled" }));
    await settle();
    expect(every.mock.calls.filter(([, ms]) => ms === 15_000)).toEqual([]);
    await act(async () => handle.watching.listener({ local: false, reason: "unavailable" }));
    await settle();
    const [[ask]] = every.mock.calls.filter(([, ms]) => ms === 15_000);
    const before = asked.length;
    await act(async () => void ask());
    await settle();
    expect(asked).toHaveLength(before + 1);
    every.mockRestore();
  });

  it("ask one question at a time, and once more for all that changed meanwhile", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const waiting = [];
    vi.stubGlobal("fetch", () => new Promise((resolve) => waiting.push((value) => resolve({ json: async () => ({ ok: true, value, version: 1 }) }))));
    await act(async () => handle.watching.listener({ local: false, reason: "unruled" }));
    await settle();
    await act(async () => (handle.change(), handle.change()));
    await settle();
    expect(waiting).toHaveLength(1);
    waiting[0]("old");
    await settle();
    expect([page.list.value, waiting.length]).toEqual(["old", 2]);
    waiting[1]("new");
    await settle();
    expect([page.list.value, waiting.length]).toEqual(["new", 2]);
  });

  it("ask again only for a change to a table the method read", async () => {
    answer = () => ({ ok: true, value: [], version: 1, tables: ["audit"] });
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    await act(async () => handle.watching.listener({ local: false, reason: "unruled" }));
    await settle();
    for (const [notice, count] of [[["items"], 1], [["items", "audit"], 2], [undefined, 3]]) {
      await act(async () => handle.change(notice));
      await settle();
      expect(asked).toHaveLength(count);
    }
  });

  it("give a replica that is opening a moment before they ask the server", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    await act(async () => handle.watching.listener({ local: false, reason: "not-ready" }));
    await settle();
    expect(asked).toEqual([]);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 1_050))));
    expect(asked).toHaveLength(1);
    await act(async () => handle.watching.listener({ local: true, value: [], tables: ["items"], version: 1 }));
    expect(page.list.from).toBe("replica");
  });

  it("ask every so often while a replica stays unopened, as nothing tells of changes", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const every = vi.spyOn(globalThis, "setInterval");
    await act(async () => handle.watching.listener({ local: false, reason: "not-ready" }));
    const [[ask]] = every.mock.calls.filter(([, ms]) => ms === 15_000);
    await act(async () => void ask());
    await settle();
    expect(asked).toHaveLength(1);
    every.mockRestore();
  });

  it("give up on a request that hangs, and ask again at the next change", async () => {
    const within = vi.spyOn(AbortSignal, "timeout");
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const sent = heldBack();
    await act(async () => handle.watching.listener({ local: false, reason: "unruled" }));
    await settle();
    expect(within).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(sent[0].signal).toBe(within.mock.results[0].value);
    sent[0].lose(new DOMException("too long", "TimeoutError"));
    await settle();
    expect(page.list.error).toEqual({ code: "unavailable" });
    await act(async () => handle.change());
    await settle();
    expect(sent).toHaveLength(2);
    within.mockRestore();
  });

  it("without a hub, ask again after the page's own write and when the tab is looked at", async () => {
    engine.startFails = true;
    await show({ person: "owner1" });
    const lists = () => asked.filter(({ method }) => method === "list").length;
    expect(lists()).toBe(1);
    await act(async () => void (await page.write("clear")));
    await settle();
    expect(lists()).toBe(2);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(lists()).toBe(3);
  });

  it("renew a token that ran out, once", async () => {
    engine.startFails = true;
    answer = () => (getToken.mock.calls.some(([{ forceRefresh }]) => forceRefresh) ? { ok: true, value: ["fresh"], version: 1 } : { error: { code: "token_expired" } });
    await show({ person: "owner1" });
    expect(page.list.value).toEqual(["fresh"]);
    asked = [];
    answer = () => ({ error: { code: "token_expired" } });
    expect(await page.write("clear")).toMatchObject({ ok: false, error: { code: "token_expired" } });
    expect(asked.filter(({ method }) => method === "clear")).toHaveLength(2);
  });

  it("read from the server when sync can't start here", async () => {
    engine.startFails = true;
    await show({ person: "owner1" });
    expect(page.list).toMatchObject({ from: "server", value: [{ id: "s", title: "server" }] });
    expect(await page.write("add", { id: "a", title: "x" })).toMatchObject({ ok: true, instant: false });
  });

  it("read from the server when the object's code can't be loaded", async () => {
    let loads = 0;
    const late = createClient(async () => {
      if (loads++ === 0) throw new Error("offline");
      return kitDefinition;
    }, { app: "one", getToken, workers: {} });
    await show({ person: "owner1", object: late });
    expect(page.list.from).toBe("server");
    await act(async () => page.replica.reopen());
    await settle();
    expect(engine.started[0].handles).toHaveLength(1);
  });

  it("close the replica before another opens, and open one again on request", async () => {
    await show({ person: "owner1" });
    await show({ name: "away" });
    const { handles } = engine.started[0];
    expect(handles.map(({ spec, closed }) => [spec.name, closed])).toEqual([["home", true], ["away", false]]);
    await act(async () => page.replica.reopen());
    await settle();
    expect(handles.map(({ closed }) => closed)).toEqual([true, true, false]);
  });
});

describe("another person", () => {
  it("gets a sync and tokens of their own", async () => {
    await show({ person: "owner1" });
    await show({ person: "guest1" });
    const [first, second] = engine.started;
    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.options.person).toBe("guest1");
    await page.write("clear");
    expect(asked.at(-1).person).toBe("guest1");
  });

  it.each([
    ["the next person", () => show({ person: "guest1" })],
    ["no one, and then the next person", async () => (await show({ person: null }), show({ person: "guest1" }))],
    ["no one", () => show({ person: null })],
  ])("never sends the write of the one before: its answer was lost, and there is %s", async (_who, next) => {
    await show({ person: "owner1" });
    const sent = heldBack();
    const done = page.write("clear");
    await settle();
    await next();
    sent[0].lose(new TypeError("network changed"));
    await retried();
    expect(await done).toEqual(MAYBE);
    expect(sent.filter(({ method }) => method === "clear").map(({ person }) => person)).toEqual(["owner1"]);
  });

  it("never sends the write of the one before: their replica hadn't answered", async () => {
    await show({ person: "owner1" });
    let stopped;
    engine.started[0].handles[0].write.mockImplementation(() => new Promise((resolve) => (stopped = resolve)));
    const done = page.write("add", { id: "a", title: "owner's" });
    await settle();
    await show({ person: "guest1" });
    // What a tab answers for a call that its stop ended: the hub may have sent it.
    stopped({ local: false, reason: "unavailable" });
    expect(await done).toEqual(MAYBE);
    expect(asked.filter(({ method }) => method === "add")).toEqual([]);
  });

  it("who signed in from another tab isn't who this page writes as", async () => {
    await show({ person: "owner1" });
    getToken.mockImplementation(async () => token("guest1"));
    expect(await page.write("clear")).toEqual({ ok: false, error: { code: "unauthenticated" }, undone: false });
    expect(asked).toEqual([]);
  });

  it("isn't shown what a query answered the one before, without sync", async () => {
    engine.startFails = true;
    answer = () => ({ ok: true, value: ["owner1's private row"], version: 1 });
    await show({ person: "owner1" });
    expect(page.list.value).toEqual(["owner1's private row"]);
    const sent = heldBack();
    await show({ person: "guest1" });
    expect([sent.at(-1).person, page.list.value]).toEqual(["guest1", undefined]);
    sent.at(-1).lose(new TypeError("offline"));
    await settle();
    expect(page.list).toEqual({ value: undefined, error: { code: "unavailable" }, from: "server" });
  });

  it("is no one: nothing runs, and nothing is asked", async () => {
    await show({ person: null });
    expect([engine.started.length, asked.length, getToken.mock.calls.length]).toEqual([0, 0, 0]);
  });
});

describe("useWrite", () => {
  it("ends with the server's word on an instant write", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const shown = vi.fn();
    let settleWrite;
    handle.write.mockImplementation(async () => ({ local: true, value: null, settled: new Promise((resolve) => (settleWrite = resolve)) }));
    const done = page.write("add", { id: "a", title: "x" }, { onShown: shown });
    await settle();
    expect(shown).toHaveBeenCalledOnce();
    expect(page.ends).toEqual([]);
    settleWrite({ outcome: "refused", error: { code: "invalid_args", data: "No." } });
    expect(await done).toEqual({ ok: false, error: { code: "invalid_args", data: "No." }, undone: true });
    expect(page.ends).toHaveLength(1);
  });

  it("says when a write may not have been saved, or was too old", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const ending = async (outcome) => {
      handle.write.mockImplementation(async () => ({ local: true, value: 1, settled: Promise.resolve({ outcome }) }));
      return page.write("add", { id: "a", title: "x" });
    };
    expect(await ending("confirmed")).toEqual({ ok: true, value: 1, instant: true });
    expect(await ending("kept")).toEqual({ ok: true, value: 1, instant: true, kept: true });
    expect(await ending("unknown")).toMatchObject({ ok: false, undone: false, error: { code: "unavailable" } });
    expect(await ending("expired")).toMatchObject({ ok: false, undone: true, error: { code: "conflict" } });
  });

  it("never sends a write twice: one refused past the limits stays here", async () => {
    await show({ person: "owner1" });
    engine.started[0].handles[0].write.mockImplementation(async () => ({ local: false, reason: "lost" }));
    expect(await page.write("add", { id: "a", title: "x" })).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(asked).toEqual([]);
  });

  it("answers, and doesn't throw, when the server can't be reached", async () => {
    await show({ person: "owner1" });
    const sent = [];
    vi.stubGlobal("fetch", async (_url, init) => (sent.push(JSON.parse(init.body)), Promise.reject(new TypeError("offline"))));
    // It may have run, and only its answer was lost.
    expect(await page.write("clear")).toEqual({ ok: false, error: { code: "unavailable", data: expect.stringContaining("may not") }, undone: false });
    expect(sent.map(({ method }) => method)).toEqual(["clear", "clear"]);
    expect(sent[0].mutationId).toBe(sent[1].mutationId);
    getToken.mockRejectedValue(new Error("offline"));
    await show({ person: "guest1" });
    expect(await page.write("clear")).toEqual({ ok: false, error: { code: "unavailable" }, undone: false });
    expect(sent).toHaveLength(2);
  });

  it("tells the replica's side how one ended that it sent itself, and not of those the replica sent", async () => {
    await show({ person: "owner1" });
    const [handle] = engine.started[0].handles;
    const noted = () => handle.noteWrite.mock.calls.splice(0);
    const made = { method: "clear", args: null, madeAt: expect.any(Number) };
    answer = () => ({ ok: true, value: 3, version: 1 });
    await page.write("clear");
    expect(noted()).toEqual([[made, { outcome: "confirmed" }]]);
    answer = () => ({ error: { code: "forbidden", data: "Only the owner clears it." } });
    await page.write("clear");
    expect(noted()).toEqual([[made, { outcome: "refused", error: { code: "forbidden", data: "Only the owner clears it." } }]]);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    await page.write("clear");
    expect(noted()).toEqual([[made, { outcome: "unknown", error: MAYBE.error }]]);
    handle.write.mockImplementation(async () => ({ local: false, reason: "lost" }));
    await page.write("add", { id: "a", title: "x" });
    expect(noted()).toEqual([[{ ...made, method: "add", args: { id: "a", title: "x" } }, { outcome: "refused", error: { code: "unavailable" } }]]);
    handle.write.mockImplementation(async () => ({ local: true, value: null, settled: Promise.resolve({ outcome: "refused", error: { code: "conflict" } }) }));
    await page.write("add", { id: "a", title: "x" });
    expect(noted()).toEqual([]);
  });

  it("ends well when the answer was lost and the second try finds it", async () => {
    await show({ person: "owner1" });
    let tries = 0;
    vi.stubGlobal("fetch", async () => (tries++ ? { json: async () => ({ ok: true, value: 3, version: 1 }) } : Promise.reject(new TypeError("lost"))));
    expect(await page.write("clear")).toEqual({ ok: true, value: 3, instant: false });
  });
});

describe("a second try that is refused", () => {
  const secondTry = async (said) => {
    await show({ person: "owner1" });
    const sent = heldBack();
    const done = page.write("clear");
    await settle();
    sent[0].lose(new TypeError("lost"));
    await retried();
    sent[1].answer(said);
    return done;
  };

  it("is a refusal when the object found that the first hadn't run", async () => {
    const error = { code: "forbidden", data: "Only the owner clears it." };
    expect(await secondTry({ error, ran: false })).toEqual({ ok: false, error, undone: false });
  });

  it("may have been saved when it was turned down before that", async () => {
    expect(await secondTry({ error: { code: "forbidden" } })).toEqual(MAYBE);
  });
});

describe("signOut", () => {
  it("asks before it loses waiting writes, and then deletes the replicas", async () => {
    await show({ person: "owner1" });
    const [sync] = engine.started;
    sync.state = { ...sync.state, pendingWrites: 2 };
    const confirm = vi.fn(() => false);
    expect(await client.signOut({ confirm })).toBe(false);
    expect(confirm).toHaveBeenCalledWith(2);
    expect(sync.signOut).not.toHaveBeenCalled();
    expect(await client.signOut({ confirm: () => true })).toBe(true);
    expect(sync.signOut).toHaveBeenCalledOnce();
  });

  it("deletes them also when sync never started", async () => {
    engine.startFails = true;
    await show({ person: "owner1" });
    expect(await client.signOut()).toBe(true);
    expect(engine.signOutReplicas).toHaveBeenCalledExactlyOnceWith("owner1", null);
  });

  it("deletes them also while sync is still loading, which then doesn't start", async () => {
    page.person = "owner1";
    act(() => root.render(createElement(Page)));
    expect(await client.signOut()).toBe(true);
    await settle();
    expect(engine.signOutReplicas).toHaveBeenCalledExactlyOnceWith("owner1", null);
    expect(engine.started).toEqual([]);
    // Signed in again.
    await show({ person: null });
    await show({ person: "owner1" });
    expect(engine.started).toHaveLength(1);
  });

  it("deletes them also when the provider went first, by who was last seen here", async () => {
    expect(await client.signOut()).toBe(true);
    expect(engine.signOutReplicas).not.toHaveBeenCalled();
    const saved = { [appNames("one").signOut.personKey]: "owner1" };
    vi.stubGlobal("localStorage", { getItem: (key) => saved[key] ?? null });
    expect(await client.signOut()).toBe(true);
    expect(engine.signOutReplicas).toHaveBeenCalledExactlyOnceWith("owner1", null);
  });
});

it("one sync serves several kinds of object", async () => {
  const sync = createSync({ app: "one", getToken, workers: {} });
  const [one, two] = [createClient(kitDefinition, sync), createClient({ ...kitDefinition, kind: "other" }, sync)];
  expect(one.SyncProvider).toBe(two.SyncProvider);
  await show({ person: "owner1", object: two });
  expect(engine.started[0].handles[0].spec.kind).toBe("other");
});
