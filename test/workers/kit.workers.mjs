import { env, runInDurableObject, SELF } from "cloudflare:test";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { migrate, rulesProblem, schemaProblem, syncObject } from "../../src/drizzle/cloudflare/index.ts";
import { all, migrations, schemaVersionOf, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX, visibility } from "../../src/drizzle/index.ts";
import { kitDefinition, kitObject } from "./kit-definition.mjs";
import { call, drain, label, objectOf, openSocket, TestSocket, tokenFor, value, versionOf } from "./support.mjs";

/** The kit's object and Worker (src/drizzle/cloudflare): who reaches what, what a refusal says, and the checks at a start. */

const OWNER = "owner1";
const GUEST = "guest1";
const STRANGER = "nobody";
const ORIGIN = "https://rowtide.test";
let made = 0;
const fresh = () => `kit-${++made}`;
const ask = (name, user, method, args = null, id = undefined) => call(name, user, method, args, id, "kit");
const rows = (name) => runInDurableObject(objectOf(name, "kit"), (_instance, state) => state.storage.sql.exec("SELECT id, title FROM items ORDER BY id").toArray());
const authorization = async (user, now) => ({ authorization: `Bearer ${await tokenFor(user, now)}` });
const post = async (path, user, body) => SELF.fetch(ORIGIN + path, { method: "POST", headers: { ...(user ? await authorization(user) : {}) }, body: JSON.stringify(body) });

