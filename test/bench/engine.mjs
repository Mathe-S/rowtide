import initialize from "@sqlite.org/sqlite-wasm";
import { createCollection, createLiveQueryCollection } from "@tanstack/db";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { ReplicaStore, ReplicaWrites } from "../../src/browser/index.ts";
import { deviceStorage } from "../../src/browser/wasm-storage.ts";
import { feedRows } from "../../src/browser/rows-feed.ts";
import { concerns } from "../../src/browser/row-changes.ts";
import { createSyncTables, raiseVersion, readSnapshot, reconcileTriggers, SocketSync, syncState } from "../../src/cloudflare/index.ts";
import { all, notSent, scope, syncReplicaSchema } from "../../src/core/index.ts";
import { defineSync, deviceRunner, drizzleSql, schemaVersionOf, visibility } from "../../src/drizzle/index.ts";
import { replicaTables } from "../../src/tanstack-db/index.ts";
import { cards, cardsDefinition, cardsSchema } from "../workers/definitions.mjs";

/**
 * What the engine itself costs, in one Node process: a replica and the
 * server half, both over SQLite WebAssembly in memory. No network, disk,
 * browser or Durable Object, so the numbers say whether a change made the
 * engine slower, not how long a person waits.
 */

const NOW = Date.UTC(2030, 0, 1);
const PERSON = "ann";
const caller = { userId: PERSON, identity: PERSON };
const none = notSent("not measured");

const tables = () => ({
  cards: visibility(cards, { roles: { editor: { rows: all }, reader: { rows: all, scoped: true } }, scope: { column: cards.owner, is: "identity" } }),
  members: none,
  notes: none,
  cardTags: none,
  cardComments: none,
});
const definition = {
  ...cardsDefinition,
  sync: defineSync(cardsSchema, { roles: ["editor", "reader"], roleOf: () => "editor", tables: tables() }),
  methods: {
    "cards.get": { type: "query", run: (ctx, args) => ctx.db.select().from(cards).where(eq(cards.id, args.id)).get() ?? null },
    "cards.page": { type: "query", run: (ctx) => ctx.db.select().from(cards).orderBy(asc(cards.id)).limit(50).all() },
    "cards.sorted": { type: "query", run: (ctx) => ctx.db.select().from(cards).orderBy(asc(cards.body)).all() },
    "cards.of": { type: "query", run: (ctx, args) => ctx.db.select().from(cards).where(and(eq(cards.owner, args.owner), eq(cards.archived, false))).all() },
    "cards.edit": { type: "mutation", instant: true, run: (ctx, args) => (ctx.db.update(cards).set({ body: args.body }).where(eq(cards.id, args.id)).run(), null) },
  },
};
/** The same cards by owner: a device holds those of the owners it follows. */
const inParts = { ...definition, sync: defineSync(cardsSchema, { roles: ["editor", "reader"], roleOf: () => "editor", tables: tables(), scopes: { owner: { args: (who) => typeof who === "string", tables: { cards: (who) => eq(cards.owner, who) } } } }) };
const SCHEMA = schemaVersionOf(definition);
const runner = deviceRunner(definition);
const idOf = (at) => `card-${String(at).padStart(6, "0")}`;
const bodyOf = (at) => `The text of card ${at}, about as long as a short note is.`;

let sqlite3;

// ---- The server ---------------------------------------------------------------------

