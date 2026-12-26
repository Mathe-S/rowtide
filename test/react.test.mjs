// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replicaReader, useReplicaQuery, useReplicaStatus, useReplicaWrite, useHeldTooLong, useLateOutcomes, useLeaveWarning, useScope, useSyncState } from "../src/react/index.ts";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** A stand-in for the tab's handle to one replica. */
function fakeHandle(status = { phase: "connecting", version: null }) {
  const handle = {
    key: "list/home",
    status,
    instant: ["rename"],
    statusListeners: new Set(),
    changeListeners: new Set(),
    watches: [],
    writes: [],
    subscribe(listener) {
      handle.statusListeners.add(listener);
      return () => handle.statusListeners.delete(listener);
    },
    onChange(listener) {
      handle.changeListeners.add(listener);
      return () => handle.changeListeners.delete(listener);
    },
    query: async () => ({ local: false, reason: "not-ready" }),
    watch(method, args, listener) {
      const watch = { method, args, listener, stopped: false };
      handle.watches.push(watch);
      return () => {
        watch.stopped = true;
      };
    },
    write: async (method, args) => {
      let settle;
      const settled = new Promise((resolve) => {
        settle = resolve;
      });
      handle.writes.push({ method, args, settle });
      return { local: true, value: null, settled };
    },
    close() {},
    move(next) {
      handle.status = next;
      for (const listener of handle.statusListeners) listener(next);
    },
    change(change) {
      for (const listener of handle.changeListeners) listener(change);
    },
  };
  return handle;
}

const local = (value, version) => ({ local: true, value, tables: ["items"], version });

let container;
let root;
let seen;

function Probe({ use }) {
  seen.push(use());
  return null;
}
const render = (use) => act(() => root.render(createElement(Probe, { use })));
const last = () => seen.at(-1);

beforeEach(() => {
  seen = [];
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useScope", () => {
  /** Parts as a tab hands them out: one state each, told to whoever listens. */
  const parts = () => {
    const uses = [];
    return {
      uses,
      holdScope(ref) {
        const use = { ref, released: 0, listeners: new Set(), state: { ready: false, refused: null } };
        uses.push(use);
        return {
          get state() {
            return use.state;
          },
          subscribe(listener) {
            use.listeners.add(listener);
            return () => use.listeners.delete(listener);
          },
          release: () => void use.released++,
        };
      },
      tell(use, state) {
        use.state = state;
        for (const listener of use.listeners) listener(state);
      },
    };
  };

  it("uses the part while the component is there, and says when it is ready or refused", () => {
    const replica = parts();
    render(() => useScope(replica, "project", { id: "p" }));
    expect(replica.uses.map(({ ref }) => ref)).toEqual([{ scope: "project", args: { id: "p" } }]);
    expect(last()).toEqual({ ready: false, refused: null });
    act(() => replica.tell(replica.uses[0], { ready: true, refused: null }));
    expect(last()).toEqual({ ready: true, refused: null });
    // New arguments of the same worth are the same part.
    render(() => useScope(replica, "project", { id: "p" }));
    expect(replica.uses).toHaveLength(1);
    act(() => root.render(null));
    expect(replica.uses[0]).toMatchObject({ released: 1, listeners: new Set() });
  });

  it("moves to other arguments without a moment of the old part's state", () => {
    const replica = parts();
    render(() => useScope(replica, "project", "p"));
    act(() => replica.tell(replica.uses[0], { ready: true, refused: null }));
    const before = seen.length;
    render(() => useScope(replica, "project", "q"));
    expect(seen.slice(before).every(({ ready }) => !ready)).toBe(true);
    expect(replica.uses.map(({ ref, released }) => [ref.args, released])).toEqual([["p", 1], ["q", 0]]);
    act(() => replica.tell(replica.uses[1], { ready: false, refused: "invalid_args" }));
    expect(last()).toEqual({ ready: false, refused: "invalid_args" });
  });

  it("waits for a replica, and on the server is still loading", () => {
    render(() => useScope(null, "project"));
    expect(last()).toEqual({ ready: false, refused: null });
    const Show = () => String(useScope(parts(), "project").ready);
    expect(renderToString(createElement(Show))).toBe("false");
  });
});

