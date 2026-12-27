// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openInspector } from "../src/inspector/index.ts";

// The panel (src/inspector) over a stand-in for the tab's sync: what it shows, what it doesn't, and its keys.

const SECRET = "the body of a card";
let state;
let tab;
let sync;
let page;
const asked = [];

const replicaOf = (key, more = {}) => ({
  key,
  status: { phase: "current", version: 12 },
  uses: [],
  changes: 3,
  writes: { counts: {}, unconfirmed: [] },
  late: [],
  queries: [
    { method: "cards.list", args: { words: SECRET }, runs: 4, changes: 9, ms: 1.234, tables: ["cards"], reason: null },
    { method: "notes.list", args: null, runs: 1, changes: 9, ms: 40, tables: [], reason: "unruled" },
  ],
  inspect: async () => (
    asked.push("inspect"),
    {
      label: "0002_tags:abc:editor",
      version: 12,
      savedVersion: 10,
      scopes: [],
      tables: { cards: 1200, tags: 3 },
      bytes: 3 * 1024 * 1024,
      writes: ["w1"],
      link: { sockets: 2, socketOpen: true, holderGeneration: 1, pending: ["w1"], lost: false, counters: { syncs: 2, outOfStep: 0, snapshots: 1, resets: 0, failures: 0, checks: 1, mismatches: 0 }, caughtUp: { at: Date.now() - 5_000, ms: 340, by: "changes" } },
    }
  ),
  waiting: async () => [{ id: "w1", method: "cards.edit", args: { body: SECRET }, madeAt: Date.now() - 2_000, sent: false }],
  rows: async (table) => (asked.push(`rows ${table}`), table === "tags" ? { reason: "history" } : { whole: true, key: ["id"], columns: ["id", "body"], rows: Array.from({ length: 60 }, (_, at) => [at, at ? SECRET : null]), remove: [] }),
  ...more,
});

/** A write that ended `ago` seconds ago, a second after it was made. */
const ended = (id, ago, ending, more = {}) => ({ id, method: "cards.edit", args: { body: SECRET }, madeAt: Date.now() - (ago + 1) * 1_000, endedAt: Date.now() - ago * 1_000, ending, undone: true, ...more });

beforeEach(() => {
  vi.useFakeTimers();
  asked.length = 0;
  document.body.innerHTML = '<button id="opener">Inspect</button>';
  document.getElementById("opener").focus();
  state = { status: "ready", holding: true, saved: true, fallback: null, ended: null, pendingWrites: 1, lost: false, lastTab: false };
  tab = { tabs: 2, sharedWorker: true, replicas: [replicaOf("board/one")] };
  const listeners = new Set();
  sync = { get state() { return state; }, subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)), inspect: () => tab, listeners };
  page = [];
  addEventListener("keydown", (event) => page.push(event.key));
});
afterEach(() => {
  document.querySelector("rowtide-inspector") && openInspector(sync).close();
  vi.useRealTimers();
});

const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const root = () => document.querySelector("rowtide-inspector").shadowRoot;
const text = () => root().querySelector(".panel").textContent;
const view = (name) => root().querySelector(`[data-view="${name}"]`);
const press = (key, on = root().activeElement) => on.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true }));
/** The cells of each row, table by table, under the heading above it. */
const tables = () => Object.fromEntries([...root().querySelectorAll("table")].map((table) => [table.previousElementSibling.textContent, [...table.querySelectorAll("tbody tr")].map((row) => [...row.children].map((cell) => cell.textContent))]));
const HERE = "Didn't go through, since this page loaded";
const BEFORE = "Didn't go through, from earlier visits and closed tabs";
const showContents = () => root().querySelector('input[type="checkbox"]').click();

