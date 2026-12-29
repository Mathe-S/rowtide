import { runInDurableObject } from "cloudflare:test";
import { describe, expect, inject, it, vi } from "vitest";
import { syncReplicaSchema } from "@rowtide/sync/core";
import { deviceRunner, schemaVersionOf } from "../../src/drizzle/index.ts";
import { anyQuery } from "./any-query.mjs";
import { seen } from "./seen-definition.mjs";
import { call, drain, objectOf, openSocket, tokenFor, value, versionOf } from "./support.mjs";

/** A query says the same wherever it is answered: over a person's replica, or by the server from every row. */

/** How many random statements for each role, and from which seed: `QUERIES=5000 SEED=1000 pnpm test:workers visible` for others. */
const random = inject("queries");
const LEAD = "lead1";
const MEMBER = "member1";
const GUEST = "guest1";
let made = 0;
const fresh = () => `seen-${++made}`;
const ask = (name, user, method, args = null) => call(name, user, method, args, undefined, "seen");

async function filled() {
  const name = fresh();
  await runInDurableObject(objectOf(name, "seen"), (object) =>
    object.seed([
      "INSERT INTO folders VALUES ('f1', 1), ('f2', 0)",
      "INSERT INTO pages VALUES ('a', 'f1', 'alpha', 'for the lead', 3, 'plain'), ('b', 'f2', 'beta', 'hidden', 2, 'plain'), ('c', 'f2', 'gamma', NULL, 1, 'other')",
      "INSERT INTO grants VALUES ('b', 'guest1'), ('c', 'guest2')",
      "INSERT INTO log VALUES ('l')",
    ]),
  );
  return name;
}

/** Runs `use` over a replica of the person's own: their snapshot's rows, in tables of the same migrations. */
async function inReplica(name, user, use) {
  const { body } = await objectOf(name, "seen").snapshot(await tokenFor(user), name);
  const { tables } = JSON.parse(body);
  return runInDurableObject(objectOf(fresh(), "seen"), (_object, { storage }) => {
    for (const { table, columns, rows } of tables)
      for (const row of rows) {
        // As a replica fills a column that takes no null and isn't sent.
        const more = table === "pages" && !columns.includes("rank") ? { rank: 0 } : {};
        const given = { ...Object.fromEntries(columns.map((column, at) => [column, row[at]])), ...more };
        storage.sql.exec(`INSERT INTO ${table} (${Object.keys(given).join(", ")}) VALUES (${Object.keys(given).map(() => "?").join(", ")})`, ...Object.values(given));
      }
    return use(storage);
  });
}

/** What these methods answer there. */
const overReplica = (name, user, methods) =>
  inReplica(name, user, (storage) => {
    const runner = deviceRunner(seen);
    const input = { objectName: name, role: /^[a-z]+/.exec(user)[0], caller: { userId: user, identity: user, exp: 9e9 }, scopes: new Set() };
    return methods.map(([method, args]) => runner.run(storage, { ...input, method, args: args ?? null }));
  });

const QUERIES = [["pages"], ["page", { id: "a" }], ["page", { id: "b" }], ["page", { id: "c" }], ["joined"], ["counted"], ["ladder"], ["related"]];

