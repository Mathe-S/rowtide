import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { ReplicaStore, ReplicaWrites } from "../../src/browser/index.ts";
import { Checksum } from "../../src/core/checksum.ts";
import { createReplicaRunner } from "../../src/core/index.ts";
import { all, defineObject } from "../../src/drizzle/index.ts";
import { diskFiles } from "../support/replicas.mjs";
import { loadSqlite } from "../support/todo-list.mjs";

// What a host's migrations may have besides plain tables: triggers, CHECKs and columns
// worked out from others. The rows sent are what the object's own SQLite holds.

const CONFIG = { location: { poolName: "test", root: "/lists/", suffix: ".db" }, unusedMs: 3_600_000, loadSqlite };

let sqlite3;
let store;
let replica;
let writes;
let runner;
beforeEach(async () => void (sqlite3 = await loadSqlite()));
afterEach(() => store?.close());

/** A replica of these tables, with a snapshot at version 1. Its one instant method runs the SQL it is given. */
async function opened(statements, tables) {
  const migrations = { journal: { entries: [{ idx: 0, tag: "0000" }] }, migrations: { m0000: statements.join("--> statement-breakpoint\n") } };
  runner = createReplicaRunner({
    kind: "list",
    schemaVersion: "v1",
    migrations,
    verdict: () => null,
    query: () => undefined,
    instant: ["sql"],
    mutation: () => (storage, { args }) => {
      try {
        storage.sql.exec(args);
        return { outcome: { value: null }, read: [], written: [] };
      } catch (error) {
        return { outcome: { error }, read: [], written: [] };
      }
    },
    refusal: () => null,
  });
  store = await ReplicaStore.open({ mode: "saved", files: diskFiles(sqlite3).files, sqlite3 }, CONFIG);
  replica = await store.openReplica({ person: "ann", object: { kind: "list", name: "home" }, schemaVersion: "v1", migrations });
  writes = new ReplicaWrites(replica);
  writes.applySnapshot(runner, { schema: "v1:member", version: 1, tables });
}
const rows = (table, columns, ...held) => ({ table, columns, ids: held.map(([id]) => id), rows: held });
const change = (table, columns, ...held) => ({ table, upsert: rows(table, columns, ...held), remove: [] });
const delta = (from, tables, applied = []) => ({ t: "delta", from, to: from + 1, tables, applied });
const run = (id, statement) => writes.write(runner, { id, method: "sql", args: statement, now: 1, caller: { user: "ann" } });
const refuse = (id) => writes.drain(runner, [{ t: "refused", id, error: { code: "forbidden" } }]).status;
const held = (table) => replica.db.selectArrays(`SELECT * FROM ${table} ORDER BY 1`);

describe("a host's triggers", () => {
  const COUNTED = [
    "CREATE TABLE lists (id TEXT PRIMARY KEY NOT NULL, items INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, list TEXT NOT NULL)",
    "CREATE TRIGGER items_in AFTER INSERT ON items BEGIN UPDATE lists SET items = items + 1 WHERE id = NEW.list; END",
    "CREATE TRIGGER items_out AFTER DELETE ON items BEGIN UPDATE lists SET items = items - 1 WHERE id = OLD.list; END",
  ];
  const LISTS = rows("lists", ["id", "items"], ["l", 1]);
  const ITEMS = rows("items", ["id", "list"], ["a", "l"]);

  it("don't run over the rows of a snapshot, whole or in pages, or of a delta", async () => {
    await opened(COUNTED, [LISTS, ITEMS]);
    expect(held("lists")).toEqual([["l", 1]]);
    writes.drain(runner, [delta(1, [change("lists", ["id", "items"], ["l", 2]), change("items", ["id", "list"], ["b", "l"])])]);
    expect([replica.shown, held("lists")]).toEqual([2, [["l", 2]]]);
    writes.beginSnapshot({ t: "start", schema: "v1:member", version: 5, life: "x" });
    for (const page of [LISTS, ITEMS]) replica.addPage(page);
    writes.endSnapshot(runner, { version: 5 });
    expect([replica.shown, held("lists")]).toEqual([5, [["l", 1]]]);
  });

  it("run with an instant write, each time it runs, and not as it is undone", async () => {
    await opened(COUNTED, [LISTS, ITEMS]);
    run("w", "INSERT INTO items VALUES ('b', 'l')");
    run("x", "DELETE FROM items WHERE id = 'a'");
    run("y", "INSERT INTO items VALUES ('c', 'l')");
    expect(held("lists")).toEqual([["l", 2]]);
    writes.drain(runner, [delta(1, [change("lists", ["id", "items"], ["l", 5])])]);
    expect(held("lists")).toEqual([["l", 6]]);
    expect([refuse("x"), held("lists")]).toEqual(["applied", [["l", 7]]]);
    refuse("w");
    refuse("y");
    expect([held("lists"), held("items"), replica.shown]).toEqual([[["l", 5]], [["a", "l"]], 2]);
  });

  it("leave a row's time as it was when a write to it is undone", async () => {
    // The guide's own trigger.
    const stamp = "CREATE TRIGGER stamp AFTER UPDATE ON notes WHEN NEW.updated_at IS OLD.updated_at BEGIN UPDATE notes SET updated_at = 1700000000 WHERE id = NEW.id; END";
    await opened(["CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL)", stamp], [rows("notes", ["id", "title", "updated_at"], ["n", "tea", 5])]);
    run("w", "UPDATE notes SET title = 'salt'");
    expect(held("notes")).toEqual([["n", "salt", 1700000000]]);
    expect([refuse("w"), held("notes")]).toEqual(["applied", [["n", "tea", 5]]]);
  });

  it("stay off after a write that couldn't run", async () => {
    await opened(COUNTED, [LISTS, ITEMS]);
    expect(run("w", "INSERT INTO nowhere VALUES (1)")).toMatchObject({ local: false, reason: "unavailable" });
    writes.drain(runner, [delta(1, [change("items", ["id", "list"], ["b", "l"])])]);
    expect(held("lists")).toEqual([["l", 1]]);
  });
});