describe("the methods", () => {
  it("run for a role and are refused without one, unless they are for anyone", async () => {
    const name = fresh();
    expect(value(await ask(name, OWNER, "add", { id: "a", title: "public" }))).toBeNull();
    expect(value(await ask(name, GUEST, "list"))).toEqual([{ id: "a", title: "public" }]);
    for (const method of ["list", "add", "clear"])
      expect(await ask(name, STRANGER, method, { id: "b", title: "b" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(value(await ask(name, STRANGER, "whoami"))).toEqual({ role: null, user: STRANGER });
    expect(value(await ask(name, GUEST, "whoami"))).toEqual({ role: "guest", user: GUEST });
    expect(await rows(name)).toEqual([{ id: "a", title: "public" }]);
  });

  it("check their arguments, and drop what isn't described", async () => {
    const name = fresh();
    for (const args of [null, [], {}, { id: "a" }, { id: 1, title: "x" }, { id: "a", title: "" }, { id: "a".repeat(11), title: "x" }])
      expect(await ask(name, OWNER, "add", args)).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    value(await ask(name, OWNER, "add", { id: "a", title: "x", secret: "smuggled" }));
    expect(await runInDurableObject(objectOf(name, "kit"), (_instance, state) => state.storage.sql.exec("SELECT secret FROM items").one())).toEqual({ secret: null });
  });

  it("write a row that devices get, though its key was cut in the middle of an emoji", async () => {
    const name = fresh();
    const owner = await openSocket(name, OWNER, "kit");
    owner.send({ t: "sync", protocol: 1, schema: label("owner", kitDefinition), version: await versionOf(name, "kit") });
    await drain(owner);
    value(await ask(name, OWNER, "add", { id: "cat \ud83d", title: "x" }));
    const [delta] = await drain(owner);
    expect(delta.tables).toEqual([{ table: "items", upsert: { columns: ["id", "title", "secret"], ids: ["cat \ufffd"], rows: [["cat \ufffd", "x", null]] }, remove: [] }]);
    owner.close();
  });

  it("aren't found under a name every object has", async () => {
    for (const method of ["toString", "constructor", "__proto__", "nothing"]) expect((await ask(fresh(), OWNER, method)).error.code).toBe("unknown_method");
  });

  it("say why they refuse, and nothing of what broke", async () => {
    const name = fresh();
    expect(await ask(name, GUEST, "clear")).toEqual({ ok: false, error: { code: "forbidden", data: "Only the owner clears it." }, ran: false });
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await ask(name, OWNER, "broken")).toEqual({ ok: false, error: { code: "internal" }, ran: false });
    expect(said).toHaveBeenCalledOnce();
    said.mockRestore();
    // Its first write went with it.
    expect(await rows(name)).toEqual([]);
  });

  it("don't write from a query", async () => {
    const name = fresh();
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await ask(name, OWNER, "sneaky")).toEqual({ ok: false, error: { code: "internal" } });
    expect(said.mock.calls[0][0]).toContain("sneaky is a query, but it writes audit");
    said.mockRestore();
    expect(value(await ask(name, OWNER, "audited"))).toEqual([]);
  });

  it("run once for a mutation ID sent twice", async () => {
    const name = fresh();
    value(await ask(name, OWNER, "add", { id: "a", title: "public" }, "once"));
    value(await ask(name, OWNER, "add", { id: "a", title: "public" }, "once"));
    expect(value(await ask(name, OWNER, "clear", null, "twice"))).toBe(1);
    expect(value(await ask(name, OWNER, "clear", null, "twice"))).toBe(1);
  });
});

describe("the guard", () => {
  it("refuses in the write's transaction, knowing the caller's role", async () => {
    const name = fresh();
    expect(await ask(name, GUEST, "add", { id: "a", title: "banned" })).toEqual({ ok: false, error: { code: "invalid_args", data: "Not for guest." }, ran: false });
    expect(await rows(name)).toEqual([]);
  });
});

describe("a write from the server's own code", () => {
  it("reaches the sockets whose role may see it", async () => {
    const name = fresh();
    const owner = await openSocket(name, OWNER, "kit");
    const guest = await openSocket(name, GUEST, "kit");
    const version = await versionOf(name, "kit");
    owner.send({ t: "sync", protocol: 1, schema: label("owner", kitDefinition), version });
    guest.send({ t: "sync", protocol: 1, schema: label("guest", kitDefinition), version });
    await Promise.all([drain(owner), drain(guest)]);
    await objectOf(name, "kit").seed("s1");
    expect(JSON.stringify(await drain(owner))).toContain("from the server");
    expect(JSON.stringify(await drain(guest))).not.toContain("from the server");
    owner.close();
    guest.close();
  });
});

describe("the Worker", () => {
  it("answers a query and a write under /live", async () => {
    const name = fresh();
    const written = await post(`/live/kit/${name}/call`, OWNER, { method: "add", args: { id: "a", title: "public" }, mutationId: "m1" });
    expect([written.status, written.headers.get("cache-control"), (await written.json()).ok]).toEqual([200, "no-store", true]);
    expect(await (await post(`/live/kit/${name}/call`, GUEST, { method: "list" })).json()).toMatchObject({ ok: true, value: [{ id: "a", title: "public" }] });
    const snapshot = await SELF.fetch(`${ORIGIN}/live/kit/${name}/snapshot`, { headers: await authorization(GUEST) });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.text()).not.toContain("secret");
  });

  it("refuses with a status of its own", async () => {
    const name = fresh();
    const status = async (path, user, body) => (await post(path, user, body)).status;
    expect(await status(`/live/kit/${name}/call`, null, { method: "list" })).toBe(401);
    expect(await status(`/live/kit/${name}/call`, STRANGER, { method: "list" })).toBe(403);
    expect(await status(`/live/kit/${name}/call`, OWNER, { method: "nothing" })).toBe(404);
    expect(await status(`/live/kit/${name}/call`, OWNER, { method: 1 })).toBe(400);
    expect(await status(`/live/kit/${name}/call`, OWNER, null)).toBe(400);
    expect(await status(`/live/kit/${name}/else`, OWNER, {})).toBe(200); // The host's own: no address of an object.
    expect((await SELF.fetch(`${ORIGIN}/live/kit/${name}`, { headers: await authorization(OWNER) })).status).toBe(426);
  });

  it("says of a refused mutation that it hasn't run, only where the object looked", async () => {
    const said = async (user, body) => (await post(`/live/kit/${name}/call`, user, body)).json();
    const name = fresh();
    expect(await said(GUEST, { method: "clear", mutationId: "a" })).toMatchObject({ error: { code: "forbidden" }, ran: false });
    expect(await said(null, { method: "clear", mutationId: "a" })).toEqual({ error: { code: "unauthenticated" } });
    expect(await said(GUEST, { method: "nothing", mutationId: "a" })).toEqual({ error: { code: "unknown_method" } });
  });

  it("wakes no object for a stranger, a bad token, a name that can't be or a kind it hasn't", async () => {
    const reached = vi.fn();
    const { default: worker } = await import("./worker.mjs");
    const KIT = { idFromName: (name) => name, get: (id) => ({ fetch: () => (reached(id), new Response("reached")) }) };
    const at = async (path, headers) => (await worker.fetch(new Request(ORIGIN + path, { headers }), { ...env, KIT }, {})).status;
    const good = await authorization(OWNER);
    const old = await authorization(OWNER, Date.now() - 3_600_000);
    expect(await at("/live/kit/a/snapshot", {})).toBe(401);
    expect(await at("/live/kit/a/snapshot", { authorization: `${good.authorization}x` })).toBe(401);
    expect(await at("/live/kit/a/snapshot", old)).toBe(401);
    for (const path of ["/live/toString/a", "/live/else/a", "/live/kit/a%2Fb", `/live/kit/${"a".repeat(201)}`]) expect(await at(path, good)).toBe(404);
    expect(await at("/live/kit/closed", await authorization(GUEST))).toBe(403);
    expect(reached).not.toHaveBeenCalled();
    expect(await at("/live/kit/closed", good)).toBe(200);
    expect(reached).toHaveBeenCalledExactlyOnceWith("closed");
  });

  it("tells the device of someone it refuses to delete its rows, and wakes no object for it", async () => {
    const token = await tokenFor(GUEST);
    const open = (path, headers) => SELF.fetch(ORIGIN + path, { headers: { Upgrade: "websocket", ...headers } });
    const response = await open("/live/kit/closed", { "Sec-WebSocket-Protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${token}` });
    expect([response.status, response.headers.get("Sec-WebSocket-Protocol")]).toEqual([101, SOCKET_PROTOCOL]);
    const socket = new TestSocket(response.webSocket);
    // As a link sends them: whether that write ran on an earlier socket, only the object could say.
    socket.send({ t: "sync", protocol: 2, schema: label("guest", kitDefinition), version: 1 });
    socket.send({ t: "mut", id: "w1", method: "add", args: { id: "a", title: "x" } });
    socket.send({ t: "sync", protocol: 2, schema: label("guest", kitDefinition), version: 1 });
    for (let answers = 0; answers < 2; answers++) expect(await socket.next("error")).toEqual({ t: "error", error: { code: "forbidden" } });
    expect(socket.messages).toEqual([]);
    socket.close();
    // Without a token there is no one to refuse, and any other route says so in its status.
    expect((await open("/live/kit/closed", {})).status).toBe(401);
    expect((await open("/live/kit/closed/snapshot", { authorization: `Bearer ${token}` })).status).toBe(403);
    expect((await post("/live/kit/closed/call", GUEST, { method: "list" })).status).toBe(403);
  });

  it("hands everything else to the host", async () => {
    for (const path of ["/", "/live", "/live/kit", "/live/kit/a/b/c", "/api/x"]) expect(await (await SELF.fetch(ORIGIN + path)).text()).toBe(`own ${path}`);
  });
});

describe("the schema check", () => {
  it("names the columns and tables that no migration made", async () => {
    await runInDurableObject(objectOf(fresh(), "kit"), (_instance, { storage: { sql } }) => {
      const { schema } = kitDefinition;
      expect(schemaProblem(sql, schema)).toBeNull();
      const items = sqliteTable("items", { id: text("id").primaryKey(), pinned: integer("pinned") });
      const labels = sqliteTable("labels", { id: text("id").primaryKey() });
      expect(schemaProblem(sql, { items, labels })).toContain("The schema has items.pinned, the table labels, and no migration makes it.");
    });
  });
});

describe("the rule check", () => {
  const check = (state, definition) => rulesProblem(state.storage, drizzle(state.storage, { schema: definition.schema }), definition.sync, schemaVersionOf(definition));

  it("finds a rule that changed without a new revision, at every start until there is one", async () => {
    await runInDurableObject(objectOf(fresh(), "kit"), (_instance, state) => {
      expect(check(state, kitObject())).toBeNull();
      const problem = 'The rule of items for guest changed, but rulesRevision is still not set. Devices would keep rows they may no longer see: give the object another rulesRevision (any text).';
      expect(check(state, kitObject({ visible: "shared" }))).toBe(problem);
      expect(check(state, kitObject({ visible: "shared" }))).toBe(problem);
      // Back as it was, or with a revision.
      expect(check(state, kitObject())).toBeNull();
      expect(check(state, kitObject({ visible: "shared", rulesRevision: "2" }))).toBeNull();
      expect(check(state, kitObject({ visible: "all", rulesRevision: "2" }))).toContain('still "2"');
    });
  });

  it("finds a changed part of a scope and another dependency, and starts over for another Drizzle", async () => {
    await runInDurableObject(objectOf(fresh(), "kit"), (_instance, state) => {
      const db = drizzle(state.storage, { schema: kitDefinition.schema });
      const { items } = kitDefinition.schema;
      const rule = kitDefinition.sync.tables.get("items");
      const at = (changed) => rulesProblem(state.storage, db, { tables: new Map([["items", { ...rule, ...changed }]]), revision: "r" }, "s");
      expect(at({ parts: new Map([["shelf", ({ shelf }) => eq(items.id, shelf)]]) })).toBeNull();
      expect(at({ parts: new Map([["shelf", ({ shelf }) => eq(items.title, shelf)]]) })).toContain("items in scope shelf");
      expect(at({ dependsOn: ["audit"] })).toContain("items, what it depends on");
      state.storage.sql.exec("UPDATE _sync_meta SET value = json_set(value, '$.by', 'drizzle 0.1') WHERE key = 'rule_texts'");
      expect(at({})).toBeNull();
    });
  });

  it("leaves a change of the columns to the schema version, which replaces the replicas", async () => {
    await runInDurableObject(objectOf(fresh(), "kit"), (_instance, state) => {
      expect(check(state, kitObject({ visible: "shared", columns: ["id"] }))).toBeNull();
    });
  });

  /** What objects with these rules for the items report, each started over the storage of the one before. */
  const started = (...rules) =>
    runInDurableObject(objectOf(fresh(), "kit"), async (_instance, state) => {
      const said = [];
      for (const rule of rules) {
        new (syncObject(kitObject({ rule, rulesRevision: "r" }), { verify: () => null, report: (error, phase) => said.push([phase, error.message]) }))(state, env);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return said;
    });

  it("takes a dependency that is named for the same as one that is found", async () => {
    const rule = (more) => ({ items, audit }) => visibility(items, { roles: { owner: { rows: (_caller, db) => inArray(items.id, db.select({ id: audit.id }).from(audit)) } }, ...(more && { dependsOn: [audit] }) });
    expect(await started(rule(true), rule(false))).toEqual([]);
    // Another rule under the same revision is told.
    expect(await started(rule(true), ({ items }) => visibility(items, { roles: { owner: { rows: all } } }))).toEqual([["definition", expect.stringContaining("The rule of items, what it depends on, items for owner changed")]]);
  });

  it("reports a rule that only a real caller can build, unless it names what it reads", async () => {
    const rule = (more) => ({ items, audit }) => visibility(items, { roles: { owner: { rows: (caller) => eq(items.title, caller.identity.split(":")[1].toLowerCase()) } }, ...(more && { dependsOn: more(audit) }) });
    expect(await started(rule(null))).toEqual([["definition", expect.stringContaining("The rule of items for owner can't be built for a made-up caller, so what it reads isn't known")]]);
    expect(await started(rule((audit) => [audit]))).toEqual([]);
    expect(await started(rule(() => []))).toEqual([]);
  });

  it("stops a developer's machine and only reports elsewhere", async () => {
    const report = vi.fn();
    const Changed = syncObject(kitObject({ visible: "shared" }), { verify: () => ({ userId: OWNER, identity: OWNER, exp: 9e9 }), report });
    const name = fresh();
    const answers = await runInDurableObject(objectOf(name, "kit"), async (_instance, state) => {
      const changed = new Changed(state, env);
      // A request waits until the object has started; this one is called directly.
      await vi.waitFor(() => expect(report).toHaveBeenCalled());
      const at = async (origin) => {
        const response = await changed.fetch(new Request(`${origin}/live/kit/${name}/call`, { method: "POST", headers: { authorization: "Bearer t" }, body: '{"method":"list"}' }));
        return [response.status, await response.text()];
      };
      return [await at("http://localhost:8787"), await at("http://127.0.0.1:8787"), await at("https://app.example")];
    });
    expect(answers.map(([status]) => status)).toEqual([500, 500, 200]);
    expect(answers[0][1]).toContain("give the object another rulesRevision");
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("items for guest") }), "definition");
  });
});

