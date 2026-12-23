import { beforeAll, describe, expect, it } from "vitest";
import { ReplicaStore, ReplicaWrites } from "../../src/browser/index.ts";
import { concerns, RowChanges } from "../../src/browser/row-changes.ts";
import { deviceStorage } from "../../src/browser/wasm-storage.ts";
import { createReplicaRunner } from "../../src/core/index.ts";
import { rowsRead, trackedStorage } from "../../src/drizzle/index.ts";
import { filterIn } from "../../src/drizzle/tracking.ts";
import { label, migrations, READER_CARD_COLUMNS, SCHEMA } from "../support/replicas.mjs";
import { cardsRunner as runner, loadSqlite, MIA, storeConfig } from "../support/replica/cards.mjs";

// Which rows a transaction changed (src/browser/row-changes.ts), compared with
// the whole tables before and after it, and which rows a query looked for
// (src/drizzle/tracking.ts), compared with what it gives.

let sqlite3;
beforeAll(async () => {
  sqlite3 = await loadSqlite();
  // Every refused statement would be a line.
  sqlite3.config.warn = () => undefined;
});

/** A small seeded generator, so that a failure comes again. */
function random(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A key of each kind, another unique column, cascades, and columns that compare in ways of their own. */
const TABLES = {
  texts: { sql: "CREATE TABLE texts (id TEXT PRIMARY KEY NOT NULL, v TEXT COLLATE NOCASE, n INTEGER, u TEXT UNIQUE)", columns: ["id", "v", "n", "u"] },
  integers: { sql: "CREATE TABLE integers (v TEXT, id INTEGER PRIMARY KEY, n REAL, u INTEGER UNIQUE)", columns: ["v", "id", "n", "u"] },
  pairs: { sql: "CREATE TABLE pairs (v, b INTEGER NOT NULL, n NUMERIC, a TEXT NOT NULL, PRIMARY KEY (a, b))", columns: ["v", "b", "n", "a"] },
  bare: { sql: "CREATE TABLE bare (v TEXT COLLATE RTRIM, n INTEGER, b TEXT, a INTEGER, PRIMARY KEY (a, b)) WITHOUT ROWID", columns: ["v", "n", "b", "a"] },
  children: { sql: "CREATE TABLE children (id INTEGER PRIMARY KEY, v TEXT REFERENCES texts(id) ON DELETE CASCADE ON UPDATE CASCADE, n INTEGER)", columns: ["id", "v", "n"] },
  keyless: { sql: "CREATE TABLE keyless (v TEXT, n INTEGER)", columns: ["v", "n"] },
  made: { sql: "CREATE TABLE made (id INTEGER PRIMARY KEY, n INTEGER, twice INTEGER GENERATED ALWAYS AS (n * 2) VIRTUAL, v TEXT)", columns: ["id", "n", "v"] },
};

function database() {
  const db = new sqlite3.oo1.DB(":memory:", "c");
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE _own (x)");
  for (const { sql } of Object.values(TABLES)) db.exec(sql);
  return db;
}

const VALUES = ["a", "A", "b ", "b", "1", "01", 1, 2, 3, "3", null, "x", 1.5];
const pick = (r, list) => list[Math.floor(r() * list.length)];
const dump = (db, table) => db.selectObjects(`SELECT * FROM ${table}`);
const text = (rows) => rows.map((row) => JSON.stringify(row)).sort();

/** A statement of any kind on any table. What it breaks is refused, as in life. */
function change(db, r) {
  const table = pick(r, Object.keys(TABLES));
  const { columns } = TABLES[table];
  const value = () => pick(r, VALUES);
  const [column, other] = [pick(r, columns), pick(r, columns)];
  const [sql, bind] = pick(r, [
    () => [`INSERT OR REPLACE INTO ${table} (${columns.join()}) VALUES (${columns.map(() => "?").join()})`, columns.map(value)],
    () => [`INSERT INTO ${table} (${columns.join()}) VALUES (${columns.map(() => "?").join()})`, columns.map(value)],
    () => [`UPDATE OR REPLACE ${table} SET ${column} = ? WHERE ${other} = ?`, [value(), value()]],
    () => [`UPDATE ${table} SET ${column} = ${column}`, []],
    () => [`DELETE FROM ${table} WHERE ${column} = ?`, [value()]],
    () => (r() < 0.2 ? [`DELETE FROM ${table}`, []] : ["INSERT INTO _own VALUES (?)", [1]]),
  ])();
  try {
    db.exec({ sql, bind: bind.length ? bind : undefined });
  } catch (error) {
    if (!/constraint|mismatch/i.test(error.message)) throw error;
  }
}

const COLUMNS = ["id", "v", "n", "a", "b", "u"];

describe("the rows a transaction changed", () => {
  it("are those that differ after it, whatever wrote them, and every value they had or have", () => {
    const told = { rows: 0, none: 0, any: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const r = random(seed);
      const db = database();
      const changes = new RowChanges(sqlite3, db);
      changes.follow(Object.fromEntries(Object.entries(TABLES).map(([table, { columns }]) => [table, [Object.fromEntries(columns.map((column) => [column, []]))]])));
      for (let turn = 0; turn < 12; turn++) {
        const before = Object.fromEntries(Object.keys(TABLES).map((table) => [table, dump(db, table)]));
        const point = changes.point;
        const { tables, changedRows } = changes.record(() => {
          db.exec("BEGIN");
          for (let left = Math.floor(r() * 5); left >= 0; left--) {
            db.exec("SAVEPOINT one");
            change(db, r);
            if (r() < 0.5) change(db, r);
            db.exec(r() < 0.3 ? "ROLLBACK TO one; RELEASE one" : "RELEASE one");
          }
          db.exec("COMMIT");
          return { tables: ["texts"] };
        });
        expect(changedRows.point).toEqual({ ...point, changes: point.changes + 1 });
        for (const [table, { columns }] of Object.entries(TABLES)) {
          const now = dump(db, table);
          const [was, is] = [text(before[table]), text(now)];
          const differ = [...before[table].filter((row) => !is.includes(JSON.stringify(row))), ...now.filter((row) => !was.includes(JSON.stringify(row)))];
          const rows = changedRows.tables[table];
          // Rows that can't be told apart: all it says is that they were written.
          if (table === "keyless" || table === "made") {
            if (differ.length || was.length !== is.length) expect(tables).toContain(table);
            expect(rows ?? undefined).toBeUndefined();
            told.any++;
            continue;
          }
          expect(tables.includes(table), `seed ${seed}, ${table}`).toBe(table === "texts" || differ.length > 0);
          if (!differ.length) {
            expect(rows ?? null).toBeNull();
            if (tables.includes(table)) told.none++;
            continue;
          }
          told.rows++;
          for (const column of columns) {
            const values = [...new Set(differ.map((row) => row[column]))];
            for (const value of values) expect(concerns({ tables: [table], rows: { [table]: [{ [column]: [value] }] } }, tables, changedRows.tables), `seed ${seed}, ${table}.${column} ${value}`).toBe(true);
            expect(rows[column].length).toBeLessThanOrEqual(values.length);
          }
        }
      }
      db.close();
    }
    expect(told.rows).toBeGreaterThan(800);
    expect(told.none).toBeGreaterThan(300);
  });

  it("never leave out one that a query's answer changes with", () => {
    let [skipped, ran] = [0, 0];
    for (let seed = 1; seed <= 100; seed++) {
      const r = random(seed * 7919);
      const db = database();
      const changes = new RowChanges(sqlite3, db);
      const storage = deviceStorage(sqlite3, db);
      const watched = Array.from({ length: 12 }, () => {
        const table = pick(r, Object.keys(TABLES));
        const { columns } = TABLES[table];
        const bindings = [];
        const some = () => {
          const count = 1 + Math.floor(r() * 3);
          for (let left = count; left > 0; left--) bindings.push(pick(r, VALUES.filter((value) => value !== null)));
          return Array(count).fill("?").join(", ");
        };
        const column = () => (r() < 0.8 ? `"${table}"."${pick(r, columns)}"` : `"${pick(r, columns)}"`);
        const condition = (depth) => {
          const kind = r();
          if (depth && kind < 0.25) return `(${condition(depth - 1)} and ${condition(depth - 1)})`;
          if (depth && kind < 0.4) return `(${condition(depth - 1)} or ${condition(depth - 1)})`;
          if (depth && kind < 0.45) return `not ${condition(depth - 1)}`;
          if (kind < 0.7) return `${column()} = ${bindings.push(pick(r, VALUES.filter((value) => value !== null))) && "?"}`;
          if (kind < 0.9) return `${column()} in (${some()})`;
          return `${column()} is not null`;
        };
        const query = `select "${pick(r, columns)}", "${pick(r, columns)}" from "${table}" where ${condition(2)}${r() < 0.5 ? ` and ${condition(1)}` : ""} order by 1, 2${r() < 0.3 ? " limit 2" : ""}`;
        return { table, query, bindings };
      });
      const run = ({ query, bindings }) => {
        const tracked = { read: new Set(), written: new Set(), rows: {}, whole: new Set() };
        const value = trackedStorage(storage, Object.keys(TABLES), () => tracked).sql.exec(query, ...bindings).toArray();
        const rows = rowsRead(tracked);
        changes.follow(rows);
        return { value: JSON.stringify(value), tables: [...tracked.read], rows };
      };
      let answers = watched.map(run);
      for (let turn = 0; turn < 12; turn++) {
        const { tables, changedRows } = changes.record(() => {
          db.exec("BEGIN");
          for (let left = Math.floor(r() * 3); left >= 0; left--) change(db, r);
          db.exec("COMMIT");
          return { tables: [] };
        });
        answers = watched.map((query, at) => {
          const now = run(query);
          if (tables.includes(query.table) && concerns(answers[at], tables, changedRows?.tables)) ran++;
          else {
            if (tables.includes(query.table)) skipped++;
            expect(now.value, `seed ${seed}: ${query.query} with ${JSON.stringify(query.bindings)}`).toBe(answers[at].value);
          }
          return now;
        });
      }
      db.close();
    }
    expect(skipped).toBeGreaterThan(400);
    expect(ran).toBeGreaterThan(500);
  }, 60_000);

  it("are any of a table's when there are many of them, or a value is long", () => {
    const db = database();
    const changes = new RowChanges(sqlite3, db);
    changes.follow({ integers: [{ id: [1], v: ["a"] }] });
    const insert = (from, count, value) => changes.record(() => (db.exec({ sql: "INSERT INTO integers (id, v) WITH RECURSIVE n(i) AS (SELECT ?2 UNION ALL SELECT i + 1 FROM n WHERE i < ?3) SELECT i, ?1 FROM n", bind: [value, from, from + count - 1] }), { tables: [] }));
    expect(insert(1, 100, "a").changedRows.tables.integers.id).toHaveLength(100);
    expect(insert(1_001, 1_000, "a")).toMatchObject({ tables: ["integers"], changedRows: { tables: {} } });
    expect(insert(3_001, 1, "x".repeat(2_000)).changedRows.tables.integers).toEqual({ id: [3_001] });
    db.close();
  });

  it("are any of a table's when a key has a NULL, which several rows may share", () => {
    const db = database();
    db.exec("CREATE TABLE loose (id TEXT PRIMARY KEY, v TEXT); INSERT INTO loose VALUES (NULL, 'a'), (NULL, 'b')");
    const changes = new RowChanges(sqlite3, db);
    changes.follow({ loose: [{ v: ["a"] }] });
    expect(changes.record(() => (db.exec("UPDATE loose SET v = 'c' WHERE v = 'b'"), { tables: [] }))).toMatchObject({ tables: ["loose"], changedRows: { tables: {} } });
    db.close();
  });

  it("are numbered, and what isn't recorded leaves a gap", () => {
    const db = database();
    const changes = new RowChanges(sqlite3, db);
    const { opening } = changes.point;
    const nothing = changes.record(() => ({ tables: [] }));
    expect([nothing, changes.point]).toEqual([{ tables: [] }, { opening, changes: 0 }]);
    expect(() =>
      changes.record(() => {
        throw new Error("no");
      }),
    ).toThrow("no");
    changes.moved();
    expect(changes.record(() => ({ tables: ["texts"] })).changedRows).toEqual({ point: { opening, changes: 3 }, tables: { texts: null } });
    // Another replica of the same worker.
    expect(new RowChanges(sqlite3, db).point.opening).not.toBe(opening);
    db.close();
  });

  it("aren't told by a SQLite without the hook", () => {
    const db = database();
    const changes = new RowChanges({ ...sqlite3, capi: { ...sqlite3.capi, sqlite3_preupdate_hook: undefined } }, db);
    const result = changes.record(() => (db.exec("INSERT INTO texts (id) VALUES ('a')"), { tables: ["texts"] }));
    expect([result, changes.point.changes]).toEqual([{ tables: ["texts"] }, 1]);
    db.close();
  });
});

describe("a replica's changes", () => {
  const snapshot = {
    schema: label("reader"),
    version: 1,
    tables: [
      { table: "cards", columns: READER_CARD_COLUMNS, ids: ["a", "b"], rows: [["a", "mia", "house", 0], ["b", "noah", "cat", 0]] },
      { table: "card_tags", columns: ["card_id", "tag"], ids: ['["a","pet"]'], rows: [["a", "pet"]] },
    ],
  };
  const delta = (from, rows, remove = [], applied = []) => ({
    t: "delta",
    from,
    to: from + 1,
    tables: [{ table: "cards", upsert: { columns: READER_CARD_COLUMNS, ids: rows.map(([id]) => id), rows }, remove }],
    applied,
  });
  async function open() {
    const store = await ReplicaStore.open({ mode: "memory", sqlite3 }, storeConfig);
    const replica = await store.openReplica({ person: "mia", object: { kind: "deck", name: "home" }, schemaVersion: SCHEMA, migrations });
    replica.applySnapshot(snapshot);
    replica.rowChanges.follow({ cards: [{ owner: ["mia"], id: ["a"] }] });
    return { replica, writes: new ReplicaWrites(replica), close: () => store.close() };
  }
  let ids = 0;
  const setBody = (id, body) => ({ id: `w${++ids}`, method: "cards.setBody", args: { id, body }, now: 1, caller: MIA });

  it("leave out what a rebase undoes and runs again as it was", async () => {
    const { writes, close } = await open();
    expect(writes.write(runner, setBody("a", "house!")).changedRows.tables).toEqual({ cards: { owner: ["mia"], id: ["a"] } });
    const other = writes.drain(runner, [delta(1, [["b", "ivy", "cat", 0]])]);
    expect(other.changedRows.tables).toEqual({ cards: { owner: ["noah", "ivy"], id: ["b"] } });
    // The object sends a row as the replica has it.
    const same = writes.drain(runner, [delta(2, [["b", "ivy", "cat", 0]])]);
    expect([same.tables, same.changedRows.tables]).toEqual([["cards"], { cards: null }]);
    close();
  });

  it("name the tables a trigger reached", async () => {
    const { replica, writes, close } = await open();
    replica.db.exec("CREATE TRIGGER tags_go AFTER UPDATE ON cards BEGIN DELETE FROM card_tags WHERE card_id = OLD.id; END");
    const { tables, changedRows } = writes.write(runner, setBody("a", "house!"));
    expect(tables.sort()).toEqual(["card_tags", "cards"]);
    expect(changedRows.tables).toEqual({ cards: { owner: ["mia"], id: ["a"] }, card_tags: {} });
    close();
  });

  it("leave a gap after a snapshot, a replica emptied and writes taken off the list", async () => {
    const { replica, writes, close } = await open();
    const before = () => replica.rowChanges.point.changes;
    for (const move of [
      () => writes.applySnapshot(runner, snapshot),
      () => replica.receive(delta(1, [["b", "ivy", "cat", 0]])),
      () => (writes.write(runner, setBody("a", "house!")), writes.forget(runner, writes.ids)),
      () => replica.reset(),
    ]) {
      const at = before();
      move();
      expect(before()).toBeGreaterThan(at);
    }
    close();
  });

  it("aren't told when a rebase empties the replica", async () => {
    const { replica, writes, close } = await open();
    writes.write(runner, setBody("a", "house!"));
    const { changes } = replica.rowChanges.point;
    replica.db.exec("DELETE FROM cards WHERE id = 'a'");
    const result = writes.drain(runner, [delta(1, [["b", "ivy", "cat", 0]])]);
    expect(result).toMatchObject({ status: "reset", tables: [] });
    expect(result).not.toHaveProperty("changedRows");
    expect(replica.rowChanges.point.changes).toBeGreaterThan(changes);
    close();
  });
});

describe("the rows a query looked for", () => {
  const cards = (query) => {
    const filter = filterIn(query);
    return filter && Object.fromEntries(filter.columns.map(({ name, first, count }) => [name, [first, count]]));
  };

  it.each([
    [`select "id" from "cards" where "cards"."id" = ?`, { id: [0, 1] }],
    [`select "id" from "cards" where ("cards"."owner" = ? and "cards"."due" < ? and "cards"."id" in (?, ?, ?)) order by "cards"."id" asc limit ?`, { owner: [0, 1], id: [2, 3] }],
    [`select count(*) from "cards" where ("cards"."owner" = ? and ("cards"."due" < ? or "cards"."id" = ?) and "cards"."at" = ?)`, { owner: [0, 1], at: [3, 1] }],
    [`select "id" from "cards" where ("cards"."owner" = ? and not ("cards"."id" = ? and "cards"."at" = ?))`, { owner: [0, 1] }],
    [`select "id", ? from "cards" where "id" = ? group by "at" having "at" = ?`, { id: [1, 1] }],
    [`select "a ? b", " or " from "cards" where "cards"."what? and" = ? and "id" = ?`, { "what? and": [0, 1], id: [1, 1] }],
  ])("%s", (query, columns) => {
    expect(filterIn(query)?.table).toBe("cards");
    expect(cards(query)).toEqual(columns);
  });

  it.each([
    ["a whole table", `select "id" from "cards"`],
    ["either of two", `select "id" from "cards" where ("cards"."id" = ? or "cards"."owner" = ?)`],
    ["either, with an AND in it", `select "id" from "cards" where "cards"."id" = ? and "cards"."at" = ? or "cards"."owner" = ?`],
    ["brackets compared", `select "id" from "cards" where ("id" = ? and "at" = ?) = ("owner" = ?)`],
    ["none of these", `select "id" from "cards" where "cards"."id" not in (?, ?)`],
    ["another way to compare", `select "id" from "cards" where "cards"."id" = ? collate nocase`],
    ["between", `select "id" from "cards" where "cards"."at" between ? and "id" = ?`],
    ["a subquery", `select "id" from "cards" where "cards"."id" = ? and "cards"."id" in (select "card_id" from "tags")`],
    ["a join", `select "id" from "cards" inner join "tags" on "tags"."card_id" = "cards"."id" where "cards"."id" = ?`],
    ["two tables", `select "id" from "cards", "tags" where "cards"."id" = ?`],
    ["another table's column", `select "id" from "cards" where "tags"."id" = ?`],
    ["text in quotes", `select "id" from "cards" where "cards"."owner" = ' and ' and "cards"."id" = ?`],
    ["a comment", `select "id" from "cards" where "cards"."id" = ? -- and`],
    ["numbered bindings", `select "id" from "cards" where "cards"."id" = ?1`],
    ["a write", `update "cards" set "body" = ? where "cards"."id" = ?`],
  ])("are any of the table's for %s", (_, query) => {
    expect(filterIn(query)).toBeNull();
  });

  it("are each statement's, and any row once one of them says no more", () => {
    const tracked = { read: new Set(), written: new Set(), rows: {}, whole: new Set() };
    const { sql } = trackedStorage({ sql: { exec: () => [] }, transactionSync: (run) => run() }, ["cards", "tags"], () => tracked);
    sql.exec(`select "id" from "cards" where "id" = ?`, "a");
    sql.exec(`select "id" from "cards" where "owner" = ? and "at" in (?, ?)`, "ann", 1, 2);
    sql.exec(`select "id" from "tags" where "card_id" = ?`, "a");
    expect(rowsRead(tracked)).toEqual({ cards: [{ id: ["a"] }, { owner: ["ann"], at: [1, 2] }], tags: [{ card_id: ["a"] }] });
    sql.exec(`select "id" from "tags"`);
    expect(rowsRead(tracked)).toEqual({ cards: [{ id: ["a"] }, { owner: ["ann"], at: [1, 2] }] });
  });

  it("aren't said for a table that the check of a whole answer read too", () => {
    const rows = { cards: [{ id: ["a"] }], scores: [{ week: [1] }] };
    const checking = createReplicaRunner({
      kind: "deck",
      schemaVersion: SCHEMA,
      migrations,
      verdict: () => null,
      query: (name) => () => ({ outcome: { value: 1 }, tables: ["cards", "scores"], rows, ...(name === "checked" ? { complete: () => ({ complete: true, tables: ["scores"] }) } : {}) }),
      instant: [],
      mutation: () => undefined,
      refusal: () => null,
    });
    const run = (method) => checking.run(null, { objectName: "home", role: "reader", method, args: null, caller: MIA });
    expect(run("plain").rows).toEqual(rows);
    expect(run("checked")).toMatchObject({ tables: ["cards", "scores"], rows: { cards: [{ id: ["a"] }] } });
    expect(run("checked").rows).not.toHaveProperty("scores");
  });
});
