import { eq } from "drizzle-orm";
import { deviceRunner } from "../../src/drizzle/device.ts";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { appNames, workerRole } from "../../src/drizzle/browser/names.ts";
import { hubApp } from "../../src/drizzle/browser/hub.ts";
import { signedTokens } from "../../src/drizzle/cloudflare/signed-tokens.ts";
import { routeOf } from "../../src/drizzle/cloudflare/routes.ts";
import {
  all, defineObject, flag, integer, isExpired, methodOf, notSent, oneOf, optional, parseArgs, readJwt, Refusal, refusalText, schemaVersionOf, socketProtocols, text, tokenOf, wireError,
} from "../../src/drizzle/index.ts";

/** The kit's parts that need no Durable Object and no browser (src/drizzle). */

const refusal = (run) => {
  try {
    run();
  } catch (error) {
    return error instanceof Refusal ? `${error.code}: ${error.message}` : `threw ${error}`;
  }
  return null;
};

it("an async method fails in the replica, and writes nothing later", async () => {
  const notes = sqliteTable("notes", { id: textColumn("id").primaryKey() });
  const late = vi.fn();
  const definition = defineObject({
    kind: "late",
    schema: { notes },
    migrations: [],
    roles: ["member"],
    roleOf: () => "member",
    visibility: { notes: { member: all } },
    methods: ({ mutation }) => ({
      add: mutation({
        instant: true,
        async run({ db }) {
          await Promise.resolve();
          try {
            db.insert(notes).values({ id: "a" }).run();
          } catch (error) {
            late(error.message);
          }
        },
      }),
    }),
  });
  const exec = vi.fn();
  const input = { objectName: "x", role: "member", caller: { userId: "ada", identity: "ada" }, method: "add", args: null, now: 0 };
  // Not run here: the server, which it is sent to, refuses it and reports why.
  expect(deviceRunner(definition).write({ sql: { exec }, transactionSync: (run) => run() }, input)).toEqual({ local: false, reason: "unavailable" });
  await new Promise((resolve) => setTimeout(resolve));
  expect(late).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("can't be async"));
  expect(exec).not.toHaveBeenCalled();
});

