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
