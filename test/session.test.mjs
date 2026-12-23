import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Backoff, objectPath, sameOriginUrl, socketUrl, TokenRefresh, TokenSource } from "../src/browser/index.ts";

// Tokens here are opaque strings: the host alone says when one expires.
const expiries = new Map();
const issue = (name, expiresAt) => {
  expiries.set(name, expiresAt);
  return name;
};
const expiryOf = (token) => expiries.get(token) ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  expiries.clear();
});
afterEach(() => vi.useRealTimers());

describe("a token source", () => {
  it("asks once for many connections, reuses a good token and forces its first ask", async () => {
    const asked = [];
    const fresh = [];
    const source = new TokenSource(
      async (force) => {
        asked.push(force);
        return issue(`t${asked.length}`, Date.now() + 3_600_000);
      },
      { now: () => Date.now(), expiryOf, fresh: (token) => fresh.push(token) },
    );
    expect(await Promise.all([source.get(), source.get()])).toEqual(["t1", "t1"]);
    expect(await source.get()).toBe("t1");
    expect(asked).toEqual([true]);
    expect(fresh).toEqual(["t1"]);
    // Under 90 s left: asked again, without forcing.
    vi.setSystemTime(Date.now() + 3_600_000 - 80_000);
    expect(await source.get()).toBe("t2");
    expect(asked).toEqual([true, false]);
  });

  it("hands a refresh the newer token another connection already fetched", async () => {
    let asks = 0;
    const source = new TokenSource(async () => issue(`t${++asks}`, Date.now() + asks * 3_600_000), { now: () => Date.now(), expiryOf });
    const old = issue("old", Date.now() + 30_000);
    expect(await source.get()).toBe("t1");
    expect(await source.get({ newerThan: old })).toBe("t1");
    expect(await source.get({ newerThan: "t1" })).toBe("t2");
    expect(await source.get({ force: true })).toBe("t3");
    expect(asks).toBe(3);
  });

  it("keeps nothing after signing out or being told to forget", async () => {
    let signedIn = true;
    let asks = 0;
    const source = new TokenSource(async () => (asks++, signedIn ? issue(`t${asks}`, Date.now() + 3_600_000) : null), { now: () => Date.now(), expiryOf });
    expect(await source.get()).toBe("t1");
    source.forget();
    expect(await source.get()).toBe("t2");
    signedIn = false;
    expect(await source.get({ force: true })).toBeNull();
    expect(await source.get()).toBeNull();
  });

  it("told to forget, drops the ask that is out: the next one asks anew, and the late answer isn't kept", async () => {
    const answers = [];
    const source = new TokenSource(() => new Promise((resolve) => answers.push(resolve)), { now: () => Date.now(), expiryOf });
    const before = source.get();
    source.forget();
    const after = source.get();
    expect(answers).toHaveLength(2);
    answers[1](issue("ben's", Date.now() + 3_600_000));
    expect(await after).toBe("ben's");
    answers[0](issue("ada's", Date.now() + 3_600_000));
    expect(await before).toBe("ada's");
    expect(await source.get()).toBe("ben's");
  });
});