describe("migrations", () => {
  const FIRST = `CREATE TABLE board (id TEXT PRIMARY KEY, title TEXT);
--> statement-breakpoint
CREATE TABLE card (id TEXT PRIMARY KEY, board TEXT REFERENCES board(id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE TABLE pin (id TEXT PRIMARY KEY, board TEXT REFERENCES board(id) ON DELETE SET NULL)`;
  // As drizzle-kit changes a column.
  const REBUILD = `PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE __new_board (id TEXT PRIMARY KEY, title TEXT NOT NULL);
--> statement-breakpoint
INSERT INTO __new_board SELECT id, title FROM board;
--> statement-breakpoint
DROP TABLE board;
--> statement-breakpoint
ALTER TABLE __new_board RENAME TO board`;
  const within = (run) =>
    runInDurableObject(objectOf(fresh(), "kit"), (_instance, state) => {
      const { sql } = state.storage;
      const upTo = (...texts) => state.storage.transactionSync(() => migrate(sql, migrations(texts.map((text, at) => ({ tag: `m${at}`, sql: text })))));
      return run({ sql, upTo, count: (what) => sql.exec(`SELECT count(*) AS n FROM ${what}`).one().n });
    });

  it("run once, in order, and say which ran", () =>
    within(({ upTo, count }) => {
      expect(upTo(FIRST)).toEqual(["m0"]);
      expect(upTo(FIRST, "INSERT INTO board VALUES ('b', 'x')")).toEqual(["m1"]);
      expect(upTo(FIRST, "INSERT INTO board VALUES ('b', 'x')")).toEqual([]);
      expect(count("board")).toBe(1);
      expect(() => upTo(FIRST, "", "INSERT INTO nowhere VALUES (1)")).toThrow(/Migration m2 failed: no such table/);
    }));

  it("fail, and change nothing, when a rebuilt table would take another's rows with it", () =>
    within(({ sql, upTo, count }) => {
      upTo(FIRST);
      sql.exec("INSERT INTO board VALUES ('b', 'x'); INSERT INTO card VALUES ('c', 'b'); INSERT INTO pin VALUES ('p', 'b')");
      expect(() => upTo(FIRST, REBUILD)).toThrow("would lose 1 rows of card");
      sql.exec("DELETE FROM card");
      expect(() => upTo(FIRST, REBUILD)).toThrow("would lose 1 values of pin.board");
      expect([count("board"), count("pin WHERE board = 'b'")]).toEqual([1, 1]);
      sql.exec("DELETE FROM pin");
      expect(upTo(FIRST, REBUILD)).toEqual(["m1"]);
    }));

  it("may lose rows they delete themselves", () =>
    within(({ sql, upTo, count }) => {
      upTo(FIRST);
      sql.exec("INSERT INTO board VALUES ('b', 'x'); INSERT INTO card VALUES ('c', 'b')");
      expect(upTo(FIRST, `DELETE FROM card;\n--> statement-breakpoint\n${REBUILD}`)).toEqual(["m1"]);
      expect([count("board"), count("card")]).toEqual([1, 0]);
    }));

  it("may rebuild both tables, the child first without its key, as the error says", () =>
    within(({ sql, upTo, count }) => {
      upTo(FIRST);
      sql.exec("INSERT INTO board VALUES ('b', 'x'); INSERT INTO card VALUES ('c', 'b')");
      const card = (key) => `CREATE TABLE __new_card (id TEXT PRIMARY KEY, board TEXT ${key});
INSERT INTO __new_card SELECT * FROM card;
DROP TABLE card;
ALTER TABLE __new_card RENAME TO card;`;
      expect(upTo(FIRST, `${card("")}${REBUILD};${card("REFERENCES board(id) ON DELETE CASCADE")}`)).toEqual(["m1"]);
      expect([count("board"), count("card")]).toEqual([1, 1]);
      sql.exec("DELETE FROM board");
      expect(count("card")).toBe(0);
    }));
});