describe("the inspector", () => {
  it("shows the connection, versions, tabs, size and last catch-up", async () => {
    openInspector(sync);
    await wait();
    for (const says of ["board/one", "Current", "Socketopen, 2 opened so far", "Last caught up5 s ago, in 340 ms, by changes", "Version shown12", "Version saved10", "Roleeditor", "Size3.0 MB", "Open2", "Held bythis tab", "Compared with the server1 time, 0 differences"])
      expect(text()).toContain(says);
  });

  it("holds no contents of rows, arguments or writes until they are switched on", async () => {
    openInspector(sync);
    for (const name of ["replica", "queries", "writes", "tables"]) {
      view(name).click();
      await wait();
      expect(root().innerHTML).not.toContain(SECRET);
    }
    expect(text()).toContain("cards1,200");
    expect(asked.some((what) => what.startsWith("rows"))).toBe(false);

    showContents();
    root().querySelector('[data-table="cards"]').click();
    await wait();
    expect(asked).toContain("rows cards");
    expect(text()).toContain("The first 50 of 60 rows of cards");
    expect(text()).toContain(SECRET);
    root().querySelector('[data-table="tags"]').click();
    await wait();
    expect(text()).toContain("This page can't read tags: it reads a table with history.");
    view("writes").click();
    await wait();
    expect(text()).toContain(SECRET);
    view("queries").click();
    expect(text()).toContain(SECRET);

    showContents();
    for (const name of ["queries", "writes", "tables"]) {
      view(name).click();
      await wait();
      expect(root().innerHTML).not.toContain(SECRET);
    }
  });

  it("says of each query who answered it, and how often it ran for how many changes", async () => {
    openInspector(sync);
    view("queries").click();
    const cells = [...root().querySelectorAll("tbody tr")].map((row) => [...row.children].map((cell) => cell.textContent));
    expect(cells).toEqual([
      ["cards.list", "the replica", "cards", "4", "9", "1.2 ms"],
      ["notes.list", "the server: it reads a table this role isn't sent", "none", "1", "9", "40 ms"],
    ]);
  });

  it("lists the writes of this tab that didn't go through, with how each ended", async () => {
    const forbidden = { error: { code: "forbidden", data: SECRET } };
    tab.replicas = [
      replicaOf("board/one", {
        writes: {
          counts: { confirmed: 1200, refused: 3, "refused-here": 1, expired: 1, unknown: 1, cancelled: 1 },
          unconfirmed: [
            ended("a", 1, "refused", forbidden),
            ended("b", 2, "refused-here", { ...forbidden, undone: null }),
            ended("c", 3, "expired"),
            ended("d", 4, "unknown", { undone: false }),
            ended("e", 5, "cancelled", { error: { code: "cancelled" } }),
            ended("f", 6, "refused", { error: { code: "unavailable" }, undone: null }),
            ended("g", 7, "refused", { error: { code: "conflict" }, args: null }),
          ],
        },
      }),
    ];
    openInspector(sync);
    await wait();
    // The one taken back isn't a failure.
    expect(view("writes").textContent).toBe("Writes (1), 6 failed");
    expect(text()).toContain("This tab's writes1,200 went through, 4 refused, 1 too old to send, 1 unknown, 1 taken back");
    view("writes").click();
    await wait();
    expect(Object.keys(tables())).toEqual(["Waiting for the server", HERE]);
    expect(tables()[HERE]).toEqual([
      ["cards.edit", "2 s ago", "1 s ago", "refused by the server forbidden", "yes"],
      ["cards.edit", "3 s ago", "2 s ago", "refused on this device forbidden", "it never showed"],
      ["cards.edit", "4 s ago", "3 s ago", "too old to send", "yes"],
      ["cards.edit", "5 s ago", "4 s ago", "unknown whether it ran", "no"],
      ["cards.edit", "6 s ago", "5 s ago", "taken back by the person cancelled", "yes"],
      ["cards.edit", "7 s ago", "6 s ago", "not run: the server wasn't available unavailable", "it never showed"],
      ["cards.edit", "8 s ago", "7 s ago", "refused by the server conflict", "yes"],
    ]);
    expect(root().innerHTML).not.toContain(SECRET);
    expect(text()).toContain("Switch on Show contents");

    showContents();
    await wait();
    const said = tables()[HERE].map((cells) => cells.slice(5));
    expect(said[0]).toEqual([SECRET, JSON.stringify({ body: SECRET })]);
    expect(said[2]).toEqual(["nothing", JSON.stringify({ body: SECRET })]);
    showContents();
    expect(root().innerHTML).not.toContain(SECRET);
  });

  it("lists those of earlier visits apart, newest first, and none that this tab heard of itself", async () => {
    const late = (id, ago, outcome, more) => {
      const { args: _, ending: __, undone: ___, ...write } = ended(id, ago, outcome, more);
      return { ...write, outcome };
    };
    tab.replicas = [
      replicaOf("board/one", {
        waiting: async () => [],
        writes: { counts: { refused: 1 }, unconfirmed: [ended("own", 5, "refused", { error: { code: "forbidden" } })] },
        late: [late("old", 7_200, "expired"), late("own", 5, "refused", { error: { code: "forbidden" } }), late("new", 60, "refused", { error: { code: "invalid_args", data: SECRET } })],
      }),
    ];
    openInspector(sync, { contents: true });
    view("writes").click();
    await wait();
    expect(view("writes").textContent).toBe("Writes (0), 3 failed");
    expect(text()).toContain("No write waits for the server.");
    expect(tables()[HERE]).toHaveLength(1);
    expect(tables()[BEFORE]).toEqual([
      ["cards.edit", "1 min ago", "1 min ago", "refused by the server invalid_args", "yes", SECRET, "not kept"],
      ["cards.edit", "2 h ago", "2 h ago", "too old to send", "yes", "nothing", "not kept"],
    ]);
    showContents();
    expect(root().innerHTML).not.toContain(SECRET);
  });

  it("says when there are more than it lists, and when there are none", async () => {
    openInspector(sync);
    view("writes").click();
    await wait();
    expect(view("writes").textContent).toBe("Writes (1)");
    expect(text()).toContain("None of this tab's. Another open tab's show in that tab.");
    expect(text()).not.toContain(BEFORE);
    const many = (length) => Array.from({ length }, (_, at) => ended(`w${at}`, at, "refused", { error: { code: "forbidden" } }));
    tab.replicas = [replicaOf("board/one", { writes: { counts: { confirmed: 9, refused: 73 }, unconfirmed: many(50) }, late: many(60).map(({ ending, id, ...write }) => ({ ...write, id: `late ${id}`, outcome: ending })) })];
    await wait(1_000);
    expect(view("writes").textContent).toBe("Writes (1), 133 failed");
    expect([tables()[HERE].length, tables()[BEFORE].length]).toEqual([50, 50]);
    expect(text()).toContain("The newest 50 of 73.");
    expect(text()).toContain("The newest 50 of 60.");
  });

  it("goes between its tabs by the arrows, Home and End, and leaves by Escape, back to where it was opened", async () => {
    const closed = vi.fn();
    openInspector(sync, { onClose: closed });
    await wait();
    const chosen = () => [root().activeElement?.dataset.view, root().querySelector('[aria-selected="true"]').dataset.view, root().querySelectorAll('[tabindex="0"][role="tab"]').length];
    expect(chosen()).toEqual(["replica", "replica", 1]);
    for (const [key, to] of [["ArrowRight", "queries"], ["End", "tables"], ["ArrowRight", "replica"], ["ArrowLeft", "tables"], ["Home", "replica"]]) {
      press(key);
      expect(chosen()).toEqual([to, to, 1]);
    }
    press("c");
    expect(page).toEqual([]);
    press("Escape");
    expect(document.querySelector("rowtide-inspector")).toBeNull();
    expect(document.activeElement.id).toBe("opener");
    expect(closed).toHaveBeenCalledOnce();
    expect(sync.listeners.size).toBe(0);
    await wait(10_000);
    const { length } = asked;
    await wait(10_000);
    expect(asked).toHaveLength(length);
  });

  it("keeps the focus while what it shows changes, and asks the replica again only after a change or a while", async () => {
    openInspector(sync);
    await wait();
    const element = root().activeElement;
    expect(asked).toEqual(["inspect"]);
    await wait(3_000);
    expect(asked).toEqual(["inspect"]);
    tab.replicas = [replicaOf("board/one", { changes: 4, status: { phase: "retrying", version: 13 } })];
    await wait(1_000);
    expect(asked).toEqual(["inspect", "inspect"]);
    expect(text()).toContain("Trying to reconnect");
    expect(root().activeElement).toBe(element);
    await wait(6_000);
    expect(asked).toHaveLength(3);
  });

  it("chooses among several replicas, and is one panel however often it is opened", async () => {
    tab.replicas = [replicaOf("board/one"), replicaOf("board/two", { queries: [], uses: [{ key: '["month","2026-12"]', ready: false, refused: null }] })];
    const first = openInspector(sync);
    expect(openInspector(sync)).toBe(first);
    expect(document.querySelectorAll("rowtide-inspector")).toHaveLength(1);
    const select = root().querySelector("select");
    select.value = "board/two";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await wait();
    expect(text()).toContain('["month","2026-12"]on its way');
    view("queries").click();
    expect(text()).toContain("No query is kept current here.");
  });

  it("says so when the holder doesn't answer, and when nothing is open", async () => {
    tab.replicas = [replicaOf("board/one", { inspect: () => new Promise(() => undefined) })];
    openInspector(sync);
    await wait(3_100);
    expect(text()).toContain("isn't answering");
    tab.replicas = [];
    await wait(1_000);
    expect(text()).toContain("This tab has no replica open");
  });
});