describe("a CHECK", () => {
  const NOTES = ["CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL CHECK (title <> ''), kind TEXT NOT NULL CHECK (kind IN ('open', 'closed')))"];

  it("lets the object's rows in, also with a column the role isn't sent", async () => {
    await opened(NOTES, [rows("notes", ["id", "title"], ["n", "tea"])]);
    expect(held("notes")).toEqual([["n", "tea", ""]]);
  });

  it("holds for an instant write, in the columns it writes", async () => {
    await opened(NOTES, [rows("notes", ["id", "title"], ["n", "tea"])]);
    expect(run("w1", "UPDATE notes SET title = ''")).toMatchObject({ local: false, reason: "unavailable" });
    expect(run("w2", "UPDATE notes SET title = 'salt'")).toMatchObject({ local: true });
    expect([refuse("w2"), held("notes")]).toEqual(["applied", [["n", "tea", ""]]]);
  });
});

describe("a generated column", () => {
  const NOTES = ["CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, slug TEXT GENERATED ALWAYS AS (lower(title)) STORED, size INTEGER AS (length(title)))"];
  const COLUMNS = ["id", "title", "slug", "size"];

  it("is one of those the kit sends", () => {
    const notes = sqliteTable("notes", { id: text().primaryKey(), title: text().notNull(), slug: text().generatedAlwaysAs(sql`lower(title)`, { mode: "stored" }) });
    const kit = defineObject({ kind: "list", schema: { notes }, migrations: [{ tag: "0000", sql: NOTES[0] }], roles: ["reader"], visibility: { notes: { reader: all } }, methods: () => ({}) });
    expect(kit.sync.tables.get("notes").roles.get("reader").columns).toEqual(["id", "title", "slug"]);
  });

  it("is worked out here, for the object's rows and for a write's", async () => {
    await opened(NOTES, [rows("notes", COLUMNS, ["n", "Tea", "tea", 3])]);
    expect(held("notes")).toEqual([["n", "Tea", "tea", 3]]);
    run("w", "UPDATE notes SET title = 'Salt'");
    // The object's row is the one here, so nothing is undone.
    expect(writes.drain(runner, [delta(1, [change("notes", COLUMNS, ["n", "Salt", "salt", 4])], ["w"])])).toMatchObject({ status: "applied", inPlace: true });
    expect(held("notes")).toEqual([["n", "Salt", "salt", 4]]);
    const sum = new Checksum();
    sum.add("n", ["n", "Salt", "salt", 4]);
    expect(replica.check({ t: "check", version: 2, tables: [{ table: "notes", columns: COLUMNS, ...sum.value }] })).toEqual({ version: 2, mismatches: [] });
  });

  it("comes from a filler where the role isn't sent what it is made of", async () => {
    await opened(NOTES, [rows("notes", ["id", "slug"], ["n", "tea"])]);
    // docs/schema-and-migrations.md says so.
    expect(held("notes")).toEqual([["n", "", "", 0]]);
  });

  it("or an expression may be unique, though the role isn't sent what it is made of", async () => {
    const index = "CREATE UNIQUE INDEX notes_by_slug ON notes (slug)";
    await opened([...NOTES, index, "CREATE TABLE tags (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL)", "CREATE UNIQUE INDEX tags_by_name ON tags (lower(name))"], [
      rows("notes", ["id"], ["a"], ["b"]),
      rows("tags", ["id"], ["a"], ["b"]),
    ]);
    for (const table of ["notes", "tags"]) expect(replica.db.selectValues(`SELECT id FROM ${table} ORDER BY id`)).toEqual(["a", "b"]);
  });
});

describe("a virtual table", () => {
  it("is left alone by a snapshot, one for another role and a replica emptied", async () => {
    const notes = (...ids) => [rows("notes", ["id"], ...ids.map((id) => [id]))];
    await opened(["CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL)", "CREATE VIRTUAL TABLE words USING fts5(word)", "INSERT INTO words VALUES ('tea')"], notes("a"));
    const found = () => replica.db.selectValues("SELECT word FROM words WHERE words MATCH 'tea'");
    expect([held("notes"), found()]).toEqual([[["a"]], ["tea"]]);
    writes.applySnapshot(runner, { schema: "v1:owner", version: 2, tables: notes("b") });
    expect([held("notes"), found()]).toEqual([[["b"]], ["tea"]]);
    replica.reset();
    expect([held("notes"), found()]).toEqual([[], ["tea"]]);
  });
});

describe("a table without a key", () => {
  it("doesn't stop a snapshot, whole or in pages", async () => {
    const start = { t: "start", schema: "v1:member", version: 5, life: "x" };
    await opened(["CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL)", "CREATE TABLE uses (day TEXT)", "INSERT INTO uses VALUES ('monday')"], [rows("notes", ["id"], ["a"])]);
    writes.beginSnapshot(start);
    replica.addPage(rows("notes", ["id"], ["b"]));
    writes.endSnapshot(runner, { version: 5 });
    expect([held("notes"), held("uses")]).toEqual([[["b"]], []]);
  });
});