describe("arguments", () => {
  it("pass or are refused by name", () => {
    const shape = { id: text(4, /^[a-z]+$/g), count: integer(1, 3), on: flag, kind: oneOf("a", "b"), note: optional(text(3)) };
    const good = { id: "ab", count: 2, on: false, kind: "b" };
    expect(parseArgs(shape, good)).toEqual(good);
    // A pattern with a memory (`g`) answers the same twice.
    expect(parseArgs(shape, { ...good, note: "x", extra: 1 })).toEqual({ ...good, note: "x" });
    expect(parseArgs(shape, { ...good, note: null })).toEqual(good);
    for (const [bad, said] of [
      [{ id: "AB" }, "id isn't in the right form"],
      [{ id: "abcde" }, "id must be text of 1 to 4 characters"],
      [{ count: 1.5 }, "count must be a whole number from 1 to 3"],
      [{ count: "2" }, "count must be a whole number from 1 to 3"],
      [{ on: 1 }, "on must be true or false"],
      [{ kind: "c" }, "kind must be one of a, b"],
      [{ note: "long" }, "note must be text of 1 to 3 characters"],
    ])
      expect(refusal(() => parseArgs(shape, { ...good, ...bad }))).toBe(`invalid_args: ${said}`);
  });

  it("come from the call, not from what every object has", () => {
    expect(refusal(() => parseArgs({ toString: text() }, {}))).toContain("toString must be text");
    for (const args of [null, "x", 1, []]) expect(refusal(() => parseArgs({}, args))).toBe("invalid_args: arguments must be an object");
  });

  it("hold no half characters, however deep, so that the object and a replica store the same", () => {
    const half = "\ud83d";
    const given = { note: `a${half}`, more: [{ [`k${half}`]: half, fine: "😀", n: 1, no: null }] };
    const got = { note: "a\ufffd", more: [{ "k\ufffd": "\ufffd", fine: "😀", n: 1, no: null }] };
    const any = { check: (value) => value };
    expect(parseArgs({ note: text(), more: any }, given)).toEqual(got);
    expect(parseArgs({ "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } }, given)).toEqual(got);
    expect(given.note).toBe(`a${half}`);
    // A key that would be a setter stays a key.
    const odd = parseArgs({ more: any }, JSON.parse('{"more":{"__proto__":{"x":1}}}')).more;
    expect([Object.keys(odd), odd.x]).toEqual([["__proto__"], undefined]);
  });

  it("may be described by a schema library", () => {
    const standard = (validate) => ({ "~standard": { version: 1, vendor: "test", validate } });
    expect(parseArgs(standard((value) => ({ value: { doubled: value.n * 2 } })), { n: 2 })).toEqual({ doubled: 4 });
    expect(refusal(() => parseArgs(standard(() => ({ issues: [{ message: "no good" }] })), {}))).toBe("invalid_args: no good");
    expect(refusal(() => parseArgs(standard(async () => ({ value: 1 })), {}))).toContain("checked without waiting");
  });
});

describe("defineObject", () => {
  const notes = sqliteTable("notes", { id: textColumn("id").primaryKey(), owner: textColumn("owner") });
  const input = (given = {}) => ({
    kind: "notes",
    schema: { notes },
    migrations: [{ tag: "0000", sql: "CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT)" }],
    roles: ["reader", "own"],
    roleOf: () => "reader",
    visibility: { notes: { reader: all, own: (caller) => eq(notes.owner, caller.userId) } },
    methods: ({ query, mutation }) => ({ list: query(() => []), add: mutation({ instant: true, args: { id: text(3) }, run: () => undefined }) }),
    ...given,
  });

  it("makes one rule per table from the short forms", () => {
    const definition = defineObject(input());
    const rule = definition.sync.tables.get("notes");
    expect([...rule.roles.keys()]).toEqual(["reader", "own"]);
    expect(rule.roles.get("reader").rows).toBe(all);
    expect(definition.methods.add).toMatchObject({ type: "mutation", instant: true });
    expect(definition.methods.add.run({}, { id: "a" })).toBeNull();
    expect(definition.migrations).toEqual({ journal: { entries: [{ idx: 0, tag: "0000" }] }, migrations: { m0000: expect.stringContaining("CREATE TABLE") } });
  });

  it("refuses what it can't keep: a kind that is no address, a table it doesn't know, one left out", () => {
    for (const kind of ["", "Notes", "a/b", "1a", "a".repeat(42)]) expect(() => defineObject(input({ kind }))).toThrow("part of its address");
    expect(() => defineObject(input({ visibility: { other: { reader: all } } }))).toThrow("visibility.other isn't a table");
    expect(() => defineObject(input({ visibility: {} }))).toThrow(/notes/);
    expect(() => defineObject(input({ visibility: { notes: notSent("kept") } }))).not.toThrow();
  });

  it("has another schema version for other columns, and the same for another condition", () => {
    const version = (reader) => schemaVersionOf(defineObject(input({ visibility: { notes: { reader } } })));
    expect(version({ rows: all, columns: ["id"] })).not.toBe(version(all));
    expect(version(() => eq(notes.owner, "x"))).toBe(version(() => eq(notes.owner, "y")));
  });

  it("finds a method by its own name only", () => {
    const definition = defineObject(input());
    expect(methodOf(definition, "list").type).toBe("query");
    for (const name of ["toString", "__proto__", "constructor", "none"]) expect(methodOf(definition, name)).toBeUndefined();
  });
});

describe("refusals", () => {
  it("keep their code and words, and tell nothing of any other failure", () => {
    expect(wireError(new Refusal("forbidden", "Not yours."))).toEqual({ code: "forbidden", data: "Not yours." });
    expect(wireError(new Refusal("not_found"))).toEqual({ code: "not_found" });
    expect(wireError(new Error("SELECT secret"))).toEqual({ code: "internal" });
    expect(refusalText({ code: "forbidden", data: "Not yours." })).toBe("Not yours.");
    expect(refusalText({ code: "unavailable" })).toContain("can't be reached");
    expect(refusalText({ code: "bad_message" })).toBe("bad message");
  });
});

describe("signed tokens", () => {
  const SECRET = "a-secret-for-tests";
  const NOW = Date.UTC(2030, 0, 1);
  const tokens = signedTokens(SECRET, { seconds: 60 });
  const base64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

  it("name the person until they run out", async () => {
    const token = await tokens.issue("ann-ø", NOW);
    expect(await tokens.verify(token, NOW)).toEqual({ userId: "ann-ø", identity: "ann-ø", exp: NOW / 1000 + 60 });
    await expect(tokens.verify(token, NOW + 60_000)).rejects.toMatchObject({ code: "token_expired" });
    expect(readJwt(token)).toEqual(await tokens.verify(token, NOW));
  });

  it("are refused when changed, signed by another, or under another algorithm", async () => {
    const token = await tokens.issue("ann", NOW);
    const [header, , signature] = token.split(".");
    const claims = base64({ sub: "bob", exp: NOW / 1000 + 60 });
    const none = base64({ alg: "none" });
    for (const forged of [
      `${header}.${claims}.${signature}`,
      `${none}.${claims}.`,
      `${none}.${token.split(".")[1]}.${signature}`,
      await signedTokens("another-secret-here").issue("ann", NOW),
      `${token}.more`,
      `${token}x!`,
      "",
      "a.b.c",
    ])
      expect(await tokens.verify(forged, NOW)).toBeNull();
  });

  it("need a secret worth the name and a person", async () => {
    for (const secret of [undefined, "", "short"]) expect(() => signedTokens(secret)).toThrow("at least 16 characters");
    await expect(tokens.issue("")).rejects.toThrow("needs a user ID");
  });
});

describe("a request's token", () => {
  const headers = (init) => new Headers(init);
  it("comes from the subprotocols or the header", () => {
    for (const token of ["a.b.c", "with space/()=,é"]) expect(tokenOf(headers({ "sec-websocket-protocol": socketProtocols(token).join(", ") }))).toBe(token);
    expect(tokenOf(headers({ authorization: "Bearer a.b" }))).toBe("a.b");
    for (const none of [{}, { authorization: "Basic x" }, { authorization: "Bearer " }, { "sec-websocket-protocol": "rowtide.v1, token.%" }]) expect(tokenOf(headers(none))).toBeNull();
  });
  it("is unread when it is no JWT, or names no one", () => {
    const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
    for (const token of ["", "a", "a.b.c", jwt(null), jwt([]), jwt({ sub: "", exp: 1 }), jwt({ sub: "a" }), jwt({ sub: 1, exp: 1 })]) expect(readJwt(token)).toBeNull();
    expect(isExpired({ userId: "a", identity: "a", exp: 10 }, 10_000)).toBe(true);
    expect(isExpired({ userId: "a", identity: "a", exp: 10 }, 9_999)).toBe(false);
  });
});

describe("addresses", () => {
  it("name an object and what is asked of it", () => {
    expect(routeOf("/live/notes/a%20b")).toEqual({ kind: "notes", name: "a b", action: "socket", path: "/live/notes/a%20b" });
    for (const action of ["snapshot", "catch-up", "call"]) expect(routeOf(`/live/notes/a/${action}`).action).toBe(action);
    for (const path of ["/", "/live", "/live/", "/live/notes", "/live/notes/", "/live/notes/a/", "/live/notes/a/else", "/live/notes/a/call/x", "/x/live/notes/a", "/live/notes/%"]) expect(routeOf(path)).toBeNull();
  });
});

describe("an application's names", () => {
  it("are its own, and say what a worker is", () => {
    const [one, two] = [appNames("one"), appNames("two")];
    const texts = (names) => Object.values(names).filter((value) => typeof value === "string");
    expect(texts(one).filter((name) => texts(two).includes(name))).toEqual([]);
    expect(workerRole(one.sharedWorker)).toEqual({ role: "hub", app: "one" });
    expect(workerRole(one.sqliteWorker)).toEqual({ role: "replicas", app: "one" });
    for (const name of ["", "other", "rowtide:hub:", "rowtide:else:one"]) expect(workerRole(name)).toBeNull();
    for (const app of ["", "One", "a b", "a/b"]) expect(() => appNames(app)).toThrow("lowercase");
  });
});

describe("the hub's app", () => {
  it("runs methods as the person whose tab it is, never as another", () => {
    const readToken = vi.fn((token) => ({ userId: token, identity: `${token}!`, exp: 2 }));
    const app = hubApp(appNames("one"), { readToken });
    expect(app.callerOf("ann", "ann")).toEqual({ userId: "ann", identity: "ann!", exp: 2 });
    expect(app.callerOf("bob", "ann")).toBeNull();
    expect(app.wire.expiryOf("ann")).toBe(2_000);
    expect(app.tokenFacts("ann").person).toBe("ann");
  });
});
