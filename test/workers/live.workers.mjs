import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TOKEN_PROTOCOL_PREFIX, SOCKET_PROTOCOL } from "../../examples/shared/protocol";
import worker from "../live/worker.mjs";

/** The deployed test Worker (test/live): who gets in, and that its cap holds. */

const KEY = "live-key";
const bindings = (more = {}) => ({ LIVE: env.LIVE, LIVE_KEY: KEY, TOKEN_SECRET: env.TOKEN_SECRET, ...more });
const ask = (path, init = {}, more) => worker.fetch(new Request(`https://live.test${path}`, init), bindings(more));
const control = async (name, op, body = {}) => (await ask(`/control/${name}/${op}`, { method: "POST", headers: { "x-live-key": KEY }, body: JSON.stringify(body) })).json();
const signIn = async (user) => (await (await ask("/api/login", { method: "POST", headers: { "x-live-key": KEY }, body: JSON.stringify({ user }) })).json()).token;
const call = async (name, token, method, args) =>
  (await ask(`/api/live/${name}/call`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ method, args }) })).json();

describe("the deployed test Worker", () => {
  it("answers nothing without its secrets, and signs nobody in without the key", async () => {
    expect((await ask("/api/login", { method: "POST" }, { LIVE_KEY: undefined })).status).toBe(503);
    expect((await ask("/api/login", { method: "POST" }, { TOKEN_SECRET: "" })).status).toBe(503);
    expect((await ask("/api/login", { method: "POST", headers: { "x-live-key": "guess" }, body: '{"user":"editor-1"}' })).status).toBe(403);
    expect((await ask("/control/one/stats", { method: "POST" })).status).toBe(403);
  });

  it("reaches no object for a stranger, or under another name", async () => {
    const reached = [];
    const LIVE = { idFromName: (name) => name, get: (name) => reached.push(name) };
    for (const headers of [{}, { authorization: "Bearer made.up" }, { upgrade: "websocket", "sec-websocket-protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}made.up` }])
      for (const path of ["/live/live/one", "/live/live/one/snapshot"]) expect((await ask(path, { headers }, { LIVE })).status).toBe(401);
    const authorization = `Bearer ${await signIn("editor-1")}`;
    expect((await ask("/live/live/three/snapshot", { headers: { authorization } }, { LIVE })).status).toBe(404);
    expect(reached).toEqual([]);
  });

  it("counts what it writes and refuses everything past its cap", async () => {
    const token = await signIn("editor-1");
    const before = await control("one", "stats");
    expect(await call("one", token, "rows.fill", { from: 0, count: 100, size: 10 })).toMatchObject({ ok: true });
    const after = await control("one", "stats");
    // The rows and their log entries, at the least.
    expect(after.written - before.written).toBeGreaterThanOrEqual(200);
    const object = env.LIVE.get(env.LIVE.idFromName("two"));
    await control("two", "stats");
    await runInDurableObject(object, async (instance) => {
      const { limits } = await instance.stats();
      limits.written = 500;
    });
    let last;
    for (let from = 0; from < 1_000; from += 100) last = await call("two", token, "rows.fill", { from, count: 100, size: 10 });
    expect(last).toEqual({ error: { code: "forbidden", data: "Today's cap is used up." } });
    const { written } = await control("two", "stats");
    // One write may end past it.
    expect(written).toBeGreaterThanOrEqual(500);
    expect(written).toBeLessThan(1_500);
    expect((await ask("/live/live/two/snapshot", { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
  });
});