describe("a token refresh", () => {
  function connection(newer) {
    const state = { open: true, sent: [], signedOut: 0, asked: [] };
    const refresh = new TokenRefresh({
      expiryOf,
      newer: (token) => {
        state.asked.push(token);
        return newer(token);
      },
      open: () => state.open,
      send: (token) => state.sent.push(token),
      signedOut: () => state.signedOut++,
      beforeExpiryMs: 60_000,
      atLeastAfterMs: 30_000,
    });
    return { state, refresh };
  }

  it("sends a fresh token a minute before expiry, then schedules the next", async () => {
    const { state, refresh } = connection(async () => issue("second", Date.now() + 600_000));
    refresh.schedule(issue("first", Date.now() + 300_000));
    await vi.advanceTimersByTimeAsync(239_999);
    expect(state.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sent).toEqual(["second"]);
    await vi.advanceTimersByTimeAsync(540_000);
    expect(state.asked).toEqual(["first", "second"]);
  });

  it("asks again after a pause while no one answers, and sends nothing meanwhile", async () => {
    let answers = false;
    const { state, refresh } = connection(async () => {
      if (!answers) throw new Error("no tab answered");
      return issue("second", Date.now() + 600_000);
    });
    refresh.schedule(issue("first", Date.now() + 61_000));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.asked).toEqual(["first"]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.asked).toEqual(["first"]);
    answers = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(state.asked).toEqual(["first", "first"]);
    expect(state.sent).toEqual(["second"]);
    expect(state.signedOut).toBe(0);
  });

  it("reports a sign-out instead of sending, and stops", async () => {
    const { state, refresh } = connection(async () => null);
    refresh.schedule(issue("first", Date.now() + 61_000));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(state).toMatchObject({ sent: [], signedOut: 1, asked: ["first"] });
  });

  it("does nothing once the connection closed or it was cleared", async () => {
    const closed = connection(async () => issue("second", Date.now() + 600_000));
    closed.refresh.schedule(issue("first", Date.now() + 61_000));
    closed.state.open = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(closed.state).toMatchObject({ sent: [], signedOut: 0, asked: ["first"] });

    const cleared = connection(async () => issue("third", Date.now() + 600_000));
    cleared.refresh.schedule(issue("first", Date.now() + 61_000));
    cleared.refresh.clear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(cleared.state.asked).toEqual([]);
  });

  it("waits for the end of a token that is good for longer than a timer can wait", async () => {
    const days = 24 * 3_600_000;
    const { state, refresh } = connection(async () => issue(`t${state.asked.length}`, Date.now() + 60 * days));
    refresh.schedule(issue("first", Date.now() + 60 * days));
    await vi.advanceTimersByTimeAsync(60 * days - 60_001);
    expect(state.asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sent).toEqual(["t1"]);
    await vi.advanceTimersByTimeAsync(days);
    expect(state.asked).toEqual(["first"]);
  });

  it("pauses between refreshes when every token reads as about to expire, and skips one it can't read", async () => {
    const { state, refresh } = connection(async () => issue(`t${state.asked.length}`, Date.now() + 1_000));
    refresh.schedule(issue("first", Date.now() + 1_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.sent).toEqual(["t1"]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.sent).toEqual(["t1"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sent).toEqual(["t1", "t2"]);
    refresh.schedule("unreadable");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(state.sent).toEqual(["t1", "t2"]);
  });
});

describe("endpoints", () => {
  it("builds an object's socket URL on the page's host, or on a host the application names", () => {
    const path = objectPath({ kind: "list", name: "home 1/2" });
    expect(path).toBe("/live/list/home%201%2F2");
    expect(socketUrl(path, "https://app.example")).toBe("wss://app.example/live/list/home%201%2F2");
    expect(socketUrl(path, "http://127.0.0.1:8787")).toBe("ws://127.0.0.1:8787/live/list/home%201%2F2");
    expect(socketUrl(path, "https://app.example", "edge.example")).toBe("wss://edge.example/live/list/home%201%2F2");
    expect(objectPath({ kind: "list", name: "x" }, "/sync")).toBe("/sync/list/x");
  });

  it("gives a URL only for a trusted path on the page's own origin", () => {
    const origin = "https://app.example";
    expect(sameOriginUrl("/live/list/x/snapshot", origin)).toBe("https://app.example/live/list/x/snapshot");
    for (const path of ["//evil.example/live/x", "https://evil.example/live/x", "/api/auth/x", "live/list/x", "/live/../../evil"]) {
      const url = sameOriginUrl(path, origin);
      expect(url === null || new URL(url).origin === origin).toBe(true);
    }
    expect(sameOriginUrl("//evil.example/live/x", origin)).toBeNull();
    expect(sameOriginUrl("/api/auth/x", origin)).toBeNull();
    expect(sameOriginUrl("/sync/x", origin, "/sync/")).toBe("https://app.example/sync/x");
    // A path that climbs out of the prefix once resolved is another path.
    for (const path of ["/live/../api/x", "/live/list/../../api/x", "/live/%2e%2e/api/x", "/live/..\\api/x"]) expect(sameOriginUrl(path, origin)).toBeNull();
    expect(sameOriginUrl("/live/list/../board/x", origin)).toBe("https://app.example/live/board/x");
  });
});

describe("backoff", () => {
  it("doubles from half a second to 30 s with jitter, and starts again after a reset", () => {
    const backoff = new Backoff({ random: () => 0.5 });
    expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([500, 1_000, 2_000]);
    for (let i = 0; i < 10; i++) backoff.next();
    expect(backoff.next()).toBe(30_000);
    backoff.reset();
    expect(new Backoff({ random: () => 0 }).next()).toBe(400);
    expect(backoff.next()).toBe(500);
  });
});