describe("a query on the server", () => {
  // How many of them a replica of the role answers: it leaves those to the server that read a table it is sent nothing of.
  it.each([[LEAD, 8], [MEMBER, 6], [GUEST, 7], ["guest2", 7], ["guest3", 7]])("answers %s as their replica does", async (user, local) => {
    const name = await filled();
    const here = await overReplica(name, user, QUERIES);
    let compared = 0;
    for (const [at, [method, args]] of QUERIES.entries()) {
      const answer = value(await ask(name, user, method, args));
      if (!here[at].local) expect([method, here[at].reason]).toEqual([method, "unruled"]);
      else expect({ method, args, answer }).toEqual({ method, args, answer: here[at].value }), compared++;
    }
    expect(compared).toBe(local);
  });

  it("gives each role its rows, columns and masks, by rules that read rows the role isn't sent", async () => {
    const name = await filled();
    const titles = async (user) => value(await ask(name, user, "pages")).map(({ id, title, secret, rank }) => [id, title, secret, rank]);
    expect(await titles(LEAD)).toEqual([["a", "alpha", "for the lead", 3], ["b", "beta", "hidden", 2], ["c", "gamma", null, 1]]);
    expect(await titles(MEMBER)).toEqual([["a", "ALPHA", null, 0]]);
    expect(await titles(GUEST)).toEqual([["b", "beta", "hidden", 2]]);
    // `grants` has no entry for a member, and a guest is sent their own.
    expect(value(await ask(name, MEMBER, "joined"))).toEqual([{ page: "a", folder: "f1", granted: null }]);
    expect(value(await ask(name, GUEST, "joined"))).toEqual([{ page: "b", folder: null, granted: "guest1" }]);
    expect(value(await ask(name, GUEST, "ladder"))).toEqual([1, 2, 3].map((n) => ({ n, seen: 1, granted: 1 })));
  });

  it("shows a caller without a role nothing, and is over once it answered", async () => {
    const name = await filled();
    expect(value(await ask(name, "nobody", "lobby"))).toEqual([]);
    expect(value(await ask(name, LEAD, "lobby"))).toHaveLength(2);
    // A mutation after it reads every row again.
    expect(value(await ask(name, GUEST, "countForAll"))).toBe(3);
  });

  it("reads every row when it is the server's alone, and only for the roles it names", async () => {
    const name = await filled();
    expect(value(await ask(name, MEMBER, "everyPage"))).toBe(3);
    expect(value(await ask(name, LEAD, "logged"))).toEqual([{ id: "l" }]);
    for (const [user, method] of [[GUEST, "everyPage"], [MEMBER, "logged"], ["nobody", "logged"]])
      expect(await ask(name, user, method)).toEqual({ ok: false, error: { code: "forbidden" } });
    // A replica doesn't answer it, having fewer rows.
    const [here] = await overReplica(name, MEMBER, [["everyPage"]]);
    expect(here).toEqual({ local: false, reason: "no-method" });
  });

  it("says what to do about a table that no one is sent", async () => {
    const name = await filled();
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await ask(name, LEAD, "forgotten")).toEqual({ ok: false, error: { code: "internal" } });
    expect(said.mock.calls[0][0]).toContain("forgotten reads log, which no one is sent. If it decides itself what to answer, give it `server: true`");
    said.mockRestore();
  });

  it("narrows a table however a statement names it, or refuses", async () => {
    const name = await filled();
    await runInDurableObject(objectOf(name, "seen"), (object) => object.seed(["CREATE VIEW all_pages AS SELECT * FROM pages", "CREATE VIRTUAL TABLE found USING fts5(title)", "INSERT INTO found VALUES ('beta')"]));
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ids = async (text) => {
      const answer = await ask(name, MEMBER, "raw", { text });
      return answer.ok ? answer.value.map(({ id }) => id) : (said.mock.lastCall[0].match(/(?:reads|writes) .*?(?=[,.:] )|syntax error|duplicate WITH/)?.[0] ?? said.mock.lastCall[0]);
    };
    for (const text of [
      "SELECT id FROM pages",
      "SELECT id FROM PAGES",
      "SELECT id FROM [pages]",
      "SELECT id FROM `pages` AS pages",
      "SELECT id FROM 'pages'",
      "SELECT id FROM/**/pages",
      "SELECT id FROM (pages)",
      "SELECT p.id FROM folders f, pages p",
      "SELECT p.id FROM (folders f CROSS JOIN pages p)",
      "SELECT id FROM pages UNION SELECT id FROM pages",
      "SELECT (SELECT group_concat(id) FROM pages) AS id",
      "/* first */ WITH x AS (SELECT * FROM pages) SELECT id FROM x",
      "-- first\nWITH RECURSIVE x AS (SELECT id FROM pages) SELECT id FROM x",
      "SELECT id FROM pages;",
      "SELECT DISTINCT * FROM pages",
      "SELECT DISTINCT id, 1 FROM pages",
      "SELECT p.id FROM folders window, pages p",
      "SELECT p.id FROM (SELECT 1 AS window) a JOIN (SELECT 1 AS window) b ON a.window = b.window, pages p",
      "SELECT id FROM pages WHERE id IS DISTINCT FROM pages.folder_id",
      "SELECT max(id) OVER w AS id FROM pages WINDOW w AS (ORDER BY id)",
      "SELECT id FROM pages WHERE kind = 'plain'",
    ])
      expect([text, await ids(text)]).toEqual([text, ["a"]]);
    expect(await ids("SELECT 'x' AS id WHERE 'b' IN (SELECT id FROM pages)")).toEqual([]);
    for (const text of ["SELECT id FROM main.pages", 'SELECT id FROM "main"."pages"', "SELECT id FROM main /* . */ . pages", "SELECT id FROM folders WHERE 'b' IN main.pages"])
      expect([text, await ids(text)]).toEqual([text, "reads a table named with its schema"]);
    expect(await ids("SELECT id FROM all_pages")).toBe("reads all_pages");
    expect(await ids("SELECT title AS id FROM found")).toBe("reads found");
    expect(await ids("SELECT DISTINCT * FROM found")).toBe("reads found");
    expect(await ids("SELECT name AS id FROM sqlite_master")).toBe("reads sqlite_master in a way that `visibility` can't be applied to");
    // Of `grants`, a member sees nothing.
    expect([value(await ask(name, MEMBER, "kinds")), value(await ask(name, LEAD, "kinds"))]).toEqual([[], [{ one: 1 }]]);
    expect(await ids("SELECT id FROM log")).toBe("reads log");
    expect(await ids("WITH pages AS (SELECT 'z' AS id) SELECT id FROM pages")).toBe("duplicate WITH");
    said.mockRestore();
  });

  // Written at random (any-query.mjs), as nobody thinks of every way to name a table.
  it.each([LEAD, MEMBER, GUEST])("answers any statement of %s as their replica does", async (user) => {
    const name = await filled();
    const texts = Array.from({ length: random.count }, (_, at) => anyQuery(random.seed + at));
    // In any order: the statements say none.
    const settled = (rows) => rows.map((row) => JSON.stringify(row)).sort();
    const there = await inReplica(name, user, (storage) => texts.map((text) => settled(storage.sql.exec(text).toArray())));
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const wrong = [];
    for (const [at, text] of texts.entries()) {
      const answer = await ask(name, user, "raw", { text });
      const here = answer.ok ? settled(answer.value) : said.mock.lastCall[0];
      if (JSON.stringify(here) !== JSON.stringify(there[at])) wrong.push({ text, here, there: there[at] });
    }
    said.mockRestore();
    expect(wrong.slice(0, 3)).toEqual([]);
    // Enough of them have rows to tell anything.
    expect(there.filter((rows) => rows.length).length).toBeGreaterThan(texts.length / 4);
  }, 120_000);

  it("answers one statement that reads, and nothing it was not asked to look at", async () => {
    const name = await filled();
    await runInDurableObject(objectOf(name, "seen"), (object) => object.seed(["CREATE TABLE scratch (id TEXT)", 'CREATE VIEW "Årsplan" AS SELECT id FROM pages', "CREATE VIEW p🙂 AS SELECT id FROM pages"]));
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The same for one who sees every row: a mistake shows whoever makes it.
    for (const user of [MEMBER, LEAD])
      for (const [text, why] of [
        ["SELECT 1 AS id; SELECT page_id AS id FROM grants", "raw reads with several statements in one text"],
        ["SELECT 1 AS id FROM pages; SELECT secret AS id FROM pages", "raw reads with several statements in one text"],
        ["INSERT INTO scratch SELECT id FROM pages RETURNING id", "raw is a query, but it writes scratch: make it a mutation"],
        ["WITH x AS (SELECT id FROM pages) INSERT INTO scratch SELECT id FROM x RETURNING id", "raw is a query, but it writes scratch: make it a mutation"],
        // SQLite lowers only the letters of ASCII.
        ['SELECT id FROM "Årsplan"', "raw reads Årsplan, which isn't in the definition's schema"],
        ["SELECT id FROM p🙂", "raw reads p🙂, which isn't in the definition's schema"],
      ]) {
        said.mockClear();
        expect([user, text, await ask(name, user, "raw", { text })]).toEqual([user, text, { ok: false, error: { code: "internal" } }]);
        expect(said.mock.calls[0][0]).toContain(why);
      }
    said.mockRestore();
    await runInDurableObject(objectOf(name, "seen"), (_object, { storage }) => expect(storage.sql.exec("SELECT * FROM scratch").toArray()).toEqual([]));
  });

  it("names the tables behind its rows, so that a page asks again when one is written", async () => {
    const name = await filled();
    expect((await ask(name, MEMBER, "pages")).tables).toEqual(["folders", "grants", "pages"]);
    expect((await ask(name, MEMBER, "everyPage")).tables).toEqual(["pages"]);
  });

  it("still finds a row by its key, and the rows of a rule by an index", async () => {
    const name = await filled();
    const plan = (user) => runInDurableObject(objectOf(name, "seen"), (object) => object.planOf(user, "page", { id: "a" }));
    const { steps, asked } = await plan(MEMBER);
    expect(steps.join("\n")).toMatch(/SEARCH pages USING .*\(id=\?\)/);
    expect(steps.join("\n")).not.toMatch(/SCAN pages|MATERIALIZE/);
    // SQLite is asked what a statement opens the first time it comes, and again where other tables are narrowed.
    expect([asked, (await plan("member2")).asked, (await plan(LEAD)).asked, (await plan(LEAD)).asked]).toEqual([1, 0, 1, 0]);
  });
});

