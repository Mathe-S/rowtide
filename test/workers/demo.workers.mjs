import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_CARDS } from "../../examples/demo/board";
import { refusedTitle } from "../../examples/demo/filter";
import demo, { Board, isBoard, makeName } from "../../examples/demo/worker";
import { SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../../src/drizzle/index.ts";
import { TestSocket, tokenFor } from "./support.mjs";

/** The public demo's limits (examples/demo): what anyone who finds it can't do. */

const ORIGIN = "https://demo.test";
const yes = { limit: async () => ({ success: true }) };
const no = { limit: async () => ({ success: false }) };
const bindings = { ...env, REQUESTS: yes, NEW_BOARDS: yes };
const ask = (path, init = {}, given = bindings) => demo.fetch(new Request(ORIGIN + path, init), given, {});
const call = async (name, body, user = "visitor-1") => {
  const response = await ask(`/live/board/${name}/call`, { method: "POST", headers: { authorization: `Bearer ${await tokenFor(user)}` }, body: JSON.stringify(body) });
  return { status: response.status, ...(await response.json()) };
};
const add = (name, title, id = crypto.randomUUID()) => call(name, { method: "add", args: { id, title, column: "todo" } });
const socket = async (name) =>
  ask(`/live/board/${name}`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${await tokenFor("visitor-1")}` } });
const stubOf = (name) => env.BOARD.get(env.BOARD.idFromName(name));

describe("a title", () => {
  it.each(["Paint the fence", "Årsmøde: 14 personer", "3 of 5 (50%)", "Don't panic!", "Meet at 10.30, room 4", "Scunthorpe", "Class assignment", "24/12/2026", "Q&A"])("may be %s", (title) => {
    expect(refusedTitle(title)).toBeNull();
  });
  it.each([
    ["see example.com", "links"],
    ["http://x", "links"],
    ["www example", "links"],
    ["a@b", "everyday"],
    ["call 12 34 56 78", "numbers"],
    ["+45 (12) 345-678", "numbers"],
    ["hidden\u200bmark", "everyday"],
    ["рaint", "everyday"],
    ["\u202egnol", "everyday"],
    ["🙂", "everyday"],
    ["buy SPAM", "word"],
    ["buy sp4m", "word"],
    ["s.p.a.m", "word"],
    ["s p a m", "word"],
    ["spám", "word"],
  ])("isn't %s", (title, why) => {
    expect(refusedTitle(title)).toContain(why);
  });
});

describe("a board", () => {
  it("is reached only under a name the demo made, and until it ends", async () => {
    const now = Date.now();
    const name = await makeName(env, now);
    const day = 24 * 3_600_000;
    expect([await isBoard(env, name, now), await isBoard(env, name, now + day - 60_000), await isBoard(env, name, now + day + 60_000)]).toEqual([true, true, false]);
    const [end, random, signature] = name.split("-");
    const later = (parseInt(end, 16) + 9_999).toString(16);
    for (const forged of ["", "board", `${later}-${random}-${signature}`, `${end}-${random.replace(/./, (digit) => (digit === "0" ? "1" : "0"))}-${signature}`, `${end}-${random}`, `${name}0`, ` ${name}`]) {
      expect(await isBoard(env, forged, now)).toBe(false);
      if (forged) expect((await ask(`/live/board/${encodeURIComponent(forged)}/snapshot`, { headers: { authorization: `Bearer ${await tokenFor("v")}` } })).status).toBeGreaterThanOrEqual(403);
    }
  });

  it("starts with its cards, refuses a title and holds only so many", async () => {
    const name = await makeName(env);
    expect((await call(name, { method: "list" })).value).toHaveLength(5);
    expect(await add(name, "see example.com")).toMatchObject({ status: 400, error: { code: "invalid_args" } });
    for (let held = 5; held < MAX_CARDS; held++) expect((await add(name, `Card ${held}`)).ok).toBe(true);
    expect(await add(name, "One more")).toMatchObject({ status: 409, error: { code: "conflict" } });
    expect((await call(name, { method: "list" })).value).toHaveLength(MAX_CARDS);
  });

  it("takes so many writes and no more", async () => {
    const name = await makeName(env);
    const id = crypto.randomUUID();
    expect((await add(name, "Mine", id)).ok).toBe(true);
    await runInDurableObject(stubOf(name), (_instance, state) => void state.storage.sql.exec("UPDATE usage SET writes = 499"));
    expect((await call(name, { method: "change", args: { id, title: "Last", column: "done" } })).ok).toBe(true);
    expect(await call(name, { method: "remove", args: { id } })).toMatchObject({ status: 403, error: { data: expect.stringContaining("500 changes") } });
  });

  it("writes no more rows for a change than its README counts with", async () => {
    const name = await makeName(env);
    await call(name, { method: "list" });
    const written = await runInDurableObject(stubOf(name), async (_instance, state) => {
      const exec = state.storage.sql.exec.bind(state.storage.sql);
      const cursors = [];
      state.storage.sql.exec = (...args) => (cursors.push(exec(...args)), cursors.at(-1));
      const board = new Board(state, env);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const count = async (method, args) => {
        cursors.length = 0;
        const answer = await board.call(await tokenFor("visitor-1"), name, { method, args, mutationId: crypto.randomUUID() });
        expect(answer.ok).toBe(true);
        return cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
      };
      const id = crypto.randomUUID();
      const taken = [await count("add", { id, title: "a", column: "todo" }), await count("change", { id, title: "b", column: "done" }), await count("remove", { id })];
      cursors.length = 0;
      await board.call(await tokenFor("visitor-1"), name, { method: "add", args: { id, title: "see example.com", column: "todo" } });
      expect(cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0)).toBeLessThanOrEqual(2);
      return taken;
    });
    expect(Math.max(...written), String(written)).toBeLessThanOrEqual(8);
    expect(Math.min(...written), String(written)).toBeGreaterThan(3);
  });

  it("takes twenty connections, and drops one that floods it", async () => {
    const name = await makeName(env);
    const open = [];
    for (let at = 0; at < 20; at++) {
      const { webSocket } = await socket(name);
      open.push(new TestSocket(webSocket));
    }
    expect((await socket(name)).status).toBe(429);
    for (let at = 0; at < 60; at++) open[0].ws.send('{"t":"nothing"}');
    open[1].ws.send(JSON.stringify({ t: "nothing", text: "x".repeat(20_000) }));
    await expect.poll(() => [open[0].closed?.code, open[1].closed?.code]).toEqual([1008, 1008]);
    expect(open[2].closed).toBeNull();
    for (const each of open) each.close();
  });

  it("answers so many requests and messages, also over a sleep", async () => {
    const name = await makeName(env);
    await call(name, { method: "list" });
    await runInDurableObject(stubOf(name), (_instance, state) => state.storage.kv.put("asked", 1_999));
    const statuses = await runInDurableObject(stubOf(name), async (_instance, state) => {
      const woken = new Board(state, env);
      const get = async () => (await woken.fetch(new Request(`${ORIGIN}/live/board/${name}/snapshot`, { headers: { authorization: `Bearer ${await tokenFor("v")}` } }))).status;
      return [await get(), await get(), state.storage.kv.get("asked")];
    });
    expect(statuses).toEqual([200, 429, 2_000]);
  });

  it("is deleted when it ends", async () => {
    const name = await makeName(env);
    await add(name, "Soon gone");
    const { webSocket } = await socket(name);
    const connected = new TestSocket(webSocket);
    expect(await runDurableObjectAlarm(stubOf(name))).toBe(true);
    await expect.poll(() => connected.closed?.code).toBe(1001);
    expect(await runInDurableObject(stubOf(name), (_instance, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray())).toEqual([]);
    expect(await runInDurableObject(stubOf(name), (_instance, state) => state.storage.getAlarm())).toBeNull();
  });
});

describe("the Worker", () => {
  it("makes so many boards a day, and stops an address that asks too much", async () => {
    const made = [];
    for (let at = 0; at < 3; at++) made.push((await ask("/api/boards", { method: "POST" })).status);
    expect(made).toEqual([200, 200, 429]);
    expect((await ask("/api/boards", { method: "POST" }, { ...bindings, NEW_BOARDS: no })).status).toBe(429);
    for (const path of ["/api/session", "/live/board/x"]) expect((await ask(path, { method: "POST" }, { ...bindings, REQUESTS: no })).status).toBe(429);
  });

  it("answers no one without its secret", async () => {
    for (const path of ["/api/session", "/api/boards"]) expect((await ask(path, { method: "POST" }, { ...bindings, TOKEN_SECRET: undefined })).status).toBe(503);
  });

  it("counts an IPv6 network as one address", async () => {
    const keys = [];
    const REQUESTS = { limit: async ({ key }) => (keys.push(key), { success: true }) };
    for (const address of ["2001:db8:1:2:3::4", "2001:db8:1:2:ffff::1", "2001:db8::1", "2001:db8::2:0:0:9", "192.0.2.7"]) await ask("/api/x", { headers: { "cf-connecting-ip": address } }, { ...bindings, REQUESTS });
    expect(keys).toEqual(["2001:db8:1:2", "2001:db8:1:2", "2001:db8:0:0", "2001:db8:0:0", "192.0.2.7"]);
  });

  it("knows a visitor by a cookie only it can make", async () => {
    const first = await ask("/api/session", { method: "POST" });
    const { person } = await first.json();
    const cookie = first.headers.get("set-cookie");
    expect(cookie).toMatch(/; HttpOnly; SameSite=Lax; Secure$/);
    const visit = async (value) => (await (await ask("/api/session", { method: "POST", headers: { cookie: value } })).json()).person;
    expect(await visit(cookie.split(";")[0])).toBe(person);
    // A sync token is no cookie, and a changed one is a new visitor.
    expect(await visit(`visitor=${await tokenFor(person)}`)).not.toBe(person);
    expect(await visit(`${cookie.split(";")[0]}x`)).not.toBe(person);
  });
});