describe("the object's own time", () => {
  const verify = () => ({ userId: OWNER, identity: OWNER, exp: 9e9 });
  const made = (extend) =>
    runInDurableObject(objectOf(fresh(), "kit"), async (_instance, state) => {
      await state.storage.deleteAlarm();
      const object = new (extend(syncObject(kitDefinition, { verify })))(state, env);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return object.run(state);
    });

  it("keeps an alarm that a subclass sets right after a write", async () => {
    const alarm = await made(
      (Base) =>
        class extends Base {
          async run(state) {
            this.write((db) => void db.insert(kitDefinition.schema.items).values({ id: "a", title: "x" }).run());
            void state.storage.setAlarm(Date.now() + 3_600_000);
            await new Promise((resolve) => setTimeout(resolve, 30));
            return (await state.storage.getAlarm()) - Date.now();
          }
        },
    );
    expect(alarm).toBeLessThanOrEqual(3_600_000);
  });

  it("sets one for the pruning when there is none", async () => {
    const alarm = await made(
      (Base) =>
        class extends Base {
          async run(state) {
            this.write((db) => void db.insert(kitDefinition.schema.items).values({ id: "a", title: "x" }).run());
            await new Promise((resolve) => setTimeout(resolve, 30));
            return (await state.storage.getAlarm()) - Date.now();
          }
        },
    );
    expect(alarm).toBeGreaterThan(6 * 86_400_000);
  });
});

