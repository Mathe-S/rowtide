import type { DeviceSync, LateOutcome, OpenReplica, ReplicaInspection, TableRows, TabInspection, TabWrites, UnconfirmedWrite, WaitingWrite } from "../browser/index.js";
import { el, patch } from "./dom.js";
import { STYLE } from "./style.js";
import { ago, count, endedAs, PHASES, plural, REASONS, size, tally, took, value } from "./words.js";

/**
 * A panel at the foot of the page that shows what sync is doing: the
 * connection, versions, parts, writes that wait and those that didn't go
 * through, queries with their reruns, tabs and the size of the file.
 *
 * ```ts
 * const { openInspector } = await import("@rowtide/sync/inspector");
 * openInspector(sync);
 * ```
 *
 * - **Loaded when asked.** Import it with `import()`, as above, and a page
 *   carries nothing of it until then.
 * - **No contents.** It names tables, columns, methods and parts, and counts
 *   rows. What rows hold, what methods were called with, and what a refusal
 *   says beyond its code, it shows only once "Show contents" is on.
 * - **Reads only.** Nothing in it writes, sends or deletes.
 * - **Keys.** Arrows, Home and End go between its tabs, Escape closes it
 *   and gives the focus back. The page's own single-key shortcuts don't hear
 *   what is typed in it.
 */

export type InspectorOptions = {
  /** Shows what rows and arguments hold from the start. The person can switch it at any time. */
  contents?: boolean;
  /** Where it is put; the page's body when left out. */
  parent?: Element;
  onClose?(): void;
};

export type Inspector = { readonly element: HTMLElement; close(): void };

const VIEWS = ["replica", "queries", "writes", "tables"] as const;
type View = (typeof VIEWS)[number];
const TITLES: { [view in View]: string } = { replica: "Replica", queries: "Queries", writes: "Writes", tables: "Tables" };
const TICK_MS = 1_000;
/** The replica is asked again after a change, or after this long: the hub knows things that this tab doesn't hear of. */
const ASK_AGAIN_MS = 5_000;
/** A holder that hasn't answered by then may be frozen. */
const ANSWER_MS = 3_000;
const MOST_ROWS = 50;
const MOST_ENDED = 50;

/** One panel for each sync: asked to open again, it takes the focus. */
const open = new WeakMap<DeviceSync, Panel>();

export function openInspector(sync: DeviceSync, options: InspectorOptions = {}): Inspector {
  const before = open.get(sync);
  if (before) return before.focus(), before;
  const panel = new Panel(sync, options);
  open.set(sync, panel);
  return panel;
}

/** What was last read of the chosen replica. */
type Read = { key: string; changes: number; at: number; replica: ReplicaInspection | null; waiting: readonly WaitingWrite[]; rows: { table: string; rows: TableRows | { reason: string } } | null };

class Panel implements Inspector {
  readonly element = el("rowtide-inspector");
  readonly #sync: DeviceSync;
  readonly #options: InspectorOptions;
  readonly #root = this.element.attachShadow({ mode: "open" });
  readonly #panel = el("section", { class: "panel", "aria-label": "Rowtide inspector" });
  readonly #returnTo = document.activeElement;
  readonly #timer = setInterval(() => void this.#tick(), TICK_MS);
  readonly #unsubscribe: () => void;
  #view: View = "replica";
  #key: string | null = null;
  #table: string | null = null;
  #contents: boolean;
  #read: Read | null = null;
  #asking = false;
  #askAgain = false;
  #closed = false;

