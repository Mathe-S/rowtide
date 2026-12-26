import { env, runInDurableObject } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { signedTokens, syncObject } from "../../src/drizzle/cloudflare/index.ts";
import { all, defineObject, notSent, text } from "../../src/drizzle/index.ts";
import { label, objectOf, tokenFor } from "./support.mjs";

/** What the kit's object lets happen in a write's transaction, and which tables it says were written. */

const verify = (token, given) => signedTokens(given.TOKEN_SECRET).verify(token);
let made = 0;

const lists = sqliteTable("lists", { id: textColumn("id").primaryKey() });
const lines = sqliteTable("lines", { id: textColumn("id").primaryKey(), listId: textColumn("list_id") });
const members = sqliteTable("members", { userId: textColumn("user_id").primaryKey() });
const MIGRATIONS = [
  { tag: "0", sql: "CREATE TABLE lists (id TEXT PRIMARY KEY NOT NULL)" },
  { tag: "1", sql: "CREATE TABLE lines (id TEXT PRIMARY KEY NOT NULL, list_id TEXT REFERENCES lists(id) ON DELETE CASCADE)" },
  { tag: "2", sql: "CREATE TABLE members (user_id TEXT PRIMARY KEY NOT NULL)" },
];
const definition = (more = {}) =>
  defineObject({
    kind: "plain",
    schema: { lists, lines, members },
    migrations: MIGRATIONS,
    roles: ["member"],
    roleOf: () => "member",
    visibility: { lists: { member: all }, lines: notSent("counted by the server"), members: { member: all } },
    methods: ({ query, mutation }) => ({
      count: query(({ db }) => db.select().from(lines).all().length),
      join: mutation(({ db, caller }) => void db.insert(members).values({ userId: caller.userId }).run()),
      add: mutation({ args: { id: text(50) }, run: ({ db }, { id }) => void (db.insert(lists).values({ id }).run(), db.insert(lines).values({ id, listId: id }).run()) }),
      drop: mutation({ args: { id: text(50) }, run: ({ db }, { id }) => void db.delete(lists).where(sql`id = ${id}`).run() }),
    }),
    ...more,
  });

/** An object of this class over a fresh Durable Object's storage, with sockets made by hand. */
const within = (Class, run) => {
  const name = `transaction-${++made}`;
  return runInDurableObject(objectOf(name, "plain"), async (_instance, state) => {
    for (const { name: table } of state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'").toArray()) state.storage.sql.exec(`DROP TABLE IF EXISTS "${table}"`);
    const sockets = [];
    // The object's own state, but for the sockets, which are the test's.
    state.getWebSockets = (tag) => sockets.filter((ws) => tag === undefined || ws.tag === tag);
    const object = new Class(state, env);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const connect = (user) => {
      let attachment = { socketId: `s${sockets.length}`, caller: { userId: user, identity: user, exp: Date.now() / 1000 + 600 }, path: `/live/plain/${name}` };
      const ws = { tag: attachment.socketId, readyState: 1, sent: [], send: (said) => void ws.sent.push(JSON.parse(said)), close: () => undefined, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next) => void (attachment = structuredClone(next)) };
      sockets.push(ws);
      return ws;
    };
    const say = (ws, message) => object.webSocketMessage(ws, JSON.stringify(message));
    const ask = async (user, method, args = null) => object.call(await tokenFor(user), name, { method, args, mutationId: crypto.randomUUID() });
    return run({ object, state, connect, say, ask, name });
  });
};
const syncAs = (kind, version) => ({ t: "sync", protocol: 2, schema: label("member", kind), version, n: 1 });

const reports = () => {
  const heard = [];
  return { heard, report: (error) => void heard.push(error.message) };
};
const idsIn = (state, table) => state.storage.sql.exec(`SELECT id FROM ${table}`).toArray().map(({ id }) => id);