describe("the object's name", () => {
  it("is the one in its address, before a request as after it", async () => {
    const names = await runInDurableObject(objectOf(fresh(), "kit"), async (_instance, state) => {
      class Named extends syncObject(kitDefinition, { verify: () => ({ userId: OWNER, identity: OWNER, exp: 9e9 }) }) {
        get called() {
          return this.objectName;
        }
      }
      const start = async () => {
        const object = new Named(state, env);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return object;
      };
      await (await start()).call("token", "team", { method: "list", args: null });
      return (await start()).called;
    });
    expect(names).toBe("team");
  });

  const wokenOver = (more) =>
    runInDurableObject(objectOf(fresh(), "kit"), async (_instance, state) => {
      class Named extends syncObject(kitDefinition, { verify: () => ({ userId: OWNER, identity: OWNER, exp: 9e9 }) }) {
        get called() {
          return this.objectName;
        }
      }
      const start = async () => {
        const object = new Named(state, env);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return object;
      };
      await state.storage.delete("rowtide:name");
      return more({ start, state });
    });

  it("leaves the key `name` to a subclass", () =>
    wokenOver(async ({ start, state }) => {
      const object = await start();
      await object.call("token", "team", { method: "list", args: null });
      await state.storage.put("name", "Ada's holiday plans");
      const woken = await start();
      expect(woken.called).toBe("team");
      await woken.call("token", "team", { method: "list", args: null });
      expect(await state.storage.get("name")).toBe("Ada's holiday plans");
    }));

  it("is found where an earlier release kept it", () =>
    wokenOver(async ({ start, state }) => {
      await state.storage.put("name", "team");
      expect((await start()).called).toBe("team");
    }));
});

