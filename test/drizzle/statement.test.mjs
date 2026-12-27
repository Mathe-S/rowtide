import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { tablesIn, trackedStorage } from "../../src/drizzle/index.ts";

/** Which tables a statement reads and writes: a table missed here is a wrong answer from a replica, or a write no device hears of. */

describe("tablesIn", () => {
  it.each([
    ['select "id", "role" from "card"', "card", ""],
    ['select "card"."id" from "card" left join "role" on "card"."role" = "role"."id"', "card role", ""],
    ["select * from card c, role as r, (select 1) x, Audit where c.a = r.b", "card role audit", ""],
    ["select a, card from b order by role, audit", "b", ""],
    ['select (select count(*) from "audit" where a in (1, 2)), "role" from "card"', "audit card", ""],
    ['select * from (select * from "card" join "role" using (id)) as x, "audit"', "card role audit", ""],
    ['select * from ("card" join "role" on 1), "audit"', "card role audit", ""],
    ['select 1 from "card" where "role" in "audit" and "x" in (?, ?)', "card audit", ""],
    ["select * from main.card, `role`, [audit]", "main card role audit", ""],
    ["select * from 'card' where a = 'from role' -- from audit", "card", ""],
    ["select replace(a, 'x', 'y') from card /* from role */", "card", ""],
    ['select "a" from "card" union select "b" from "role"', "card role", ""],
    ['insert into "card" ("id", "role") values (?, ?), (?, ?) on conflict ("id") do update set "role" = excluded."role"', "card", "card"],
    ["INSERT OR REPLACE INTO card SELECT id, role FROM audit", "card audit", "card"],
    ["replace into card values (1)", "card", "card"],
    ['update "card" set "role" = ?, "audit" = ? where "id" = ?', "card", "card"],
    ["update or ignore card set a = 1 from role", "card role", "card"],
    ['delete from "card" where "id" in (select "card" from "role")', "card role", "card"],
    ['with "sq" as (select "id" from "role") insert into "card" select * from "sq"', "role card sq", "card"],
    ['with "sq" as (select "id" from "role") update "card" set "a" = 1 where "id" in (select "id" from "sq")', "role card sq", "card"],
    ['with "sq" as (select "id" from "role") delete from "card" where "id" in "sq"', "role card sq", "card"],
    ['with "sq" as (select 1) select * from "sq"', "sq", ""],
    ["delete from card; insert into role select * from audit", "card role audit", "card role"],
    ['select * from "we""ird"', 'we"ird', ""],
    ["select * from årsdag", "årsdag", ""],
    // `window` may be a name, and `distinct from` compares.
    ["select 1 from card c join card d on c.window = d.window, role", "card role", ""],
    ["select 1 from card window, role", "card role", ""],
    ["select sum(a) over w from card window w as (partition by b order by c), v as (order by a)", "card v", ""],
    ['select 1 from "card" where "a" is distinct from "card"."b" and "c" is not distinct from role', "card", ""],
    ['select "distinct" from "card"', "card", ""],
    ["select distinct * from card", "card", ""],
    ["select distinct ? from card", "card", ""],
    ["select distinct 1 from card where a is not distinct from role", "card", ""],
    // A bare name is all that SQLite takes for one.
    ["select * from p🙂, card$2, _role", "p🙂 card$2 _role", ""],
    ["select 1 from card\u00a0x, role", "card\u00a0x role", ""],
  ])("%s", (statement, read, written) => {
    const found = tablesIn(statement);
    const words = (text) => new Set(text.split(" ").filter(Boolean));
    expect(found.read).toEqual(words(read));
    expect(found.written).toEqual(words(written));
  });
});

it("says whether a text holds several statements", () => {
  for (const one of ["select 1", "select 1;", "select ';' from card; -- and; no more\n ;"]) expect([one, tablesIn(one).several]).toEqual([one, false]);
  for (const more of ["select 1; select 2", "; select 1", "select 1 /* ; */ ; /* ; */ delete from card", "select 1; (select 2)"]) expect([more, tablesIn(more).several]).toEqual([more, true]);
});

describe("trackedStorage", () => {
  const card = sqliteTable("card", { id: text("id").primaryKey(), role: text("role") });
  const role = sqliteTable("role", { id: text("id").primaryKey() });
  const run = (query) => {
    const tracked = { read: new Set(), written: new Set() };
    const before = [];
    const cursor = { toArray: () => [], raw: () => ({ toArray: () => [] }), next: () => ({ done: true }) };
    const storage = trackedStorage({ sql: { exec: () => cursor }, transactionSync: (body) => body() }, ["card", "role"], () => tracked, (written) => before.push(written));
    query(drizzle(storage, { schema: { card, role } }));
    return { read: [...tracked.read].sort(), written: [...tracked.written], before };
  };

  it("sees what Drizzle writes after a WITH, and tells it ahead", () => {
    const sees = (query) => run((db) => query(db, db.$with("sq").as(db.select().from(role))));
    expect(sees((db, sq) => db.with(sq).update(card).set({ role: "x" }).run())).toEqual({ read: ["card", "role"], written: ["card"], before: [["card"]] });
    expect(sees((db, sq) => db.with(sq).delete(card).run()).written).toEqual(["card"]);
    expect(sees((db, sq) => db.with(sq).insert(card).values({ id: "a" }).run()).written).toEqual(["card"]);
  });

  it("takes no column for a table, and sees bare names in raw SQL", () => {
    expect(run((db) => db.select().from(card).all())).toEqual({ read: ["card"], written: [], before: [[]] });
    expect(run((db) => db.all(sql`select count(*) from Role`)).read).toEqual(["role"]);
  });
});