  constructor(sync: DeviceSync, options: InspectorOptions) {
    this.#sync = sync;
    this.#options = options;
    this.#contents = options.contents === true;
    const sheet = new CSSStyleSheet();
    // A sheet made here is no inline style to a content policy.
    sheet.replaceSync?.(STYLE);
    this.#root.adoptedStyleSheets = [sheet];
    this.#root.append(this.#panel);
    this.#panel.addEventListener("click", this.#onClick);
    this.#panel.addEventListener("change", this.#onChange);
    this.element.addEventListener("keydown", this.#onKey);
    (options.parent ?? document.body).append(this.element);
    this.#unsubscribe = sync.subscribe(() => this.#draw());
    this.#draw();
    this.focus();
    void this.#tick();
  }

  focus() {
    this.#root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#unsubscribe();
    open.delete(this.#sync);
    const focused = this.element.contains(document.activeElement);
    this.element.remove();
    if (focused && this.#returnTo instanceof HTMLElement && this.#returnTo.isConnected) this.#returnTo.focus();
    this.#options.onClose?.();
  }

  // ---- What it hears -------------------------------------------------------------

  #onClick = (event: Event) => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    if (button.classList.contains("close")) return this.close();
    const { view, table } = button.dataset;
    if (view) this.#show(view as View);
    if (table !== undefined) {
      this.#table = this.#table === table ? null : table;
      this.#ask();
    }
  };

  #onChange = (event: Event) => {
    const field = event.target;
    if (field instanceof HTMLInputElement) this.#contents = field.checked;
    if (field instanceof HTMLSelectElement) {
      this.#key = field.value;
      this.#table = null;
    }
    this.#ask();
  };

  #onKey = (event: KeyboardEvent) => {
    // The page's shortcuts on single keys aren't meant for what is typed here.
    if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      return this.close();
    }
    if (!(event.composedPath()[0] as Element | undefined)?.matches?.('[role="tab"]')) return;
    const at = VIEWS.indexOf(this.#view);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: VIEWS.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    this.#show(VIEWS[(to + VIEWS.length) % VIEWS.length]!);
    this.focus();
  };