describe("what a request may take", () => {
  const large = (size) => ({ method: "list", args: "x".repeat(size) });
  /** A body that doesn't say its length. */
  const streamed = async (name, action, size, seen = {}) => {
    let left = size;
    const body = new ReadableStream({
      pull(controller) {
        if (left <= 0) return controller.close();
        left -= 65_536;
        seen.read = size - left;
        controller.enqueue(new Uint8Array(65_536).fill(32));
      },
    });
    return runInDurableObject(objectOf(name, "kit"), async (object) => {
      const response = await object.fetch(new Request(`${ORIGIN}/live/kit/${name}/${action}`, { method: "POST", headers: await authorization(OWNER), body }));
      return { status: response.status, body: await response.json() };
    });
  };

  it("is 1 MB for a call", async () => {
    const name = fresh();
    expect((await post(`/live/kit/${name}/call`, OWNER, large(1_000_000))).status).toBe(200);
    const refused = await post(`/live/kit/${name}/call`, OWNER, large(1_100_000));
    expect([refused.status, await refused.json()]).toEqual([413, { error: { code: "too_large" } }]);
  });

  it("is 64 KB for a catch-up", async () => {
    expect((await post(`/live/kit/${fresh()}/catch-up`, OWNER, large(70_000))).status).toBe(413);
  });

  it("is counted while it is read when no length was given, and the rest is left", async () => {
    const seen = {};
    expect(await streamed(fresh(), "call", 20 * 1024 * 1024, seen)).toEqual({ status: 413, body: { error: { code: "too_large" } } });
    expect(seen.read).toBeLessThan(2 * 1024 * 1024);
    expect((await streamed(fresh(), "catch-up", 131_072)).status).toBe(413);
  });

  it("wakes no object when it is too large", async () => {
    const { default: worker } = await import("./worker.mjs");
    const reached = vi.fn();
    const KIT = { idFromName: (name) => name, get: () => ({ fetch: reached }) };
    const request = new Request(`${ORIGIN}/live/kit/a/call`, { method: "POST", headers: await authorization(OWNER), body: JSON.stringify(large(1_100_000)) });
    request.headers.set("content-length", "1100000");
    expect((await worker.fetch(request, { ...env, KIT }, {})).status).toBe(413);
    expect(reached).not.toHaveBeenCalled();
  });

  it("is the same on a socket, where only the large write is refused", async () => {
    const socket = await openSocket(fresh(), OWNER, "kit");
    socket.send({ t: "mut", id: "big", method: "add", args: { id: "a", title: "x".repeat(1_100_000) }, now: Date.now() });
    expect((await socket.next("error", "big")).error).toEqual({ code: "too_large" });
    socket.send({ t: "mut", id: "small", method: "add", args: { id: "a", title: "x" }, now: Date.now() });
    expect(await socket.next("mutResult", "small")).toMatchObject({ value: null });
    socket.close();
  });

  it("is what the host says", () =>
    runInDurableObject(objectOf(fresh(), "kit"), async (_instance, state) => {
      const object = new (syncObject(kitDefinition, { verify: () => ({ userId: OWNER, identity: OWNER, exp: 9e9 }), maxCallBytes: 2_000_000 }))(state, env);
      const status = async (size) => (await object.fetch(new Request(`${ORIGIN}/live/kit/a/call`, { method: "POST", headers: { authorization: "Bearer x" }, body: JSON.stringify(large(size)) }))).status;
      expect([await status(1_500_000), await status(2_100_000)]).toEqual([200, 413]);
    }));
});

it("a query's answer names the tables it read", async () => {
  expect(await ask(fresh(), OWNER, "list")).toMatchObject({ ok: true, value: [], tables: ["items"] });
});