describe("a replica's reader", () => {
  it("knows the newest version a change named before the status shows it", () => {
    const handle = fakeHandle({ phase: "current", version: 4 });
    const reader = replicaReader(handle);
    expect(reader.heard()).toEqual({ version: 4, unversionedAt: null });
    handle.change({ tables: ["items"], version: 6 });
    expect(reader.heard().version).toBe(6);
    handle.change({ tables: ["items"], version: null });
    expect(reader.heard().unversionedAt).not.toBeNull();
    handle.move({ phase: "current", version: 7 });
    expect(reader.heard().version).toBe(7);
  });

  it("passes on what the server's commits wrote, not the replica's tables", () => {
    const handle = fakeHandle();
    const heard = [];
    const stop = replicaReader(handle).onChange((changed, version) => heard.push([changed, version]));
    handle.change({ tables: ["items"], version: 3, notice: ["lists"] });
    handle.change({ tables: ["items"], version: null });
    stop();
    handle.change({ tables: ["items"], version: 4 });
    expect(heard).toEqual([
      [["lists"], 3],
      [undefined, undefined],
    ]);
  });

  it("resolves `reached` at the version, when syncing stops, or after the wait", async () => {
    vi.useFakeTimers();
    const handle = fakeHandle({ phase: "current", version: 2 });
    const reader = replicaReader(handle, { reachedTimeoutMs: 500 });
    const done = [];
    void reader.reached(2).then(() => done.push("now"));
    void reader.reached(3).then(() => done.push("version"));
    void reader.reached(9).then(() => done.push("timeout"));
    await Promise.resolve();
    expect(done).toEqual(["now"]);
    handle.move({ phase: "current", version: 3 });
    await Promise.resolve();
    expect(done).toEqual(["now", "version"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toEqual(["now", "version", "timeout"]);
    // One subscription is the reader's own `onChange`; every `reached` cleaned up.
    expect(handle.statusListeners.size).toBe(0);

    const stopped = replicaReader(fakeHandle({ phase: "forbidden", version: 1 }));
    await expect(stopped.reached(5)).resolves.toBeUndefined();
  });
});

describe("the hooks on a server", () => {
  it("answer null and touch no browser global", () => {
    const handle = fakeHandle({ phase: "current", version: 2 });
    const reader = replicaReader(handle);
    const sync = { state: { status: "ready" }, subscribe: () => () => {} };
    const windowBefore = globalThis.window;
    // Server rendering has no `window`: reading one would throw here.
    vi.stubGlobal("window", undefined);
    try {
      const out = [];
      function Page() {
        out.push(useSyncState(sync), useReplicaStatus(reader), useReplicaQuery(reader, "list", {}), useHeldTooLong("waiting", 10), useReplicaWrite(reader).pending);
        useLeaveWarning(true);
        return createElement("p", null, "ok");
      }
      expect(renderToString(createElement(Page))).toBe("<p>ok</p>");
      expect(out).toEqual([null, null, null, false, 0]);
      expect(handle.watches).toEqual([]);
    } finally {
      vi.stubGlobal("window", windowBefore);
    }
  });
});

describe("the hooks in a tab", () => {
  it("follow the client's state and a replica's status, and stop listening on unmount", async () => {
    const listeners = new Set();
    const sync = {
      state: { status: "starting" },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const handle = fakeHandle();
    const reader = replicaReader(handle);
    await render(() => [useSyncState(sync)?.status, useReplicaStatus(reader)?.phase, useSyncState(null), useReplicaStatus(null)]);
    expect(last()).toEqual(["starting", "connecting", null, null]);
    await act(() => {
      sync.state = { status: "ready" };
      for (const listener of listeners) listener(sync.state);
      handle.move({ phase: "current", version: 5 });
    });
    expect(last()).toEqual(["ready", "current", null, null]);
    act(() => root.unmount());
    expect(listeners.size).toBe(0);
    expect(handle.statusListeners.size).toBe(0);
    root = createRoot(container);
  });

  it("show the writes that ended while no tab waited, and clear them when the person has seen them", async () => {
    const listeners = new Set();
    const cleared = [];
    const late = { id: "w1", method: "rename", madeAt: 1, endedAt: 2, outcome: "refused", error: { code: "forbidden" } };
    const source = {
      lateOutcomes: [],
      onLateOutcomes(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      clearLateOutcomes: (ids) => cleared.push(ids),
    };
    let clear;
    await render(() => {
      const held = useLateOutcomes(source);
      clear = held.clear;
      return [held.outcomes, useLateOutcomes(null).outcomes];
    });
    expect(last()).toEqual([[], []]);
    await act(() => {
      source.lateOutcomes = [late];
      for (const listener of listeners) listener(source.lateOutcomes);
    });
    expect(last()).toEqual([[late], []]);
    clear(["w1"]);
    clear();
    expect(cleared).toEqual([["w1"], undefined]);
    act(() => root.unmount());
    expect(listeners.size).toBe(0);
    root = createRoot(container);
  });

  it("keep a query current, never step back, and show no answer to another question", async () => {
    const handle = fakeHandle();
    const reader = replicaReader(handle);
    let args = { list: "a" };
    const use = () => useReplicaQuery(reader, "items", args);
    await render(use);
    expect(last()).toBeNull();
    expect(handle.watches).toHaveLength(1);
    await act(() => handle.watches[0].listener(local(["milk"], 5)));
    expect(last()).toEqual(local(["milk"], 5));
    // An answer from before the one shown.
    await act(() => handle.watches[0].listener(local([], 4)));
    expect(last()).toEqual(local(["milk"], 5));
    await act(() => handle.watches[0].listener(local(["milk", "tea"], 6)));
    expect(last().value).toEqual(["milk", "tea"]);
    // Another opening of the replica counts from its saved version.
    await act(() => handle.watches[0].listener({ ...local(["milk", "tea", "jam"], 5), point: { opening: 2, changes: 0 } }));
    expect(last().value).toEqual(["milk", "tea", "jam"]);
    // The replica stops answering: the caller asks the server.
    await act(() => handle.watches[0].listener({ local: false, reason: "unavailable" }));
    expect(last()).toEqual({ local: false, reason: "unavailable" });

    const renders = seen.length;
    args = { list: "a" };
    await render(use);
    // Equal arguments: the same watch.
    expect(handle.watches).toHaveLength(1);
    expect(seen.length).toBe(renders + 1);

    args = { list: "b" };
    await render(use);
    expect(last()).toBeNull();
    expect(handle.watches[0].stopped).toBe(true);
    expect(handle.watches[1].args).toEqual({ list: "b" });
    // The other list is at an older version than the first list's answer: still shown.
    await act(() => handle.watches[1].listener(local(["nails"], 2)));
    expect(last()).toEqual(local(["nails"], 2));
    act(() => root.unmount());
    expect(handle.watches[1].stopped).toBe(true);
    root = createRoot(container);
  });

  it("count writes until they settle, and answer not-ready without a replica", async () => {
    const handle = fakeHandle();
    const reader = replicaReader(handle);
    let api;
    await render(() => (api = useReplicaWrite(reader)).pending);
    let result;
    await act(async () => {
      result = await api.write("rename", { title: "Home" });
    });
    expect(result.local).toBe(true);
    expect(last()).toBe(1);
    await act(async () => handle.writes[0].settle({ outcome: "refused", error: { code: "forbidden", message: "no" } }));
    expect(last()).toBe(0);
    await expect(result.settled).resolves.toEqual({ outcome: "refused", error: { code: "forbidden", message: "no" } });

    let none;
    await render(() => (none = useReplicaWrite(null)).pending);
    await expect(none.write("rename", {})).resolves.toEqual({ local: false, reason: "not-ready" });

    // A write still waiting when the component goes sets no state afterwards.
    await render(() => (api = useReplicaWrite(reader)).pending);
    await act(async () => {
      await api.write("rename", { title: "Later" });
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => root.unmount());
    await handle.writes[1].settle({ outcome: "confirmed" });
    await Promise.resolve();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    root = createRoot(container);
  });

  it("say when a passing state has lasted too long, and start over when it changes", async () => {
    vi.useFakeTimers();
    let state = "waiting";
    const use = () => useHeldTooLong(state, 1_000);
    await render(use);
    expect(last()).toBe(false);
    await act(() => vi.advanceTimersByTime(999));
    expect(last()).toBe(false);
    state = "starting";
    await render(use);
    await act(() => vi.advanceTimersByTime(999));
    expect(last()).toBe(false);
    await act(() => vi.advanceTimersByTime(1));
    expect(last()).toBe(true);
    state = null;
    await render(use);
    expect(last()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ask before leaving only while told to", async () => {
    let on = true;
    const use = () => useLeaveWarning(on);
    await render(use);
    const leaving = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leaving()).toBe(true);
    on = false;
    await render(use);
    expect(leaving()).toBe(false);
  });
});
