import { afterEach, describe, expect, it, vi } from "vitest";
import { LinkWrites, MAX_WAITING_MS, MAX_WAITING_WRITES } from "../../src/browser/index.ts";
import { until } from "../support/transport/test-hub.mjs";

// One object's instant writes on their way to the object, without a socket
// or replica: what goes out when, what tabs hear, and the drop limits. The hub
// tests (hub-writes.test.mjs) cover them through a link; test/writes.test.mjs
// and test/saved-writes.test.mjs cover resending, the clock and the limits.

const caller = { userId: "ada", identity: "test|ada", exp: 0 };

function writes(limits, saves = false) {
  const marks = [];
  const sent = [];
  const notified = [];
  const told = [];
  let open = false;
  let failSends = false;
  const link = new LinkWrites(
    "board:a",
    {
      send: (message) => {
        if (!open || failSends) return false;
        sent.push(message.id);
        return true;
      },
      socketOpen: () => open,
      notify: (message) => notified.push(message),
      tell: (tab, message) => told.push([tab, message]) > 0,
      ...(saves ? { markSent: (ids) => new Promise((saved) => marks.push({ ids, saved: (kept = true) => saved(kept) })) } : {}),
    },
    limits,
  );
  return {
    link,
    sent,
    notified,
    told,
    marks,
    open: (value) => (open = value),
    failSends: (value) => (failSends = value),
    make: (id, tab = "tab-1") => link.stamp({ id, method: "cards.setBody", args: null }, caller, tab),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("link writes", () => {
  it("holds a write after a stop until the next socket flushes, as after a drop", () => {
    const { link, sent, make, open } = writes();
    open(true);
    link.flush();
    link.drop({ code: "forbidden" }, false);
    // The link restarts and its new socket is open, but the queued flush hasn't run yet.
    link.keep(make("w1"));
    expect(sent).toEqual([]);
    link.flush();
    expect(sent).toEqual(["w1"]);
  });

  it("keeps writes until the socket flushes them in order, then sends newer ones straight out", () => {
    const { link, sent, make, open, notified } = writes();
    link.keep(make("w1"));
    link.keep(make("w2"));
    expect(sent).toEqual([]);
    expect(notified.at(-1)).toEqual({ t: "writes", object: "board:a", pending: 2, lost: false });
    link.flush();
    expect(sent).toEqual([]);
    open(true);
    link.flush();
    link.keep(make("w3"));
    expect(sent).toEqual(["w1", "w2", "w3"]);
    expect(link.pending.ids()).toEqual(["w1", "w2", "w3"]);
  });

  it("tells each write's tab how it ended and every tab how many wait", () => {
    const { link, make, told, notified } = writes();
    link.keep(make("w1", "tab-1"));
    link.keep(make("w2", "tab-2"));
    link.keep(make("w3", null));
    const heard = link.settle([
      { id: "w1", ok: true },
      { id: "w2", ok: false, error: { code: "forbidden" } },
      { id: "w3", ok: true },
      { id: "gone", ok: true },
    ]);
    expect(told).toEqual([
      ["tab-1", { t: "settled", object: "board:a", id: "w1", outcome: "confirmed" }],
      ["tab-2", { t: "settled", object: "board:a", id: "w2", outcome: "refused", error: { code: "forbidden" } }],
    ]);
    // The writes whose tab heard of them: the replica keeps no late record for those.
    expect([...heard].sort()).toEqual(["w1", "w2"]);
    expect(notified.at(-1)).toEqual({ t: "writes", object: "board:a", pending: 0, lost: false });
    const count = notified.length;
    link.settle([]);
    expect(notified).toHaveLength(count);
  });

  it("is lost once the first unsent write waited past the time limit, unless they settled", () => {
    vi.useFakeTimers();
    const { link, make } = writes({ writes: MAX_WAITING_WRITES, ms: 1_000 });
    link.keep(make("w1"));
    vi.advanceTimersByTime(999);
    expect(link.lost).toBe(false);
    vi.advanceTimersByTime(1);
    expect(link.lost).toBe(true);

    const other = writes({ writes: MAX_WAITING_WRITES, ms: 1_000 });
    other.link.keep(other.make("w1"));
    other.link.settle([{ id: "w1", ok: true }]);
    vi.advanceTimersByTime(1_000);
    expect(other.link.lost).toBe(false);
  });

  it("keeps a write that failed to send on a flushed socket, and starts the clock", () => {
    vi.useFakeTimers();
    const { link, make, open, failSends } = writes({ writes: MAX_WAITING_WRITES, ms: 1_000 });
    open(true);
    link.flush();
    failSends(true);
    link.keep(make("w1"));
    vi.advanceTimersByTime(1_000);
    expect(link.lost).toBe(true);
  });

  it("ends every waiting write with the error on drop, and clears lost and its clock", () => {
    vi.useFakeTimers();
    const { link, make, told, notified } = writes({ writes: 1, ms: 1_000 });
    link.keep(make("w1", "tab-1"));
    expect(link.refusal("w2")).toBe("lost");
    expect(link.drop({ code: "unavailable" }, false)).toEqual({ forget: ["w1"], untold: [], kept: [] });
    expect(told).toEqual([["tab-1", { t: "settled", object: "board:a", id: "w1", outcome: "refused", error: { code: "unavailable" } }]]);
    expect(link.lost).toBe(false);
    expect(link.pending.size).toBe(0);
    expect(notified.at(-1)).toEqual({ t: "writes", object: "board:a", pending: 0, lost: false });
    const count = notified.length;
    link.drop({ code: "unavailable" }, false);
    vi.advanceTimersByTime(1_000);
    expect(notified).toHaveLength(count);
  });

  it("tells each write's end by what is known of it when dropped", () => {
    for (const kept of [false, true]) {
      const { link, make, told, open } = writes();
      open(true);
      link.flush();
      for (const id of ["ran", "refused", "sent"]) link.keep(make(id));
      link.pending.answered("ran", 4);
      link.pending.refused("refused", { code: "conflict" });
      link.socketLost();
      link.keep(make("never"));
      link.keep(make("closed", null));
      const { forget, untold, kept: again } = link.drop({ code: "unavailable" }, kept);
      const error = { code: "unavailable" };
      expect(told.map(([, { id, outcome, error: why }]) => [id, outcome, why])).toEqual([
        ["ran", "confirmed", undefined],
        ["refused", kept ? "kept" : "refused", kept ? undefined : { code: "conflict" }],
        ["sent", kept ? "kept" : "unknown", kept ? undefined : error],
        ["never", kept ? "kept" : "refused", kept ? undefined : error],
      ]);
      expect(forget).toEqual(kept ? ["ran"] : ["ran", "refused", "sent", "never"]);
      expect(untold.map(({ id, outcome }) => [id, outcome])).toEqual(kept ? [] : [["closed", "refused"]]);
      expect(again.map(({ id }) => id)).toEqual(kept ? ["refused", "sent", "never", "closed"] : []);
    }
  });

  it("has the replica know what goes out before it does, and sends what was made meanwhile after it", async () => {
    const { link, sent, told, make, open, marks } = writes(undefined, true);
    link.keep(make("w1"));
    link.keep(make("w2"));
    open(true);
    const flushed = link.flush();
    expect([sent, marks.map(({ ids }) => ids)]).toEqual([[], [["w1", "w2"]]]);
    link.keep(make("w3"));
    // Taken back before it left: it isn't sent, also while the replica still forgets it. What was made after it waits for that.
    let forgotten;
    const cancelled = link.cancel("w2", () => new Promise((resolve) => (forgotten = resolve)));
    marks[0].saved();
    await flushed;
    expect(sent).toEqual(["w1"]);
    forgotten(true);
    expect(await cancelled).toBe(true);
    await until(() => expect(marks).toHaveLength(2));
    expect(sent).toEqual(["w1"]);
    marks[1].saved();
    await until(() => expect(sent).toEqual(["w1", "w3"]));
    expect(told.at(-1)[1]).toMatchObject({ id: "w2", outcome: "refused", error: { code: "cancelled" } });
    const never = () => {
      throw new Error("There is nothing to forget");
    };
    expect([await link.cancel("w1", never), await link.cancel("nothing", never)]).toEqual([false, false]);
    // Straight out: the replica saved it as sent when it ran.
    link.keep(make("w4"));
    expect([sent.at(-1), marks.length]).toEqual(["w4", 2]);
  });

  it("sends a write that couldn't be taken back after all", async () => {
    const { link, sent, told, make, open, marks } = writes(undefined, true);
    link.keep(make("w1"));
    open(true);
    const flushed = link.flush();
    expect(await link.cancel("w1", async () => false)).toBe(false);
    marks[0].saved();
    await flushed;
    expect([sent, told]).toEqual([["w1"], []]);
  });

  it("sends one that couldn't be taken back ahead of those made after it", async () => {
    const { link, sent, make, open } = writes();
    open(true);
    await link.flush();
    link.socketLost();
    for (const id of ["w1", "w2"]) link.keep(make(id));
    let forgotten;
    const cancelled = link.cancel("w1", () => new Promise((resolve) => (forgotten = resolve)));
    await link.flush();
    link.keep(make("w3"));
    expect(sent).toEqual([]);
    forgotten(false);
    expect(await cancelled).toBe(false);
    await until(() => expect(sent).toEqual(["w1", "w2", "w3"]));
  });

  it("knows that a write went out while no replica could save that, once one lists it", async () => {
    const { link, sent, make, open, marks } = writes(undefined, true);
    link.keep(make("w1"));
    link.keep(make("w2"));
    open(true);
    const flushed = link.flush();
    // The tab with the replica closed before it saved anything, and the object answers.
    marks[0].saved(false);
    await flushed;
    expect(sent).toEqual(["w1", "w2"]);
    const listed = link.pending.forReplica().map((write) => ({ ...write, sent: false }));
    link.settle([{ id: "w1", ok: true }]);
    link.adopt(listed);
    expect(marks.at(-1).ids).toEqual(["w1", "w2"]);
    expect(link.pending.get("w1")).toMatchObject({ sent: true, tab: null });
    expect(await link.cancel("w1", async () => true)).toBe(false);
    // Saved now: the next replica isn't told again.
    marks.at(-1).saved();
    await null;
    await null;
    link.adopt(listed);
    expect(marks).toHaveLength(2);
  });

  it("leaves a flush whose socket went to the next one", async () => {
    const { link, sent, make, open, marks } = writes(undefined, true);
    link.keep(make("w1"));
    open(true);
    const first = link.flush();
    link.socketLost();
    const second = link.flush();
    for (const { saved } of marks) saved();
    await Promise.all([first, second]);
    expect(sent).toEqual(["w1"]);
  });

  it("refuses a repeated ID, and refuses everything past the write limit while the socket is down", () => {
    const { link, make, open, notified } = writes({ writes: 2, ms: MAX_WAITING_MS });
    link.keep(make("w1"));
    expect(link.refusal("w1")).toBe("unavailable");
    expect(link.refusal("w2")).toBeNull();
    link.keep(make("w2"));
    expect(link.refusal("w3")).toBe("lost");
    expect(link.lost).toBe(true);
    expect(notified.at(-1)).toEqual({ t: "writes", object: "board:a", pending: 2, lost: true });
    open(true);
    link.flush();
    expect(link.lost).toBe(false);
    expect(link.refusal("w3")).toBeNull();
  });
});