function server(rows, { changed = 0, sockets = [], definition: its = definition } = {}) {
  const schema = schemaVersionOf(its);
  const db = new sqlite3.oo1.DB(":memory:", "c");
  const storage = deviceStorage(sqlite3, db);
  const { sql } = storage;
  for (const { idx } of definition.migrations.journal.entries)
    for (const statement of definition.migrations.migrations[`m${String(idx).padStart(4, "0")}`].split("--> statement-breakpoint")) sql.exec(statement);
  // Before the triggers: rows a device already holds.
  db.exec({
    sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
          INSERT INTO cards (id, owner, body) SELECT printf('card-%06d', i), CASE i % 10 WHEN 0 THEN '${PERSON}' ELSE 'other-' || (i % 1000) END, 'The text of card ' || i || ', about as long as a short note is.' FROM n`,
    bind: [rows],
  });
  createSyncTables(sql);
  reconcileTriggers(storage, its.sync);
  const from = syncState(sql).version;
  const commit = (count) =>
    storage.transactionSync(() => {
      const version = raiseVersion(sql, NOW);
      sql.exec("UPDATE cards SET body = body || '.' WHERE rowid <= ?", count);
      return version;
    });
  if (changed) commit(changed);
  const source = { db: drizzle(storage, { schema: cardsSchema }), sql, rules: its.sync, build: drizzleSql };
  const sync = new SocketSync({
    ctx: { getWebSockets: (tag) => sockets.filter((ws) => tag === undefined || ws.attachment.socketId === tag) },
    source,
    schemaVersion: () => schema,
    kind: "cards",
    objectName: () => "home",
    callerOf: ({ identity, role = "editor" }) => ({ identity, userId: identity, role }),
    // One socket opens the object over and over here.
    limits: { wholeAnswers: { burst: Infinity, everyMs: 1 } },
    isExpired: () => false,
    closeExpired: () => undefined,
    wireError: () => ({ code: "internal" }),
    report: (error) => {
      throw error;
    },
  });
  const ask = (role, version = from) => ({ t: "sync", protocol: 1, schema: syncReplicaSchema(schema, role), version });
  return { db, from, commit, source, sync, ask, schema };
}

function socket(at, role) {
  return {
    readyState: 1,
    sent: 0,
    attachment: { socketId: `s${at}`, caller: { identity: at ? `other-${at}` : PERSON, role }, path: "/live/cards/home" },
    send(text) {
      this.sent += text.length;
    },
    close() {},
    // As the platform does: a replica each way.
    serializeAttachment(value) {
      this.attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return structuredClone(this.attachment);
    },
  };
}

// ---- The replica -----------------------------------------------------------------------

const snapshots = new Map();
/** What the server sends a new device of an editor. */
function snapshotOf(rows) {
  if (!snapshots.has(rows)) {
    const { db, source } = server(rows);
    snapshots.set(rows, JSON.stringify(readSnapshot(source, { ...caller, role: "editor" }, () => SCHEMA)));
    db.close();
  }
  return JSON.parse(snapshots.get(rows));
}

let made = 0;
async function replica(rows, schemaVersion = SCHEMA) {
  const config = { location: { root: "bench", folder: "bench", poolName: "bench" }, loadSqlite: async () => sqlite3, unusedMs: 1e12 };
  const store = await ReplicaStore.open({ mode: "memory", sqlite3 }, config);
  const replica = await store.openReplica({ person: PERSON, object: { kind: "cards", name: `n${++made}` }, schemaVersion, migrations: definition.migrations });
  if (rows) replica.applySnapshot(snapshotOf(rows));
  return { replica, writes: new ReplicaWrites(replica), close: () => store.close() };
}

let ids = 0;
const edit = (at) => ({ id: `write-${++ids}`, method: "cards.edit", args: { id: idOf(at), body: bodyOf(at + ids) }, caller, now: NOW });
/** The delta of a commit that wrote these cards. */
const delta = (replica, ats, applied = [], body = bodyOf) => ({
  t: "delta",
  from: replica.version,
  to: replica.version + 1,
  tables: [{ table: "cards", upsert: { columns: ["id", "owner", "body", "hint", "archived"], ids: ats.map(idOf), rows: ats.map((at) => [idOf(at), at % 10 ? `other-${at % 1000}` : PERSON, body(at), null, 0]) }, remove: [] }],
  applied,
});
const ask = (replica, method, args = null) => runner.run(replica.storage(), { objectName: "n", role: "editor", method, args, caller }).value;
/** A page's watched queries: 20 of one card, 25 of one owner's, 5 of the first cards of all. */
const WATCHED = [
  ...Array.from({ length: 20 }, (_, at) => ["cards.get", { id: idOf(at * 11) }]),
  ...Array.from({ length: 25 }, (_, at) => ["cards.of", { owner: `other-${at * 10 + 1}` }]),
  ...Array.from({ length: 5 }, () => ["cards.page", null]),
];
const must = (holds, what) => {
  if (!holds) throw new Error(`The benchmark measured nothing: ${what}`);
};

/** What an answer costs on its way from the holder to the page: it is copied to the hub, and again to the tab. */
const crossing = (value) => structuredClone(structuredClone(value));

/** The replica's cards as a TanStack DB collection, with a live query of all of them in order. */
async function sortedLive({ replica }) {
  let changed;
  const read = async (asked) =>
    crossing({ local: true, version: replica.shown, point: replica.rowChanges.point, tables: Object.fromEntries(Object.entries(asked).map(([table, { since }]) => [table, replica.rowChanges.read(table, since)])) });
  const source = { read, onChange: (listener) => ((changed = listener), () => undefined), onStatus: () => () => undefined };
  const tables = replicaTables({ key: "bench", feedRows: (listener) => feedRows(source, listener), subscribe: () => () => undefined, holdScope: () => ({ release() {} }) });
  const collection = createCollection(tables.collection({ table: "cards", getKey: (card) => card.id }));
  const live = createLiveQueryCollection((q) => q.from({ card: collection }).orderBy(({ card }) => card.body));
  let heard = () => undefined;
  live.subscribeChanges(() => heard());
  await live.preload();
  return { live, tell: ({ tables, changedRows }) => new Promise((resolve) => ((heard = resolve), changed(tables, changedRows))) };
}

// ---- What is measured ----------------------------------------------------------------------

/** `setup` once, `before` ahead of each run (not timed), `run` timed; `runs` at most. */
const CASES = [
  ...[1_000, 10_000, 100_000].flatMap((rows) => [
    {
      name: `replica: first snapshot, ${rows} rows`,
      setup: () => ({ snapshot: snapshotOf(rows) }),
      before: async (state) => {
        await state.at?.close();
        state.at = await replica(0);
      },
      run: ({ at, snapshot }) => must(at.replica.applySnapshot(snapshot).status === "applied", "a snapshot"),
      close: ({ at }) => at.close(),
    },
    {
      name: `replica: query one of ${rows} rows by key`,
      setup: () => replica(rows),
      run: ({ replica }, turn) => must(ask(replica, "cards.get", { id: idOf((turn * 37) % rows) }), "a query"),
    },
    {
      name: `replica: query 50 of ${rows} rows in order`,
      setup: () => replica(rows),
      run: ({ replica }) => must(ask(replica, "cards.page").length === 50, "a query"),
    },
    {
      name: `replica: instant write among ${rows} rows`,
      setup: () => replica(rows),
      before: (state, turn) => {
        if (state.last) must(state.writes.drain(runner, [delta(state.replica, [state.last.at], [state.last.write.id], () => state.last.write.args.body)]).inPlace, "a confirmation in place");
        const at = (turn * 37) % rows;
        state.last = { at, write: edit(at) };
      },
      run: ({ writes, last }) => must("value" in writes.write(runner, last.write), "a write"),
    },
  ]),
  ...[1, 100, 1_000].map((waiting) => ({
    name: `replica: another's change under ${waiting} waiting writes`,
    setup: async () => {
      const made = await replica(10_000);
      for (let at = 0; at < waiting; at++) made.writes.write(runner, edit(at));
      return made;
    },
    run: ({ writes, replica }) => must(writes.drain(runner, [delta(replica, [5_000])]).status === "applied", "a rebase"),
  })),
  // What a change costs the queries a page shows. By row, only those it can matter to run again: here the first cards of all.
  ...[["table", 50], ["row", 5]].map(([by, expected]) => ({
    name: `replica: another's change under 50 watched queries, told by ${by}`,
    setup: async () => {
      const made = await replica(10_000);
      const watch = ([method, args]) => {
        const answer = runner.run(made.replica.storage(), { objectName: "n", role: "editor", method, args, caller });
        made.replica.rowChanges.follow(answer.rows);
        return answer;
      };
      return { ...made, watch, answers: WATCHED.map(watch) };
    },
    run: ({ writes, replica, watch, answers }, turn) => {
      const { tables, changedRows } = writes.drain(runner, [delta(replica, [5_000 + (turn % 10) * 10], [], (at) => bodyOf(at + turn + 1))]);
      let ran = 0;
      answers.forEach((answer, at) => {
        if (!concerns(answer, tables, by === "row" ? changedRows.tables : undefined)) return;
        answers[at] = watch(WATCHED[at]);
        ran++;
      });
      must(ran === expected, `${ran} of 50 queries ran again`);
    },
  })),
  // What TanStack DB is for: a long list that stays in order. Its price is the opening.
  {
    name: "sorted list of 10000 rows: opened as a live query",
    setup: () => replica(10_000),
    run: async (made) => must((await sortedLive(made)).live.size === 10_000, "a live query"),
  },
  ...["the query run again", "a live query"].map((how) => ({
    name: `sorted list of 10000 rows: one changed, by ${how}`,
    setup: async () => {
      const made = await replica(10_000);
      return how === "a live query" ? { ...made, ...(await sortedLive(made)) } : made;
    },
    before: (state, turn) => {
      const write = edit((turn * 37) % 10_000);
      write.args.body = bodyOf((turn * 7_919) % 10_000) + turn;
      state.changed = state.writes.write(runner, write);
      state.body = write.args.body;
    },
    run: async (state) => {
      if (state.tell) await state.tell(state.changed);
      const rows = state.tell ? state.live.toArray : crossing(ask(state.replica, "cards.sorted"));
      must(rows.length === 10_000, "a list");
      state.rows = rows;
    },
    after: ({ rows, body }) => must(rows.some((row) => row.body === body), "the change"),
  })),
  {
    name: "replica: a delta of 500 rows",
    setup: () => replica(10_000),
    run: ({ writes, replica }) => must(writes.drain(runner, [delta(replica, Array.from({ length: 500 }, (_, at) => at))]).status === "applied", "a delta"),
  },
  // The whole of a first opening but the network: the snapshot, which has no cards, and the part the page uses.
  {
    name: "opening: an object of 100000 rows, with one part of 100 rows",
    setup: () => {
      const sockets = [socket(1, "editor")];
      return { ...server(100_000, { sockets, definition: inParts }), ws: sockets[0] };
    },
    before: async (state) => {
      await state.at?.close();
      state.at = await replica(0, state.schema);
      state.ws.attachment = socket(1, "editor").attachment;
    },
    run: ({ at, source, sync, ask, schema, ws }) => {
      const sent = [];
      ws.send = (text) => sent.push(text);
      const snapshot = JSON.stringify(readSnapshot(source, { ...caller, role: "editor" }, () => schema));
      must(at.replica.applySnapshot(JSON.parse(snapshot)).status === "applied", "a snapshot");
      sync.receive(ws, { ...ask("editor", at.replica.version), protocol: 2, n: 1 });
      sync.receive(ws, { t: "follow", ...scope("owner", "other-1") });
      must(at.writes.drain(runner, sent.map((text) => JSON.parse(text)).filter(({ t }) => t === "delta" || t === "followed")).status === "applied", "a part");
      must(at.replica.scopes.size === 1 && at.replica.storage().sql.exec("SELECT count(*) AS n FROM cards").toArray()[0].n === 100, "a part");
    },
    close: async ({ at, db }) => {
      await at.close();
      db.close();
    },
  },
  ...[1, 500, 5_000, 5_001].map((changed) => ({
    name: `server: catch-up over ${changed} changes among 10000 rows`,
    setup: () => server(10_000, { changed }),
    run: ({ sync, ask }) => {
      const sent = sync.catchUp({ identity: PERSON }, ask("editor"), "/live/cards/home");
      must(sent[0].t === (changed > 5_000 ? "visible" : "delta"), "a catch-up");
    },
    close: ({ db }) => db.close(),
  })),
  ...["editor", "reader"].flatMap((role) =>
    [1, 100, 1_000].map((count) => ({
      name: `server: one change to ${count} ${role === "editor" ? "sockets that see every row" : "sockets with rows of their own"}`,
      setup: () => {
        const sockets = Array.from({ length: count }, (_, at) => socket(at, role));
        const made = server(10_000, { sockets });
        for (const ws of sockets) made.sync.receive(ws, made.ask(role));
        return { ...made, sockets };
      },
      before: (state) => {
        state.version = state.commit(1);
      },
      run: ({ sync, version }) => sync.afterCommit(new Map([["cards", { table: "cards" }]]), version, ["cards"]),
      close: ({ db }) => db.close(),
    })),
  ),
  {
    name: "server: snapshot of 10000 rows",
    setup: () => server(10_000),
    run: ({ source }) => must(JSON.stringify(readSnapshot(source, { ...caller, role: "editor" }, () => SCHEMA)).length > 1e5, "a snapshot"),
    close: ({ db }) => db.close(),
  },
];

const percentile = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];

/** Runs every case for `ms` of measured time (at least five runs), and gives each one's times in ms. */
export async function bench({ ms = 700, only = null, say = () => undefined } = {}) {
  sqlite3 ??= await initialize();
  const results = {};
  for (const { name, setup, before, run, after, close = (state) => state.close?.() } of CASES) {
    if (only && !name.includes(only)) continue;
    const state = await setup();
    const times = [];
    let measured = 0;
    // The first runs compile and warm up.
    for (let turn = 0; turn < 5_000 && (measured < ms || times.length < 5); turn++) {
      await before?.(state, turn);
      const started = performance.now();
      const running = run(state, turn);
      if (running) await running;
      const took = performance.now() - started;
      after?.(state);
      if (turn < 3) continue;
      times.push(took);
      measured += took;
    }
    await close(state);
    times.sort((a, b) => a - b);
    const round = (value) => Number(value.toPrecision(3));
    results[name] = { runs: times.length, p50: round(percentile(times, 0.5)), p95: round(percentile(times, 0.95)), p99: round(percentile(times, 0.99)) };
    say(name, results[name]);
  }
  return results;
}