describe("`only`", () => {
  it("refuses other roles on the server, before the guard and the arguments, and in a replica", async () => {
    const name = await filled();
    expect(await ask(name, MEMBER, "open", { id: 7 })).toEqual({ ok: false, error: { code: "forbidden" }, ran: false });
    expect(value(await ask(name, LEAD, "open", { id: "f2" }))).toBeNull();
    const runner = deviceRunner(seen);
    const write = (role) =>
      runInDurableObject(objectOf(fresh(), "seen"), (_object, { storage }) => runner.write(storage, { method: "open", args: { id: "f1" }, objectName: name, role, caller: { userId: role, identity: role, exp: 9e9 }, now: 1, scopes: new Set() }));
    expect(await write("member")).toMatchObject({ local: true, error: { code: "forbidden" } });
    expect(await write("lead")).toMatchObject({ local: true, value: null });
  });
});

describe("a table that a rule reads", () => {
  it("has the rows looked at again when it is written, though `dependsOn` doesn't name it", async () => {
    const name = await filled();
    const synced = async (user) => {
      const socket = await openSocket(name, user, "seen");
      socket.send({ t: "sync", protocol: 2, schema: syncReplicaSchema(schemaVersionOf(seen), /^[a-z]+/.exec(user)[0]), version: await versionOf(name, "seen"), n: 1 });
      await drain(socket);
      return socket;
    };
    const [member, guest, other] = [await synced(MEMBER), await synced(GUEST), await synced("guest2")];
    const lists = async (socket) => (await drain(socket)).filter(({ t }) => t === "visible").map(({ table, rows }) => [table, rows.map(([id]) => id)]);
    value(await ask(name, LEAD, "open", { id: "f2" }));
    expect(await lists(member)).toContainEqual(["pages", ["a", "b", "c"]]);
    await Promise.all([drain(guest), drain(other)]);
    await runInDurableObject(objectOf(name, "seen"), (object) => object.seed(["DELETE FROM grants WHERE user_id = 'guest1'"]));
    expect(await lists(guest)).toEqual([["pages", []]]);
    expect(await lists(other)).toEqual([["pages", ["c"]]]);
    for (const socket of [member, guest, other]) socket.close();
  });
});