describe("a promise in a transaction", () => {
  it("from the guard fails the write, and says what to do", async () => {
    const { heard, report } = reports();
    const Guarded = syncObject(definition(), {
      verify,
      async guard() {
        await Promise.resolve();
        throw new Error("refused, and nobody heard");
      },
      report,
    });
    await within(Guarded, async ({ ask, state }) => {
      expect(await ask("ada", "add", { id: "a" })).toMatchObject({ ok: false, error: { code: "internal" } });
      expect(idsIn(state, "lists")).toEqual([]);
      expect(heard).toEqual([expect.stringMatching(/^guard answered a promise.*Take out `async`/)]);
    });
  });

  it("from a method fails the call, and what is left of it writes nothing", async () => {
    const { heard, report } = reports();
    const late = vi.fn();
    const kind = definition({
      methods: ({ query, mutation }) => ({
        slow: mutation(async ({ db }) => {
          db.insert(lists).values({ id: "before" }).run();
          await Promise.resolve();
          try {
            db.insert(lists).values({ id: "after" }).run();
          } catch (error) {
            late(error.message);
          }
        }),
        unfinished: query(({ db }) => db.select().from(lists)),
      }),
    });
    await within(syncObject(kind, { verify, report }), async ({ ask, state }) => {
      expect((await ask("ada", "slow")).ok).toBe(false);
      expect((await ask("ada", "unfinished")).ok).toBe(false);
      expect(idsIn(state, "lists")).toEqual([]);
      expect(late).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("lists written after the transaction was over"));
      expect(heard).toEqual([expect.stringContaining("slow answered a promise"), expect.stringContaining("unfinished answered a promise")]);
    });
  });

  it("from the server's own write throws, and commits nothing", async () => {
    class Late extends syncObject(definition(), { verify }) {
      late() {
        return this.write(async (db) => {
          db.insert(lists).values({ id: "before" }).run();
          await Promise.resolve();
          db.insert(lists).values({ id: "after" }).run();
        });
      }
    }
    await within(Late, async ({ object, state }) => {
      expect(() => object.late()).toThrow("The function given to `write` answered a promise");
      await new Promise((resolve) => setTimeout(resolve));
      expect(idsIn(state, "lists")).toEqual([]);
    });
  });
});

describe("the tables a write names", () => {
  /** Ada's open replica, and which tables a write of hers says it changed. */
  const changedBy = (kind, method, first = "add") =>
    within(syncObject(kind, { verify }), async ({ object, connect, say, ask }) => {
      expect((await ask("ada", first, { id: "a" })).ok).toBe(true);
      const ws = connect("ada");
      await say(ws, syncAs(kind, JSON.parse((await object.snapshot(await tokenFor("ada"), "x")).body).version));
      ws.sent.length = 0;
      expect((await ask("ada", method, { id: "a" })).ok).toBe(true);
      return ws.sent.flatMap(({ changed }) => changed ?? []);
    });

  it("have those a cascade reached, with a change log or without", async () => {
    expect(await changedBy(definition(), "drop")).toEqual(["lines", "lists"]);
    expect(await changedBy(definition({ visibility: { lists: { member: all }, lines: { member: all }, members: { member: all } } }), "drop")).toEqual(["lines", "lists"]);
  });

  it("have one that a trigger wrote, though it has no change log", async () => {
    const trigger = { tag: "3", sql: "CREATE TRIGGER counted AFTER INSERT ON members BEGIN INSERT INTO lines (id) VALUES (NEW.user_id); END" };
    expect(await changedBy(definition({ migrations: [...MIGRATIONS, trigger] }), "join")).toEqual(["lines", "members"]);
  });

  it("have no other", async () => {
    expect(await changedBy(definition(), "join")).toEqual(["members"]);
  });
});

describe("a roleOf that writes", () => {
  it("is refused, and says where the write belongs", async () => {
    const { heard, report } = reports();
    const kind = definition({
      roleOf({ db, caller }) {
        db.insert(members).values({ userId: caller.userId }).onConflictDoNothing().run();
        return "member";
      },
    });
    await within(syncObject(kind, { verify, report }), async ({ object, state, ask }) => {
      expect(await object.snapshot(await tokenFor("bob"), "x")).toEqual({ ok: false, error: { code: "internal" } });
      expect((await ask("bob", "add", { id: "a" })).ok).toBe(false);
      expect(state.storage.sql.exec("SELECT user_id FROM members").toArray()).toEqual([]);
      expect(heard[0]).toContain("roleOf writes members, but it only reads");
    });
  });
});
