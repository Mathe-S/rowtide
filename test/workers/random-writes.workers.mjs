import { reconcileTriggers, syncState, visibleRows } from "@rowtide/sync/cloudflare";
import { all, notSent, own, scope, scopeKey } from "@rowtide/sync/core";
import { eq, inArray, sql as statement } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { integer, primaryKey, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { expect, it } from "vitest";
import { defineSync, drizzleSql, on, visibility } from "../../src/drizzle/index.ts";
import { cardsSchema, members, roleOf } from "./definitions.mjs";
import { serving, testObject } from "./support.mjs";

/**
 * Random writes, straight in SQL, to tables with odd names, rows of no one,
 * replaced and renamed keys, a mask that reads another table and a trigger
 * of the host's: after each commit every device holds what its rule gives.
 */

const items = sqliteTable(`it"em's`, {
  id: integer(`k"ey`).primaryKey(),
  owner: textColumn("own'er"),
  code: textColumn("code"),
  shared: integer("shared").notNull(),
  grp: textColumn("grp").notNull(),
  old: integer("old").notNull(),
});
const kids = sqliteTable("kids", { item: integer("item"), n: textColumn("n"), body: textColumn("body") }, (t) => [primaryKey({ columns: [t.item, t.n] })]);
const schema = { members, items, kids };
const visibleTo = (caller, db) => db.select({ id: items.id }).from(items).where(eq(items.owner, caller.identity));
const rulesOf = (parts, mine) => defineSync(schema, {
  roles: ["editor", "reader", "viewer"],
  roleOf,
  tables: {
    members: notSent("test"),
    items: visibility(items, {
      roles: { editor: { rows: all }, reader: { rows: all, scoped: true }, viewer: { rows: () => eq(items.shared, 1) } },
      scope: { column: items.owner, is: "identity" },
      history: () => eq(items.old, 1),
    }),
    kids: visibility(kids, {
      roles: {
        // Whether the item is shared, which nobody writes in the kid's row. It is anyone's item, so not with own().
        editor: mine ? { rows: all } : { rows: all, masked: { body: statement`${kids.body} || (SELECT ${items.shared} FROM ${items} WHERE ${items.id} = ${kids.item})` } },
        reader: { rows: (caller, db) => inArray(kids.item, visibleTo(caller, db)) },
        viewer: { rows: (_c, db) => inArray(kids.item, db.select({ id: items.id }).from(items).where(eq(items.shared, 1))) },
      },
      dependsOn: [on(mine ? own(items) : items, "item")],
    }),
  },
  ...(parts ? { scopes: { grp: { args: (g) => typeof g === "string", tables: { items: (g) => eq(items.grp, g), kids: (g, db) => inArray(kids.item, db.select({ id: items.id }).from(items).where(eq(items.grp, g))) } } } } : {}),
});

const random = (seed) => () => ((seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) >>> 0) / 4294967296;
const T = `"it""em's"`;
const COLUMNS = `"k""ey", "own'er", code, shared, grp, old`;

const object = testObject("random-writes");
for (const [parts, mine] of [[false, false], [true, false], [false, true]])
  it(`every device converges${parts ? " in parts" : ""}${mine ? " by own()" : ""}`, { timeout: 120_000 }, async () => {
    const rules = rulesOf(parts, mine);
    for (let seed = 1; seed <= 25; seed++) {
      object.next();
      const next = random(seed * 7919 + (parts ? 1 : 0));
      const pick = (list) => list[Math.floor(next() * list.length)];
      const people = mine ? ["ed", "ann", "bob"] : ["ed", "ann", "bob", "vic"];
      await object.inObject((state) => {
        const { sql } = state.storage;
        sql.exec(`CREATE TABLE ${T} ("k""ey" INTEGER PRIMARY KEY, "own'er" TEXT, code TEXT UNIQUE, shared INTEGER NOT NULL, grp TEXT NOT NULL, old INTEGER NOT NULL, touched INTEGER)`);
        sql.exec(`CREATE TABLE kids (item INTEGER REFERENCES ${T}("k""ey") ON DELETE CASCADE ON UPDATE CASCADE, n TEXT, body TEXT, PRIMARY KEY (item, n))`);
        for (const [who, role] of [["ed", "editor"], ["ann", "reader"], ["bob", "reader"], ["vic", "viewer"]]) sql.exec("INSERT INTO members VALUES (?, ?)", who, role);
        reconcileTriggers(state.storage, rules);
        // Made after the log's own, it runs before them.
        sql.exec(`CREATE TRIGGER touch AFTER UPDATE ON ${T} WHEN NEW.touched IS OLD.touched BEGIN UPDATE ${T} SET touched = coalesce(OLD.touched, 0) + 1 WHERE "k""ey" = NEW."k""ey"; END`);
      });
      await serving(object)(rules, people, ({ sockets, commit, receive, sql, state }) => {
        const db = drizzle(state.storage, { schema: cardsSchema });
        const source = { db, sql, rules, build: drizzleSql };
        const start = syncState(sql).version;
        const devices = sockets.map((ws, i) => ({ ws, who: people[i], v: start, tables: { [`it"em's`]: new Map(), kids: new Map() }, scopes: new Set() }));
        const settle = () => {
          for (const d of devices)
            for (let m; (m = d.ws.sent.shift()); ) {
              expect(["delta", "visible", "followed", "unfollowed"], JSON.stringify(m)).toContain(m.t);
              if (m.t === "visible") {
                const held = d.tables[m.table];
                const listed = new Map(m.rows);
                for (const [id, row] of [...held]) if (!listed.has(id) && (!m.among || m.among.ids.includes(String(row[m.among.column])))) held.delete(id);
                const lack = m.rows.filter(([id, v]) => !held.has(id) || v > d.v).map(([id]) => id);
                if (lack.length) receive(d.ws, { t: "rows", table: m.table, ids: lack });
                continue;
              }
              for (const { table, upsert, remove } of m.tables) {
                upsert.ids.forEach((id, at) => d.tables[table].set(id, Object.fromEntries(upsert.columns.map((c, i) => [c, upsert.rows[at][i]]))));
                for (const id of remove) d.tables[table].delete(id);
              }
              if (m.t === "delta") d.v = m.to;
            }
        };
        const role = { ed: "editor", ann: "reader", bob: "reader", vic: "viewer" };
        for (let step = 0; step < 40; step++) {
          const one = () => {
            const id = Math.floor(next() * 6);
            const to = Math.floor(next() * 6);
            const owner = pick(["'ann'", "'bob'", "NULL"]);
            const values = `(${id}, ${owner}, ${pick(["'x'", "'y'", "NULL"])}, ${pick([0, 1])}, ${pick(["'g'", "'h'"])}, ${next() < 0.15 ? 1 : 0})`;
            return pick([
              `INSERT OR REPLACE INTO ${T} (${COLUMNS}) VALUES ${values}`,
              `INSERT INTO ${T} (${COLUMNS}) VALUES ${values} ON CONFLICT DO UPDATE SET "own'er" = excluded."own'er", shared = excluded.shared`,
              `UPDATE ${T} SET "own'er" = ${owner} WHERE "k""ey" = ${id}`,
              `UPDATE OR REPLACE ${T} SET "k""ey" = ${to}, "own'er" = ${owner} WHERE "k""ey" = ${id}`,
              `UPDATE ${T} SET shared = 1 - shared, grp = ${pick(["'g'", "'h'"])} WHERE "k""ey" = ${id}`,
              `UPDATE ${T} SET old = 1 - old WHERE "k""ey" = ${id}`,
              `DELETE FROM ${T} WHERE "k""ey" = ${id}`,
              `INSERT OR IGNORE INTO kids SELECT ${id}, ${pick(["'1'", "'2'", "NULL"])}, 'b${step}' WHERE EXISTS (SELECT 1 FROM ${T} WHERE "k""ey" = ${id})`,
              `UPDATE OR IGNORE kids SET item = ${to} WHERE item = ${id} AND EXISTS (SELECT 1 FROM ${T} WHERE "k""ey" = ${to})`,
              `DELETE FROM kids WHERE item = ${id}`,
            ]);
          };
          const text = Array.from({ length: 1 + Math.floor(next() * 4) }, one).join(";\n");
          commit(`it"em's`, text);
          settle();
          if (parts) {
            const d = pick(devices);
            const g = pick(["g", "h"]);
            const key = scopeKey(scope("grp", g));
            if (d.scopes.has(key)) d.scopes.delete(key), receive(d.ws, { t: "unfollow", scopes: [scope("grp", g)] });
            else d.scopes.add(key), receive(d.ws, { t: "follow", ...scope("grp", g) });
            settle();
          }
          for (const d of devices)
            for (const table of [`it"em's`, "kids"]) {
              const want = visibleRows(source, { userId: d.who, identity: d.who, role: role[d.who] }, table, { parts: ["g", "h"].filter((g) => d.scopes.has(scopeKey(scope("grp", g)))).map((g) => scope("grp", g)) });
              const rows = Object.fromEntries(want.ids.map((id, at) => [id, Object.fromEntries(want.columns.map((c, i) => [c, want.rows[at][i]]))]));
              expect(Object.fromEntries([...d.tables[table]].sort()), `seed ${seed} step ${step} ${d.who} ${table}\n${text}`).toEqual(rows);
            }
        }
      }, { protocol: 2, limits: seed % 2 ? { deltaRows: 2, deltaSize: 200 } : undefined });
    }
  });
