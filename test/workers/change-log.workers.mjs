import { changedRows, createSyncTables, pruneChanges, raiseVersion, reconcileTriggers } from "@rowtide/sync/cloudflare";
import { all, notSent } from "@rowtide/sync/core";
import { eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { defineSync, own, visibility } from "../../src/drizzle/index.ts";
import { changedScopes } from "../../src/cloudflare/change-log.ts";
import { cloudflare as previous } from "../support/previous.mjs";
import { cardComments, cards, cardsSchema, cardTags, roleOf } from "./definitions.mjs";
import { inObject, OTHER, READER, seedCards, serving, testObject } from "./support.mjs";

/**
 * The change log beside triggers of the host's, which SQLite may run before
 * its own or after: each entry says whose the row was before the commit, and
 * whose it is after it.
 */

const rules = { tables: new Map([["things", { name: "things", key: ["id"], scope: { column: "owner" } }]]) };
/** What the host's triggers do to the row that was written. */
const HOST = {
  "does nothing, as there is none": [],
  "only writes elsewhere": ["CREATE TRIGGER host_a AFTER UPDATE ON things BEGIN INSERT INTO other (thing) VALUES (NEW.id); END"],
  "marks the row through another table": [
    "CREATE TRIGGER host_a AFTER UPDATE OF owner ON things BEGIN INSERT INTO other (thing) VALUES (NEW.id); END",
    "CREATE TRIGGER host_b AFTER INSERT ON [Other] BEGIN UPDATE `THINGS` SET n = 1 WHERE id = NEW.thing; END",
  ],
  "marks the row": ["CREATE TRIGGER host_a AFTER UPDATE ON things WHEN NEW.n IS OLD.n BEGIN UPDATE things SET n = coalesce(OLD.n, 0) + 1 WHERE id = NEW.id; END"],
  "marks a new row": ["CREATE TRIGGER host_a AFTER INSERT ON things BEGIN UPDATE things SET n = 1 WHERE id = NEW.id; END"],
  "marks it twice, by two triggers": [
    "CREATE TRIGGER host_a AFTER UPDATE OF owner ON things BEGIN UPDATE things SET n = 1 WHERE id = NEW.id; END",
    "CREATE TRIGGER host_b AFTER UPDATE OF owner ON things BEGIN UPDATE things SET n = 2 WHERE id = NEW.id; UPDATE things SET n = 3 WHERE id = NEW.id; END",
  ],
  "gives it to someone else": ["CREATE TRIGGER host_a AFTER UPDATE OF owner ON things WHEN NEW.owner = 'bob' BEGIN UPDATE things SET owner = 'cat' WHERE id = NEW.id; END"],
  "gives a new one on, and back": [
    "CREATE TRIGGER host_a AFTER INSERT ON things WHEN NEW.owner = 'ann' BEGIN UPDATE things SET owner = 'bob' WHERE id = NEW.id; UPDATE things SET owner = 'cat' WHERE id = NEW.id; END",
    "CREATE TRIGGER host_b AFTER UPDATE OF owner ON things WHEN OLD.owner = 'cat' AND NEW.owner = 'ann' BEGIN UPDATE things SET owner = NULL WHERE id = NEW.id; END",
  ],
  "gives it back, and that one on": [
    "CREATE TRIGGER host_a AFTER UPDATE OF owner ON things WHEN NEW.owner = 'bob' BEGIN UPDATE things SET owner = 'ann' WHERE id = NEW.id; END",
    "CREATE TRIGGER host_b AFTER UPDATE OF owner ON things WHEN OLD.owner = 'bob' AND NEW.owner = 'ann' BEGIN UPDATE things SET owner = 'cat' WHERE id = NEW.id; END",
  ],
  "marks it before it is written": ["CREATE TRIGGER host_a BEFORE UPDATE OF owner ON things BEGIN UPDATE things SET n = 1 WHERE id = NEW.id; END"],
  "deletes it": ["CREATE TRIGGER host_a AFTER UPDATE ON things WHEN NEW.owner = 'cat' BEGIN DELETE FROM things WHERE id = NEW.id; END"],
  "puts it back": ["CREATE TRIGGER host_a AFTER DELETE ON things WHEN OLD.owner = 'ann' BEGIN INSERT INTO things (id, owner) VALUES (OLD.id, 'bob'); END"],
};
const random = (seed) => () => ((seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) >>> 0) / 4294967296;

describe.each(["before", "after"])("a host's trigger made %s the log's", (order) => {
  it.each(Object.keys(HOST))("that %s", (what) =>
    inObject(`log-${order}-${what}`, ({ storage }) => {
      const { sql } = storage;
      sql.exec("CREATE TABLE things (id INTEGER PRIMARY KEY, owner TEXT, n INTEGER); CREATE TABLE other (thing INTEGER)");
      if (order === "after") reconcileTriggers(storage, rules);
      for (const trigger of HOST[what]) sql.exec(trigger);
      reconcileTriggers(storage, rules);
      const owners = () => new Map(sql.exec("SELECT id, owner FROM things").toArray().map((row) => [String(row.id), row.owner ?? ""]));
      const next = random(what.length * 31 + 7);
      const pick = (list) => list[Math.floor(next() * list.length)];
      const statement = () => {
        const id = pick([1, 2, 3]);
        const owner = pick(["'ann'", "'bob'", "'cat'", "NULL"]);
        return pick([
          `INSERT OR REPLACE INTO things (id, owner) VALUES (${id}, ${owner})`,
          `INSERT INTO things (id, owner) VALUES (${id}, ${owner}) ON CONFLICT DO UPDATE SET owner = excluded.owner`,
          `UPDATE things SET owner = ${owner} WHERE id = ${id}`,
          `UPDATE things SET n = 9 WHERE id = ${id}`,
          `UPDATE OR REPLACE things SET id = ${pick([1, 2, 3])}, owner = ${owner} WHERE id = ${id}`,
          `DELETE FROM things WHERE id = ${id}`,
        ]);
      };
      for (let commit = 0; commit < 500; commit++) {
        const before = owners();
        const statements = Array.from({ length: 1 + Math.floor(next() * 4) }, statement);
        let version;
        try {
          version = storage.transactionSync(() => {
            const at = raiseVersion(sql, Date.now());
            for (const text of statements) sql.exec(text);
            return at;
          });
        } catch (error) {
          // The host's own trigger took the key back before the row that replaces it.
          if (/UNIQUE/.test(error.message)) continue;
          throw error;
        }
        const after = owners();
        const logged = sql.exec("SELECT row_id, deleted, scope, old_scope FROM _changes WHERE version = ?", version).toArray();
        const said = logged.map(({ row_id, deleted, scope, old_scope }) => [row_id, old_scope ?? scope ?? "", deleted ? null : (scope ?? "")]);
        expect(said, statements.join("; ")).toEqual(logged.map(({ row_id }) => [row_id, before.get(row_id) ?? "", after.get(row_id) ?? null]));
        // Nor is a row that changed hands left out.
        for (const id of ["1", "2", "3"]) if (before.get(id) !== after.get(id)) expect(logged.map(({ row_id }) => row_id), statements.join("; ")).toContain(id);
      }
    }),
  );
});

it("has the longer triggers only where a write can set off another of the same table", () =>
  inObject("log-nested", async ({ storage }) => {
    const { sql } = storage;
    // The runtime's own table, which refuses to be looked at.
    await storage.setAlarm(Date.now() + 3_600_000);
    const names = ["alone", "tree", "ring", "looped", "watched"];
    sql.exec(`CREATE TABLE alone (id TEXT PRIMARY KEY, tree TEXT REFERENCES tree (id) ON DELETE CASCADE);
      CREATE TABLE tree (id TEXT PRIMARY KEY, up TEXT REFERENCES Tree (id) ON DELETE SET NULL, side TEXT REFERENCES tree (id));
      CREATE TABLE ring (id TEXT PRIMARY KEY, up TEXT REFERENCES looped (id) ON UPDATE CASCADE);
      CREATE TABLE looped (id TEXT PRIMARY KEY);
      CREATE TABLE watched (id TEXT PRIMARY KEY, up TEXT REFERENCES watched (id));
      CREATE TRIGGER host_a AFTER DELETE ON ring BEGIN DELETE FROM looped WHERE id = OLD.up; END`);
    const all = { tables: new Map(names.map((name) => [name, { name, key: ["id"] }])) };
    const longer = () => sql.exec("SELECT DISTINCT tbl_name AS name FROM sqlite_master WHERE name LIKE '\\_log\\_%' ESCAPE '\\' AND sql LIKE '%LEFT JOIN%' ORDER BY rowid").toArray().map(({ name }) => name);
    expect(reconcileTriggers(storage, all).created).toHaveLength(15);
    expect(longer().sort()).toEqual(["looped", "ring", "tree"]);
    // A later migration adds a trigger, and another takes it away.
    sql.exec("CREATE TRIGGER host_b AFTER UPDATE ON watched BEGIN UPDATE watched SET up = NULL WHERE id = NEW.up; END");
    expect(reconcileTriggers(storage, all).created).toHaveLength(3);
    expect(longer()).toContain("watched");
    sql.exec("DROP TRIGGER host_b");
    expect(reconcileTriggers(storage, all).created).toHaveLength(3);
    expect(reconcileTriggers(storage, all).created).toEqual([]);
    expect(longer()).not.toContain("watched");
  }));

it("costs one row written for each row a statement writes, and reads no others", () =>
  inObject("log-cost", ({ storage }) => {
    const { sql } = storage;
    sql.exec("CREATE TABLE things (id INTEGER PRIMARY KEY, owner TEXT, n INTEGER)");
    reconcileTriggers(storage, rules);
    raiseVersion(sql, Date.now());
    const written = (text) => sql.exec(text).rowsWritten;
    expect(written("INSERT INTO things (id, owner) VALUES (1, 'ann')")).toBe(2);
    raiseVersion(sql, Date.now());
    expect(written("UPDATE things SET owner = 'bob'")).toBe(2);
    sql.exec("WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO things (id, owner) SELECT i, 'ann' FROM n");
    raiseVersion(sql, Date.now());
    expect(sql.exec("UPDATE things SET owner = 'cat' WHERE id = 500").rowsRead).toBeLessThan(10);
    expect(written("DELETE FROM things WHERE id = 1")).toBe(2);
  }));

it("takes over from the release before, and leaves a log that one reads", () =>
  inObject("log-releases", ({ storage }) => {
    const { sql } = storage;
    createSyncTables(sql);
    sql.exec("CREATE TABLE things (id INTEGER PRIMARY KEY, owner TEXT, n INTEGER)");
    previous.reconcileTriggers(storage, rules);
    const commit = (...statements) =>
      storage.transactionSync(() => {
        const at = raiseVersion(sql, Date.now());
        for (const text of statements) sql.exec(text);
        return at;
      });
    commit("INSERT INTO things (id, owner) VALUES (1, 'ann')");
    expect(reconcileTriggers(storage, rules).created).toHaveLength(3);
    expect(reconcileTriggers(storage, rules).created).toEqual([]);
    for (const trigger of HOST["marks the row"]) sql.exec(trigger);
    expect(reconcileTriggers(storage, rules).created).toHaveLength(3);
    // The one made last goes first.
    sql.exec("DROP TRIGGER host_a");
    for (const trigger of HOST["marks the row"]) sql.exec(trigger);
    const at = commit("UPDATE things SET owner = 'bob'", "UPDATE things SET owner = 'cat'");
    // The second write was logged inside out.
    expect(sql.exec("SELECT typeof(at) AS at FROM _changes WHERE version = ?", at).one()).toEqual({ at: "real" });
    for (const read of [changedScopes, previous.changedScopes]) expect(read(sql, at - 1, at).get("things").get("1")).toEqual(new Set(["ann", "cat"]));

    // A rollback: that release has the shorter triggers on every table.
    expect(previous.reconcileTriggers(storage, rules).created).toHaveLength(3);
    expect(Object.fromEntries(previous.changedRows(sql, 0))).toEqual(Object.fromEntries(changedRows(sql, 0)));
    commit("DELETE FROM things");
    expect(Number.isFinite(previous.nextPruneDelay(sql, Date.now(), 1_000, false))).toBe(true);
    expect(previous.pruneChanges(storage, Date.now() + 10, 0)).toEqual({ deleted: 3, more: false });
    expect(pruneChanges(storage, Date.now() + 10, 0)).toEqual({ deleted: 0, more: false });
  }));

describe("a row given to someone else", () => {
  const object = testObject("given-away");
  beforeEach(async () => {
    object.next();
    await seedCards(object);
  });
  const rulesOf = (dependsOn) =>
    defineSync(cardsSchema, {
      roles: ["editor", "reader"],
      roleOf,
      tables: {
        members: notSent("test"),
        notes: notSent("test"),
        cards: visibility(cards, { roles: { reader: { rows: all, scoped: true } }, scope: { column: cards.owner, is: "identity" } }),
        cardTags: visibility(cardTags, { roles: { reader: { rows: (caller, db) => inArray(cardTags.cardId, db.select({ id: cards.id }).from(cards).where(eq(cards.owner, caller.identity))) } }, dependsOn }),
        cardComments: visibility(cardComments, { roles: {} }),
      },
    });
  /** What the first reader hears of their card a and its tag when it goes to the other. */
  const given = async () => {
    const { sent } = await serving(object)(rulesOf([own(cards)]), [READER], ({ commit }) => commit("cards", "UPDATE cards SET owner = ? WHERE id = 'a'", OTHER));
    return { cards: sent[0].flatMap(({ tables = [] }) => tables).filter(({ table }) => table === "cards").flatMap(({ remove }) => remove), tags: sent[0].find(({ t }) => t === "visible")?.rows };
  };

  it("leaves them, with what an own() dependency brought, though an updated_at trigger of a later migration runs first", async () => {
    await object.inObject(({ storage }) => {
      reconcileTriggers(storage, rulesOf([]));
      storage.sql.exec("ALTER TABLE cards ADD COLUMN updated_at INTEGER");
      storage.sql.exec("CREATE TRIGGER touched AFTER UPDATE ON cards WHEN NEW.updated_at IS OLD.updated_at BEGIN UPDATE cards SET updated_at = coalesce(OLD.updated_at, 0) + 1 WHERE id = NEW.id; END");
    });
    expect(await given()).toEqual({ cards: ["a"], tags: [] });
  });

  it.each([["NOCASE", READER.toUpperCase()], ["RTRIM", `${READER}  `]])("leaves them when the scope column compares by %s", async (collation, owner) => {
    await object.inObject(({ storage: { sql } }) => {
      sql.exec("DELETE FROM card_tags; DELETE FROM card_comments; DROP TABLE cards");
      sql.exec(`CREATE TABLE cards (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL COLLATE ${collation}, body TEXT NOT NULL, hint TEXT, archived INTEGER DEFAULT 0 NOT NULL)`);
      sql.exec("INSERT INTO cards (id, owner, body) VALUES ('a', ?, 'dog')", owner);
      sql.exec("INSERT INTO card_tags VALUES ('a', 'pet')");
    });
    expect(await given()).toEqual({ cards: ["a"], tags: [] });
  });
});
