import { runDurableObjectAlarm } from "cloudflare:test";
import {
  changedRows,
  logReaches,
  pruneChanges,
  raiseVersion,
  reconcileTriggers,
  snapshotLines,
  syncState,
  tablesReachingRules,
  visibleIds,
  visibleRows,
  writesRuledTable,
} from "@rowtide/sync/cloudflare";
import { all, CATCH_UP_WINDOW_MS, notSent, SyncRefusal, tablesDependingOn } from "@rowtide/sync/core";
import { eq, sql as statement } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it } from "vitest";
import { defineSync, drizzleSql, syncCallerFor, visibility } from "../../src/drizzle/index.ts";
import { cardComments, cards, cardsSchema, cardsSync, cardTags, roleOf } from "./definitions.mjs";
import { call, EDITOR, inObject, objectOf, OTHER, READER, seedCards, testObject } from "./support.mjs";

/**
 * Visibility and the change log in a Durable Object's SQLite, on the
 * test-only cards rules: which rows and columns a caller may hold
 * (`visibleRows`, `visibleIds`), the rules' compiler, and the change log's
 * triggers, version and pruning.
 */

const object = testObject("sync-visibility");

describe("visibility rules", () => {
  const callerOf = (userId) => ({ userId, identity: userId, exp: 0 });

  /** Runs `read` in the object with the rules' view of `userId`. */
  const asCaller = (userId, read) =>
    object.inObject((state) => {
      const db = drizzle(state.storage, { schema: cardsSchema });
      const source = { db, sql: state.storage.sql, rules: cardsSync, build: drizzleSql };
      return read(source, syncCallerFor(cardsSync, { db, caller: callerOf(userId), objectName: object.name }));
    });

  beforeEach(async () => {
    object.next();
    await seedCards(object, { archived: true });
  });

  describe("the caller's role", () => {
    it("comes from the object's own rows, and no membership is no role", async () => {
      expect(await asCaller(EDITOR, (_source, caller) => caller)).toEqual({ userId: EDITOR, identity: EDITOR, role: "editor" });
      expect(await asCaller(READER, (_source, caller) => caller?.role)).toBe("reader");
      expect(await asCaller("stranger", (_source, caller) => caller)).toBeNull();
    });
  });

  describe("visibleRows", () => {
    it("reads the rows asked for by their key, not the table", async () => {
      await object.inObject((state) => {
        const { sql } = state.storage;
        const many = (statement) => sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) ${statement}`);
        many("INSERT INTO cards (id, owner, body) SELECT 'n' || i, 'someone', 'x' FROM n");
        many("INSERT INTO card_tags (card_id, tag) SELECT 'n' || (i % 20 + 1), 't' || i FROM n");
        many("INSERT INTO card_comments (id, card_id, body) SELECT i + 100, 'n1', 'x' FROM n");
        let read = 0;
        const counting = {
          exec: (...args) => {
            const cursor = sql.exec(...args);
            const all = [...cursor.raw()];
            const names = cursor.columnNames;
            read += cursor.rowsRead;
            return { raw: () => ({ toArray: () => all, [Symbol.iterator]: () => all[Symbol.iterator]() }), toArray: () => all.map((row) => Object.fromEntries(names.map((name, at) => [name, row[at]]))), one: () => Object.fromEntries(names.map((name, at) => [name, all[0][at]])) };
          },
        };
        const source = { db: drizzle({ sql: counting }, { schema: cardsSchema }), sql: counting, rules: cardsSync, build: drizzleSql };
        const caller = { identity: EDITOR, userId: EDITOR, role: "editor" };
        const asked = (table, ids) => {
          read = 0;
          return visibleRows(source, caller, table, { ids }).ids;
        };
        expect([asked("cards", ["n7", "n8", "N9", "gone"]), read < 40]).toEqual([["n7", "n8"], true]);
        expect([asked("card_comments", ["107", "0107", "x"]), read < 40]).toEqual([["107"], true]);
        expect([asked("card_tags", ['["n8","t7"]', '["n8","t8"]']), read < 40]).toEqual([['["n8","t7"]'], true]);
        // IDs no row can have: none is read for them, and the others are found as fast.
        const impossible = ["not json", "7", "{}", '["n8"]', '["n8","t7","x"]', '["n8",null]', "[null,null]", '["n8",7]', "[1.5,2.5]", '["n8",["t7"]]', "[true,false]"];
        expect([asked("card_tags", ['["n8","t7"]', ...impossible]), read < 40]).toEqual([['["n8","t7"]'], true]);
        expect([asked("card_tags", impossible), read < 5]).toEqual([[], true]);
      });
    });

    it("finds rows whose keys hold nulls, fractions and large numbers", async () => {
      await object.inObject((state) => {
        const { sql } = state.storage;
        sql.exec("CREATE TABLE marks (place TEXT, at REAL, PRIMARY KEY (place, at))");
        for (const [place, at] of [["a", 1], ["a", 0.1], ["a", 0.30000000000000004], ["a", null], [null, 2], ["b", 1e300], ["b", 2 ** 53]]) sql.exec("INSERT INTO marks VALUES (?, ?)", place, at);
        const marks = sqliteTable("marks", { place: text("place"), at: real("at") }, (table) => [primaryKey({ columns: [table.place, table.at] })]);
        const rules = defineSync({ marks }, { roles: ["reader"], roleOf: () => "reader", tables: { marks: visibility(marks, { roles: { reader: { rows: all } } }) } });
        const source = { db: drizzle(state.storage, { schema: { marks } }), sql, rules, build: drizzleSql };
        const read = (ids) => visibleRows(source, { identity: "x", userId: "x", role: "reader" }, "marks", { ids }).ids;
        const every = read(undefined);
        expect(every).toHaveLength(7);
        expect(read(every)).toEqual(every);
        for (const id of every) expect(read([id])).toEqual([id]);
      });
    });

    it("gives an editor every current row with every column, and leaves history out", async () => {
      const cards = await asCaller(EDITOR, (source, caller) => visibleRows(source, caller, "cards"));
      expect(cards).toEqual({
        table: "cards",
        version: await object.version(),
        columns: ["id", "owner", "body", "hint", "archived"],
        ids: ["a", "c"],
        rows: [
          ["a", READER, "dog", "canine", 0],
          ["c", OTHER, "house", null, 0],
        ],
      });
    });

    it("gives a reader their own rows with their role's columns, the key first", async () => {
      const cards = await asCaller(READER, (source, caller) => visibleRows(source, caller, "cards"));
      expect(cards).toMatchObject({ columns: ["id", "owner", "body", "archived"], ids: ["a"], rows: [["a", READER, "dog", 0]] });
      // A rule that reads another table: tags of the reader's own cards, archived ones included.
      const tags = await asCaller(READER, (source, caller) => visibleRows(source, caller, "card_tags"));
      expect(tags).toMatchObject({
        columns: ["card_id", "tag"],
        ids: ['["a","pet"]', '["b","pet"]'],
        rows: [
          ["a", "pet"],
          ["b", "pet"],
        ],
      });
    });

    it("gives nothing to a role without an entry or a caller without a role", async () => {
      expect(await asCaller(EDITOR, (source, caller) => visibleRows(source, caller, "card_comments").ids)).toEqual(["1"]);
      expect(await asCaller(READER, (source, caller) => visibleRows(source, caller, "card_comments"))).toEqual({
        table: "card_comments",
        version: await object.version(),
        columns: [],
        ids: [],
        rows: [],
      });
      expect(await asCaller("stranger", (source, caller) => visibleRows(source, caller, "cards").rows)).toEqual([]);
    });

    it("narrows to the IDs asked for, still through the rule", async () => {
      const asked = await asCaller(READER, (source, caller) => visibleRows(source, caller, "cards", { ids: ["a", "b", "c", "missing"] }));
      expect(asked.ids).toEqual(["a"]);
      expect(await asCaller(READER, (source, caller) => visibleRows(source, caller, "cards", { ids: [] }).rows)).toEqual([]);
    });

    it("refuses a table without a rule, never sending it", async () => {
      for (const table of ["notes", "members", "_mutations", "nothing"]) {
        const refused = await asCaller(EDITOR, (source, caller) => {
          try {
            visibleRows(source, caller, table);
            return null;
          } catch (error) {
            return error instanceof SyncRefusal ? error.code : String(error);
          }
        });
        expect(refused).toBe("invalid_args");
      }
    });
  });

  describe("a condition written as SQL with an OR", () => {
    // Card a is READER's and c OTHER's: each half admits one of them.
    const either = () => statement`${cards.body} = 'dog' OR ${cards.body} = 'house'`;
    const rulesOf = (rule, scopes) =>
      defineSync(cardsSchema, {
        roles: ["editor", "reader"],
        roleOf,
        tables: { members: notSent("test"), notes: notSent("test"), cards: visibility(cards, { scope: { column: cards.owner, is: "identity" }, ...rule }), cardTags: visibility(cardTags, { roles: {} }), cardComments: visibility(cardComments, { roles: {} }) },
        scopes,
      });
    const reading = (rules, read) =>
      object.inObject((state) => read({ db: drizzle(state.storage, { schema: cardsSchema }), sql: state.storage.sql, rules, build: drizzleSql }, { ...callerOf(READER), role: "reader" }));

    it("leaves a scoped role its own rows, history on the server and a part its rows", async () => {
      expect(await reading(rulesOf({ roles: { reader: { rows: either, scoped: true } } }), (source, caller) => visibleRows(source, caller, "cards").ids)).toEqual(["a"]);
      const history = () => statement`${cards.owner} = ${OTHER} OR ${cards.archived} = 1`;
      expect(await reading(rulesOf({ roles: { reader: { rows: either } }, history }), (source, caller) => visibleRows(source, caller, "cards").ids)).toEqual(["a"]);
      const scopes = { owner: { args: () => true, tables: { cards: (who) => statement`${cards.owner} = ${who} OR ${cards.owner} = 'nobody'` } } };
      expect(await reading(rulesOf({ roles: { reader: { rows: either } } }, scopes), (source, caller) => visibleRows(source, caller, "cards", { parts: [{ scope: "owner", args: OTHER }] }).ids)).toEqual(["c"]);
    });

    it("ends its snapshot, each row once", async () => {
      const ids = await reading(rulesOf({ roles: { reader: { rows: either } } }), (source, caller) => {
        source.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 700) INSERT INTO cards (id, owner, body) SELECT 'n' || i, 'x', 'dog' FROM n");
        const found = [];
        for (const line of snapshotLines(source, { caller: () => caller, schemaVersion: () => "1.x" })) {
          if (line.t === "rows") found.push(...line.ids);
          if (found.length > 2_000) break;
        }
        return found;
      });
      expect(ids).toHaveLength(702);
      expect(new Set(ids).size).toBe(702);
    });
  });

  describe("visibleIds", () => {
    it("lists visible IDs with each row's last version, or the pruned version once the log lost it", async () => {
      await object.mutate("cards.retag", { id: "a", tags: ["pet", "friend"] });
      const now = await object.version();
      const first = await object.inObject((state) => syncState(state.storage.sql).pruned);
      // b and its tag were written three versions before c, the comment and the retag.
      const b = now - 3;
      const before = await asCaller(READER, (source, caller) => visibleIds(source, caller, "card_tags"));
      expect(before).toEqual({
        table: "card_tags",
        version: now,
        pruned: first,
        rows: [
          ['["a","friend"]', now],
          ['["a","pet"]', now],
          ['["b","pet"]', b],
        ],
      });

      await object.inObject((state) => {
        state.storage.sql.exec("UPDATE _changes SET at = 0 WHERE version <= ?", b);
        pruneChanges(state.storage, Date.now(), cardsSync.catchUpWindowMs);
      });
      const after = await asCaller(READER, (source, caller) => visibleIds(source, caller, "card_tags"));
      expect(after).toEqual({
        table: "card_tags",
        version: now,
        pruned: b,
        rows: [
          ['["a","friend"]', now],
          ['["a","pet"]', now],
          ['["b","pet"]', b],
        ],
      });
      // A row removed from the reader's view leaves the list.
      await object.mutate("cards.rename", { from: "b", to: "z" });
      await object.inObject((state) => state.storage.sql.exec("UPDATE cards SET owner = ? WHERE id = 'z'", OTHER));
      expect((await asCaller(READER, (source, caller) => visibleIds(source, caller, "card_tags"))).rows.map(([id]) => id)).toEqual([
        '["a","friend"]',
        '["a","pet"]',
      ]);
      expect(await asCaller(READER, (source, caller) => visibleIds(source, caller, "card_comments").rows)).toEqual([]);
    });

    it("names the rules a written table can change", () => {
      expect(tablesDependingOn(cardsSync, ["cards"])).toEqual(["card_tags"]);
      expect(tablesDependingOn(cardsSync, ["card_tags", "notes"])).toEqual([]);
    });
  });

  describe("defineSync", () => {
    const owned = sqliteTable("owned", { id: text("id").primaryKey(), owner: text("owner").notNull() });
    const other = sqliteTable("other", { id: text("id").primaryKey() });
    const platform = sqliteTable("_secrets", { id: text("id").primaryKey() });
    const roleOf = () => "member";

    it("compiles rules by SQL name", () => {
      const rules = defineSync(
        { owned, other },
        {
          roles: ["member", "owner"],
          roleOf,
          tables: {
            owned: visibility(owned, { roles: { member: { rows: (caller) => eq(owned.owner, caller.identity), columns: ["owner"] } }, dependsOn: [other] }),
            other: notSent("test"),
          },
        },
      );
      expect([...rules.tables.keys()]).toEqual(["owned"]);
      expect(rules.tables.get("owned")).toMatchObject({ key: ["id"], dependsOn: ["other"] });
      expect(rules.tables.get("owned").roles.get("member").columns).toEqual(["id", "owner"]);
    });

    it("refuses a table without a rule", () => {
      expect(() => defineSync({ owned, other }, { roles: ["member"], roleOf, tables: { owned: visibility(owned, { roles: { member: { rows: all } } }) } })).toThrow(
        "Table other has neither a visibility rule nor notSent()",
      );
    });

    it("refuses a rule for a role the object doesn't have", () => {
      expect(() => defineSync({ owned }, { roles: ["member"], roleOf, tables: { owned: visibility(owned, { roles: { author: { rows: all } } }) } })).toThrow(
        'names role "author"',
      );
    });

    it("refuses a rule under another table's key, and an unknown column", () => {
      expect(() =>
        defineSync(
          { owned, other },
          { roles: ["member"], roleOf, tables: { owned: visibility(other, { roles: { member: { rows: all } } }), other: notSent("test") } },
        ),
      ).toThrow("is for another table");
      expect(() =>
        defineSync({ owned }, { roles: ["member"], roleOf, tables: { owned: visibility(owned, { roles: { member: { rows: all, columns: ["body"] } } }) } }),
      ).toThrow('names column "body"');
    });

    it("refuses a rule on a platform table", () => {
      const rule = visibility(platform, { roles: { member: { rows: all } } });
      expect(() => defineSync({ platform }, { roles: ["member"], roleOf, tables: { platform: rule } })).toThrow("Platform table _secrets");
      expect(() => notSent(" ")).toThrow();
    });
  });
});

describe("the change log", () => {
  let base;
  let started;
  const entries = (after = 0) =>
    object.inObject((state) => state.storage.sql.exec("SELECT version, tbl, row_id, deleted FROM _changes WHERE version > ? ORDER BY version, tbl, row_id", after).toArray());
  const triggers = () =>
    object.inObject((state) =>
      state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .toArray()
        .map((row) => row.name),
    );
  const alarm = () => object.inObject((state) => state.storage.getAlarm());
  /**
   * Starts the object again, as after an eviction: the next request runs its
   * constructor, which reconciles the triggers.
   */
  const restart = () =>
    object.inObject((state) => state.abort("restart")).then(
      () => undefined,
      () => undefined,
    );

  beforeEach(async () => {
    object.next();
    started = Date.now();
    await object.setMember(EDITOR, "editor");
    base = await object.version();
  });

  describe("triggers", () => {
    it("log inserts, updates and deletes at the mutation's version", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog", tags: ["pet"] });
      expect(await entries(base)).toEqual([
        { version: base + 1, tbl: "card_tags", row_id: '["c1","pet"]', deleted: 0 },
        { version: base + 1, tbl: "cards", row_id: "c1", deleted: 0 },
      ]);
      await object.mutate("cards.retag", { id: "c1", tags: ["pet", "home"] });
      // Deleted and inserted again in one mutation: one entry, written.
      expect(await entries(base + 1)).toEqual([
        { version: base + 2, tbl: "card_tags", row_id: '["c1","home"]', deleted: 0 },
        { version: base + 2, tbl: "card_tags", row_id: '["c1","pet"]', deleted: 0 },
      ]);
      await object.mutate("cards.retag", { id: "c1", tags: [] });
      expect(await entries(base + 2)).toEqual([
        { version: base + 3, tbl: "card_tags", row_id: '["c1","home"]', deleted: 1 },
        { version: base + 3, tbl: "card_tags", row_id: '["c1","pet"]', deleted: 1 },
      ]);
    });

    it("log a key change as the old key deleted and the new one written, with its cascade", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog", tags: ["pet"] });
      await object.mutate("cards.rename", { from: "c1", to: "c2" });
      expect(await entries(base + 1)).toEqual([
        { version: base + 2, tbl: "card_tags", row_id: '["c1","pet"]', deleted: 1 },
        { version: base + 2, tbl: "card_tags", row_id: '["c2","pet"]', deleted: 0 },
        { version: base + 2, tbl: "cards", row_id: "c1", deleted: 1 },
        { version: base + 2, tbl: "cards", row_id: "c2", deleted: 0 },
      ]);
    });

    it("log rows a foreign key deletes or sets to null, with integer keys as text", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog", tags: ["pet", "home"] });
      const commentId = await object.mutate("comments.add", { cardId: "c1", body: "good" });
      await object.mutate("cards.remove", { id: "c1" });
      expect(await entries(base + 2)).toEqual([
        { version: base + 3, tbl: "card_comments", row_id: String(commentId), deleted: 0 },
        { version: base + 3, tbl: "card_tags", row_id: '["c1","home"]', deleted: 1 },
        { version: base + 3, tbl: "card_tags", row_id: '["c1","pet"]', deleted: 1 },
        { version: base + 3, tbl: "cards", row_id: "c1", deleted: 1 },
      ]);
      const changed = await object.inObject((state) => Object.fromEntries(changedRows(state.storage.sql, 0)));
      expect(changed).toEqual({
        cards: { written: [], deleted: ["c1"] },
        card_tags: { written: [], deleted: ['["c1","home"]', '["c1","pet"]'] },
        card_comments: { written: [String(commentId)], deleted: [] },
      });
    });

    it("log raw sql.exec writes, at a version raised for them", async () => {
      await object.inObject((state) => {
        raiseVersion(state.storage.sql, Date.now());
        state.storage.sql.exec("INSERT INTO cards (id, owner, body) VALUES ('raw', 'x', 'y')");
        state.storage.sql.exec("UPDATE cards SET body = 'z' WHERE id = 'raw'");
      });
      expect(await entries()).toEqual([{ version: base + 1, tbl: "cards", row_id: "raw", deleted: 0 }]);
    });
  });

  describe("the version", () => {
    it("rises once per mutation, and is recorded with the mutation", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog", tags: ["pet", "home"] }, "m1");
      expect(await object.version()).toBe(base + 1);
      // The examples' object raises it for every mutation; one that writes no ruled table logs nothing.
      await object.mutate("notes.add", { body: "hello" }, "m2");
      expect(await object.version()).toBe(base + 2);
      expect(await entries(base + 1)).toEqual([]);
      await object.mutate("cards.rename", { from: "c1", to: "c2" }, "m3");
      expect(await object.version()).toBe(base + 3);
      const recorded = await object.inObject((state) => state.storage.sql.exec("SELECT id, version FROM _mutations WHERE id LIKE 'm_' ORDER BY id").toArray());
      expect(recorded).toEqual([
        { id: "m1", version: base + 1 },
        { id: "m2", version: base + 2 },
        { id: "m3", version: base + 3 },
      ]);
    });

    it("names the writes that must raise it: ruled tables and the parents whose foreign keys write them", async () => {
      const found = await object.inObject((state) => {
        const { sql } = state.storage;
        const reaching = tablesReachingRules(sql, cardsSync.tables.keys());
        return {
          all: [...reaching].sort(),
          tags: [...tablesReachingRules(sql, ["card_tags"])].sort(),
          comments: [...tablesReachingRules(sql, ["card_comments"])].sort(),
          writes: [
            writesRuledTable(reaching, "cards", "INSERT INTO cards …"),
            writesRuledTable(reaching, "notes", "INSERT INTO notes …"),
            writesRuledTable(reaching, null, "WITH n AS (SELECT 1) INSERT INTO cards SELECT …"),
            writesRuledTable(reaching, null, "SELECT 1"),
          ],
        };
      });
      expect(found).toEqual({
        all: ["card_comments", "card_tags", "cards"],
        // Through ON DELETE CASCADE and ON DELETE SET NULL.
        tags: ["card_tags", "cards"],
        comments: ["card_comments", "cards"],
        writes: [true, false, true, false],
      });
    });

    it("names those whose triggers write one, and parents however a foreign key spells them", async () => {
      await object.inObject(({ storage: { sql } }) => {
        sql.exec(`CREATE TABLE "of""all" (id TEXT PRIMARY KEY)`);
        sql.exec(`CREATE TRIGGER counted AFTER INSERT ON "of""all" BEGIN /* INSERT INTO nothing */ INSERT INTO Notes VALUES ('1', 'update members', 'y'); END`);
        sql.exec("CREATE TRIGGER noted AFTER INSERT ON notes BEGIN SELECT * FROM members; UPDATE OR IGNORE [Cards] SET body = NEW.body WHERE id = 'a'; END");
        sql.exec("CREATE TABLE folders (id TEXT PRIMARY KEY); CREATE TABLE files (id TEXT PRIMARY KEY, folder TEXT REFERENCES Folders(id) ON DELETE CASCADE)");
        expect([...tablesReachingRules(sql, ["cards"])].sort()).toEqual(["cards", "notes", 'of"all']);
        const files = tablesReachingRules(sql, ["files"]);
        expect([...files].sort()).toEqual(["files", "folders"]);
        expect(writesRuledTable(files, "Folders", "DELETE FROM Folders")).toBe(true);
      });
    });

    it("rolls back with a refused mutation, entries included", async () => {
      const refused = await object.call(EDITOR, "cards.fail", { id: "c1" });
      expect(refused).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(await object.version()).toBe(base);
      expect(await entries()).toEqual([]);
    });

    it("schedules one prune, a window after the first write", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog" });
      const first = await alarm();
      await object.mutate("cards.add", { id: "c2", body: "cat" });
      expect(await alarm()).toBe(first);
      expect(first).toBeGreaterThanOrEqual(started + CATCH_UP_WINDOW_MS);
      expect(first).toBeLessThanOrEqual(Date.now() + CATCH_UP_WINDOW_MS);
    });
  });

  describe("an object without rules", () => {
    it("logs nothing and has no triggers", async () => {
      const name = `plain-${base}-${started}`;
      expect(await call(name, EDITOR, "notes.add", { id: "n1", body: "hello" }, "plain-write", "plain")).toMatchObject({ ok: true });
      const state = await inObject(
        name,
        (plain) => ({
          changes: plain.storage.sql.exec("SELECT count(*) AS n FROM _changes").one().n,
          triggers: plain.storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n,
        }),
        "plain",
      );
      expect(state).toEqual({ changes: 0, triggers: 0 });
    });
  });

  describe("the start-up check", () => {
    it("creates the triggers of ruled tables only", async () => {
      expect(await triggers()).toEqual([
        "_log_card_comments_delete",
        "_log_card_comments_insert",
        "_log_card_comments_update",
        "_log_card_tags_delete",
        "_log_card_tags_insert",
        "_log_card_tags_update",
        "_log_cards_delete",
        "_log_cards_insert",
        "_log_cards_update",
      ]);
    });

    it("recreates triggers a table rebuild dropped and drops those of tables without a rule", async () => {
      await object.inObject((state) => {
        // Drizzle's rebuild: a new table, the rows copied, the old one dropped with its triggers.
        state.storage.sql.exec(
          "CREATE TABLE __new_card_tags (card_id TEXT NOT NULL REFERENCES cards(id) ON UPDATE CASCADE ON DELETE CASCADE, tag TEXT NOT NULL, PRIMARY KEY (card_id, tag))",
        );
        state.storage.sql.exec("INSERT INTO __new_card_tags SELECT card_id, tag FROM card_tags");
        state.storage.sql.exec("DROP TABLE card_tags");
        state.storage.sql.exec("ALTER TABLE __new_card_tags RENAME TO card_tags");
        // A trigger left by a table that has lost its rule.
        state.storage.sql.exec("CREATE TRIGGER _log_notes_insert AFTER INSERT ON notes BEGIN SELECT 1; END");
      });
      expect(await triggers()).not.toContain("_log_card_tags_insert");
      await restart();
      const after = await triggers();
      expect(after).toContain("_log_card_tags_insert");
      expect(after).toContain("_log_card_tags_update");
      expect(after).toContain("_log_card_tags_delete");
      expect(after).not.toContain("_log_notes_insert");
      await object.mutate("cards.add", { id: "c1", body: "dog", tags: ["pet"] });
      expect((await entries()).map((entry) => entry.tbl)).toEqual(["card_tags", "cards"]);
    });

    it("replaces a trigger whose SQL differs from the current shape", async () => {
      await object.inObject((state) => {
        state.storage.sql.exec("DROP TRIGGER _log_cards_insert");
        state.storage.sql.exec("CREATE TRIGGER _log_cards_insert AFTER INSERT ON cards BEGIN SELECT 1; END");
      });
      await restart();
      await object.mutate("cards.add", { id: "c1", body: "dog" });
      expect(await entries()).toEqual([{ version: base + 1, tbl: "cards", row_id: "c1", deleted: 0 }]);
    });

    it("starts again once the alarm has made the runtime's own tables, which refuse pragmas", async () => {
      // The first write schedules the prune, which sets the alarm.
      await object.mutate("cards.add", { id: "c1", body: "dog" });
      expect(await object.inObject((state) => state.storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '\\_cf\\_%' ESCAPE '\\'").one().n)).toBeGreaterThan(0);
      await restart();
      await object.mutate("cards.add", { id: "c2", body: "cat" });
      expect((await entries(base + 1)).map((entry) => entry.row_id)).toEqual(["c2"]);
      // Reading foreign keys walks every table but the runtime's own.
      expect(
        await object.inObject((state) => {
          reconcileTriggers(state.storage, cardsSync);
          return [...tablesReachingRules(state.storage.sql, ["card_tags"])].sort();
        }),
      ).toEqual(["card_tags", "cards"]);
    });
  });

  describe("pruning", () => {
    const DAY = 24 * 60 * 60_000;
    /** Entries at versions 1…n, `ageDays[i]` days old. */
    const seed = (ageDays) =>
      object.inObject((state) => {
        const now = Date.now();
        ageDays.forEach((age, index) =>
          state.storage.sql.exec("INSERT INTO _changes (version, tbl, row_id, deleted, at) VALUES (?, 'cards', ?, 0, ?)", index + 1, `r${index}`, now - age * DAY),
        );
        state.storage.sql.exec("UPDATE _sync_version SET v = ?, pruned = 0", ageDays.length);
      });

    it("removes entries older than the window and records how far the log reaches", async () => {
      await seed([9, 8, 8, 3, 1]);
      const result = await object.inObject((state) => pruneChanges(state.storage, Date.now(), CATCH_UP_WINDOW_MS));
      expect(result).toEqual({ deleted: 3, more: false });
      expect((await entries()).map((entry) => entry.version)).toEqual([4, 5]);
      const reach = await object.inObject((state) => ({
        state: syncState(state.storage.sql),
        from2: logReaches(state.storage.sql, 2),
        from3: logReaches(state.storage.sql, 3),
      }));
      expect(reach).toEqual({ state: { version: 5, pruned: 3 }, from2: false, from3: true });
    });

    it("stays within its row limit and says there is more", async () => {
      await seed(Array.from({ length: 30 }, () => 10));
      const first = await object.inObject((state) => pruneChanges(state.storage, Date.now(), CATCH_UP_WINDOW_MS, 12));
      expect(first).toEqual({ deleted: 12, more: true });
      expect(await entries()).toHaveLength(18);
      expect(await object.inObject((state) => syncState(state.storage.sql).pruned)).toBe(12);
    });

    it("runs from the alarm and schedules its next run while entries remain", async () => {
      await object.mutate("cards.add", { id: "c1", body: "dog" });
      await object.inObject((state) => {
        state.storage.sql.exec("UPDATE _changes SET at = ?", Date.now() - 8 * DAY);
        state.storage.sql.exec("INSERT INTO _changes (version, tbl, row_id, deleted, at) VALUES (?, 'cards', 'c2', 0, ?)", base + 2, Date.now() - DAY);
      });
      expect(await runDurableObjectAlarm(objectOf(object.name))).toBe(true);
      expect((await entries()).map((entry) => entry.row_id)).toEqual(["c2"]);
      // c2 passes the window in six days; runs are at least a day apart.
      expect(await alarm()).toBeGreaterThan(Date.now() + 5 * DAY);

      await object.inObject((state) => state.storage.sql.exec("UPDATE _changes SET at = ?", Date.now() - 8 * DAY));
      expect(await runDurableObjectAlarm(objectOf(object.name))).toBe(true);
      // An empty log needs no more runs until the next write.
      expect(await entries()).toEqual([]);
      expect(await alarm()).toBeNull();
    });
  });
});