  #show(view: View) {
    this.#view = view;
    this.#ask();
  }

  // ---- What it reads -------------------------------------------------------------

  /** Draws what is known at once, and asks for the rest. */
  #ask() {
    this.#draw();
    this.#askAgain = true;
    void this.#tick();
  }

  #chosen(tab: TabInspection): OpenReplica | null {
    return tab.replicas.find(({ key }) => key === this.#key) ?? tab.replicas[0] ?? null;
  }

  async #tick() {
    if (this.#closed || this.#asking || document.hidden) return;
    const replica = this.#chosen(this.#sync.inspect());
    const read = this.#read;
    const due = replica && (this.#askAgain || read?.key !== replica.key || read.changes !== replica.changes || Date.now() - read.at > ASK_AGAIN_MS);
    if (replica && due) {
      this.#asking = true;
      this.#askAgain = false;
      const { key, changes } = replica;
      const table = this.#view === "tables" && this.#contents ? this.#table : null;
      const [found, waiting, rows] = await Promise.all([inTime(replica.inspect()), inTime(replica.waiting()), table === null ? null : inTime(replica.rows(table))]);
      this.#read = { key, changes, at: Date.now(), replica: found, waiting: waiting ?? [], rows: table === null ? null : { table, rows: rows ?? { reason: "unavailable" } } };
      this.#asking = false;
      // Chosen meanwhile.
      if (this.#askAgain) return void this.#tick();
    }
    this.#draw();
  }

  // ---- What it shows --------------------------------------------------------------

  #draw() {
    if (this.#closed) return;
    const tab = this.#sync.inspect();
    const replica = this.#chosen(tab);
    const read = this.#read?.key === replica?.key ? this.#read : null;
    const counts: { [view in View]: number | null } = {
      replica: null,
      queries: replica?.queries.length ?? 0,
      writes: read?.waiting.length ?? 0,
      tables: read?.replica ? Object.keys(read.replica.tables).length : 0,
    };
    const failed = replica ? failures(replica) : 0;
    const phase = replica && PHASES[replica.status.phase];
    patch(this.#panel, [
      el(
        "header",
        {},
        el("h2", {}, "Rowtide inspector"),
        tab.replicas.length > 1
          ? el("select", { "aria-label": "Replica" }, ...tab.replicas.map(({ key }) => el("option", { value: key, selected: key === replica?.key }, key)))
          : el("code", { title: replica?.key ?? null }, replica?.key ?? "No replica open"),
        phase ? el("span", { class: `state ${phase.tone}` }, phase.says) : null,
        el("span", { class: "space" }),
        el("label", {}, el("input", { type: "checkbox", checked: this.#contents }), "Show contents"),
        el("button", { type: "button", class: "close", "aria-label": "Close the inspector", title: "Close (Esc)" }, cross()),
      ),
      el(
        "div",
        { role: "tablist", "aria-label": "What to show" },
        ...VIEWS.map((view) =>
          el(
            "button",
            { type: "button", role: "tab", id: `tab-${view}`, "data-view": view, "aria-controls": "view", "aria-selected": String(view === this.#view), tabindex: view === this.#view ? 0 : -1 },
            counts[view] === null ? TITLES[view] : `${TITLES[view]} (${count(counts[view])})`,
            ...(view === "writes" && failed ? [", ", el("span", { class: "bad" }, `${count(failed)} failed`)] : []),
          ),
        ),
      ),
      el(
        "div",
        { role: "tabpanel", id: "view", tabindex: 0, "aria-labelledby": `tab-${this.#view}` },
        ...(replica ? this.#viewOf(tab, replica, read) : [el("p", { class: "quiet" }, "This tab has no replica open. One that a page opens shows here.")]),
      ),
    ]);
    // A choice made by hand outlasts its attribute, also when that replica has gone.
    const select = this.#panel.querySelector("select");
    if (select && replica) select.value = replica.key;
  }

  #viewOf(tab: TabInspection, replica: OpenReplica, read: Read | null): HTMLElement[] {
    if (this.#view === "queries") return this.#queries(replica);
    if (this.#view === "writes") return this.#writes(tab, replica, read);
    if (this.#view === "tables") return this.#tables(read);
    return this.#replica(tab, replica, read);
  }

  #replica({ tabs, sharedWorker }: TabInspection, { status, uses, writes }: OpenReplica, read: Read | null): HTMLElement[] {
    const { holding, saved, fallback, lost } = this.#sync.state;
    const found = read?.replica ?? null;
    const link = found?.link;
    const caughtUp = link?.caughtUp;
    const counters = link?.counters;
    const role = found?.label?.slice(found.label.lastIndexOf(":") + 1);
    const facts = (title: string, entries: [name: string, says: string | null][]) =>
      el("div", {}, el("h3", {}, title), el("dl", {}, ...entries.flatMap(([name, says]) => (says === null ? [] : [el("div", {}, el("dt", {}, name), el("dd", {}, says))]))));
    const known = new Set(uses.map(({ key }) => key));
    const parts = [...uses.map(({ key, ready, refused }): [string, string] => [key, refused ? `refused: ${refused}` : ready ? "here, in use" : "on its way"]), ...(found?.scopes ?? []).filter((key) => !known.has(key)).map((key): [string, string] => [key, "here"])];
    return [
      ...(read && !found ? [el("p", { class: "bad" }, "The tab that holds the replicas isn't answering. What follows is what this tab knows.")] : []),
      el(
        "div",
        { class: "facts" },
        facts("Connection", [
          ["Socket", link ? `${link.socketOpen ? "open" : "closed"}, ${plural(link.sockets, "opened", "opened")} so far` : "unknown"],
          ["Last caught up", caughtUp ? `${ago(caughtUp.at, Date.now())}, in ${took(caughtUp.ms)}, by ${caughtUp.by === "snapshot" ? "a snapshot" : "changes"}` : caughtUp === null ? "not yet" : "unknown"],
          ["Writes", lost ? "too many wait: new ones go to the server" : `${plural(link?.pending.length ?? 0, "write")} waiting`],
          ["This tab's writes", tally(writes)],
          ["Syncs asked for", counters ? `${count(counters.syncs)}, ${count(counters.outOfStep)} out of step` : null],
          ["Snapshots", counters ? count(counters.snapshots) : null],
          ["Failures", counters ? `${count(counters.failures)}, emptied ${count(counters.resets)} times` : null],
          ["Compared with the server", counters ? `${plural(counters.checks, "time")}, ${plural(counters.mismatches, "difference")}` : null],
        ]),
        facts("Replica", [
          ["Version shown", status.version === null ? "none yet" : String(status.version)],
          ["Version saved", found ? String(found.savedVersion ?? "none yet") : "unknown"],
          ["Role", role || "unknown"],
          ["Size", size(found?.bytes)],
          ["Kept", saved ? "in a file on this device" : `in memory${fallback ? `: ${fallback}` : ""}`],
        ]),
        facts("Tabs", [
          ["Open", tabs === null ? "unknown" : count(tabs)],
          ["Held by", holding ? "this tab" : "another tab"],
          ["Shared worker", sharedWorker ? "yes" : "no: the holding tab does its work"],
        ]),
        ...(parts.length ? [facts("Parts", parts)] : []),
      ),
    ];
  }

  #queries({ queries }: OpenReplica): HTMLElement[] {
    if (!queries.length) return [el("p", { class: "quiet" }, "No query is kept current here.")];
    return [
      grid(
        ["Query", "Answered by", "Tables it read", "#Runs", "#Changes heard", "#Last run"],
        queries.map(({ method, args, runs, changes, ms, tables, reason }) => [
          el("code", {}, this.#contents && args !== null ? `${method} ${value(args)}` : method),
          reason ? `the server: ${REASONS[reason] ?? reason}` : runs === 0 ? "nothing yet" : "the replica",
          tables.join(", ") || "none",
          count(runs),
          count(changes),
          ms === null ? "none" : took(ms),
        ]),
      ),
    ];
  }

  #writes({ tabs }: TabInspection, replica: OpenReplica, read: Read | null): HTMLElement[] {
    const { unconfirmed, counts } = replica.writes;
    const late = lateOf(replica);
    return [
      part("Waiting for the server"),
      this.#waiting(read),
      part("Didn't go through, since this page loaded"),
      ...(unconfirmed.length ? [this.#ended(unconfirmed), ...newest(unconfirmed.length, sum(counts) - (counts.confirmed ?? 0))] : [el("p", { class: "quiet" }, `None of this tab's.${tabs === 1 ? "" : " Another open tab's show in that tab."}`)]),
      ...(late.length ? [part("Didn't go through, from earlier visits and closed tabs"), this.#ended(late.slice(0, MOST_ENDED)), ...newest(MOST_ENDED, late.length)] : []),
      ...((unconfirmed.length || late.length) && !this.#contents ? [el("p", { class: "quiet under" }, "Switch on Show contents to read what was said of them and what they were called with.")] : []),
    ];
  }

  #waiting(read: Read | null): HTMLElement {
    if (!read) return el("p", { class: "quiet" }, "Reading.");
    if (!read.waiting.length) return el("p", { class: "quiet" }, "No write waits for the server.");
    return grid(
      ["Write", "Made", "State", ...(this.#contents ? ["Arguments"] : [])],
      read.waiting.map(({ method, args, madeAt, sent }) => [el("code", {}, method), ago(madeAt, Date.now()), sent ? "sent, not answered" : "not sent yet", ...(this.#contents ? [el("code", { class: "long" }, value(args))] : [])]),
      "writes",
    );
  }

  #ended(writes: readonly Ended[]): HTMLElement {
    const quiet = (says: string) => el("span", { class: "quiet long" }, says);
    return grid(
      ["Write", "Made", "Ended", "How it ended", "Undone here", ...(this.#contents ? ["What was said", "Arguments"] : [])],
      writes.map(({ method, args, madeAt, endedAt, ending, error, undone }) => [
        el("code", {}, method),
        ago(madeAt, Date.now()),
        ago(endedAt, Date.now()),
        el("span", {}, endedAs(ending, error?.code), ...(error ? [" ", el("code", { class: "quiet" }, error.code)] : [])),
        undone === null ? "it never showed" : undone ? "yes" : "no",
        ...(this.#contents ? [error?.data === undefined ? quiet("nothing") : el("span", { class: "long" }, value(error.data)), args === undefined ? quiet("not kept") : el("code", { class: "long" }, value(args))] : []),
      ]),
      "writes",
    );
  }

  #tables(read: Read | null): HTMLElement[] {
    const found = read?.replica;
    if (!found) return [el("p", { class: "quiet" }, read ? "The tab that holds the replicas isn't answering." : "Reading.")];
    const entries = Object.entries(found.tables);
    if (!entries.length) return [el("p", { class: "quiet" }, "The replica has no rows yet.")];
    const names = grid(
      ["Table", "#Rows"],
      entries.map(([table, rows]) => [
        this.#contents ? el("button", { type: "button", class: "table", "data-table": table, "aria-expanded": String(table === this.#table) }, el("code", {}, table)) : el("code", {}, table),
        count(rows),
      ]),
    );
    if (!this.#contents) return [names, el("p", { class: "quiet under" }, "Switch on Show contents to read a table's rows.")];
    if (this.#table === null) return [names, el("p", { class: "quiet under" }, "Choose a table to read its rows.")];
    const rows = read.rows?.table === this.#table ? read.rows.rows : null;
    return [names, ...rowsOf(this.#table, rows)];
  }
}

/** A write that didn't go through. The device keeps no arguments of one from an earlier visit. */
type Ended = Omit<UnconfirmedWrite, "args"> & { args?: UnconfirmedWrite["args"] };

/** Those of earlier visits, newest first. One that this tab heard of itself is among its own. */
function lateOf({ late, writes }: OpenReplica): Ended[] {
  const own = new Set(writes.unconfirmed.map(({ id }) => id));
  const ended = ({ outcome, ...write }: LateOutcome): Ended => ({ ...write, ending: write.error?.code === "cancelled" ? "cancelled" : outcome, undone: true });
  return late.filter(({ id }) => !own.has(id)).map(ended).sort((one, other) => other.endedAt - one.endedAt);
}

/** How many didn't go through, but for those the person took back. */
function failures(replica: OpenReplica): number {
  const { confirmed: _, cancelled: __, ...failed } = replica.writes.counts;
  return sum(failed) + lateOf(replica).filter(({ ending }) => ending !== "cancelled").length;
}

const sum = (counts: TabWrites["counts"]): number => Object.values(counts).reduce((all, some) => all + some, 0);
const part = (title: string) => el("h3", { class: "part" }, title);
const newest = (shown: number, all: number) => (shown < all ? [el("p", { class: "quiet under" }, `The newest ${count(shown)} of ${count(all)}.`)] : []);

function rowsOf(table: string, rows: TableRows | { reason: string } | null): HTMLElement[] {
  if (!rows) return [el("p", { class: "quiet under" }, `Reading ${table}.`)];
  if ("reason" in rows) return [el("p", { class: "quiet under" }, `This page can't read ${table}: ${REASONS[rows.reason] ?? rows.reason}.`)];
  const shown = rows.rows.slice(0, MOST_ROWS);
  const some = shown.length < rows.rows.length ? `The first ${MOST_ROWS} of ${count(rows.rows.length)} rows of ${table}` : `${plural(shown.length, "row")} of ${table}`;
  return [el("p", { class: "quiet under" }, some), grid(rows.columns, shown.map((row) => row.map((cell) => (cell === null ? el("span", { class: "quiet" }, "null") : value(cell)))), "rows")];
}

/** A table. A heading that starts with `#` is of numbers. */
function grid(headings: readonly string[], rows: (string | HTMLElement)[][], of: string | null = null): HTMLElement {
  const number = headings.map((heading) => heading.startsWith("#"));
  const cell = (tag: string, at: number, ...inside: (string | HTMLElement)[]) => el(tag, { class: number[at] ? "number" : null, ...(tag === "th" ? { scope: "col" } : {}) }, ...inside);
  return el(
    "table",
    { class: of },
    el("thead", {}, el("tr", {}, ...headings.map((heading, at) => cell("th", at, heading.replace(/^#/, ""))))),
    el("tbody", {}, ...rows.map((row) => el("tr", {}, ...row.map((inside, at) => cell("td", at, inside))))),
  );
}

function cross(): SVGElement {
  const [svg, path] = ["svg", "path"].map((tag) => document.createElementNS("http://www.w3.org/2000/svg", tag)) as [SVGElement, SVGElement];
  for (const [name, given] of Object.entries({ width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true })) svg.setAttribute(name, String(given));
  for (const [name, given] of Object.entries({ d: "M2 2l10 10M12 2L2 12", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round" })) path.setAttribute(name, String(given));
  svg.append(path);
  return svg;
}

/** The answer, or null when there is none or it takes too long. */
function inTime<T>(answer: Promise<T>): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ANSWER_MS);
    answer.then(resolve, () => resolve(null)).finally(() => clearTimeout(timer));
  });
}
