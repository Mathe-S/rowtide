import { SELF } from "cloudflare:test";
import { SYNC_PROTOCOL } from "@rowtide/sync/core";
import { beforeEach, describe, expect, it } from "vitest";
import { EDITOR, label, lifeOf, OTHER, READER, testObject, tokenFor, versionOf } from "./support.mjs";

/**
 * A returning replica's catch-up over HTTP: the examples' route
 * `POST /live/<kind>/<name>/catch-up` and `SocketSync.catchUp`, the
 * messages a socket's `sync` would get, as one request, keeping nothing.
 */

const object = testObject("sync-catch-up");

const post = async (token, sent, method = "POST") => {
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const init = { method, headers };
  if (method === "POST") init.body = typeof sent === "string" ? sent : JSON.stringify(sent);
  return SELF.fetch(`https://rowtide.test/live/cards/${object.name}/catch-up`, init);
};

const catchUp = async (userId, sync) => {
  const response = await post(await tokenFor(userId), { t: "sync", protocol: sync.protocol ?? SYNC_PROTOCOL, schema: sync.schema, version: sync.version, n: 1, life: await lifeOf(object.name) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
};

describe("an object's catch-up over HTTP", () => {
  beforeEach(async () => {
    object.next();
    await object.setMember(EDITOR, "editor");
    await object.setMember(READER, "reader");
    await object.setMember(OTHER, "reader");
    await object.mutate("cards.add", { id: "a", body: "dog", owner: READER, tags: ["pet"] });
    await object.mutate("cards.add", { id: "c", body: "house", owner: OTHER, tags: ["home"] });
  });

  it("brings a current replica one empty delta at the object's version", async () => {
    const version = await object.version();
    const sent = await catchUp(READER, { schema: label("reader"), version });
    expect(sent[0]).toEqual({ t: "delta", from: version, to: version, tables: [], applied: [] });
    expect(sent.every((message) => message.t === "delta" || message.t === "visible")).toBe(true);
  });

  it("brings a replica behind the changes since its version, filtered for the person", async () => {
    const before = await object.version();
    await object.mutate("cards.add", { id: "d", body: "car", owner: READER });
    await object.mutate("cards.add", { id: "e", body: "boat", owner: OTHER });
    const sent = await catchUp(READER, { schema: label("reader"), version: before });
    const deltas = sent.filter((message) => message.t === "delta");
    expect(deltas.at(0)).toMatchObject({ from: before });
    expect(deltas.at(-1)).toMatchObject({ to: await object.version() });
    const cardIds = deltas.flatMap((delta) => delta.tables.filter((table) => table.table === "cards").flatMap((table) => table.upsert.ids));
    // Their own new card; never the other reader's.
    expect(cardIds).toEqual(["d"]);
  });

  it("names the snapshot for no replica or another label, at the object's socket path", async () => {
    for (const sync of [
      { schema: label("reader"), version: null },
      { schema: label("editor"), version: 1 },
      { schema: label("reader"), version: (await versionOf(object.name)) + 1 },
    ]) {
      expect(await catchUp(READER, sync)).toEqual([{ t: "snapshot", path: `/live/cards/${object.name}/snapshot`, schema: label("reader") }]);
    }
  });

  it("sends a replica of another life of the object to the snapshot, and tells one that never heard which life it is of", async () => {
    const token = await tokenFor(READER);
    const version = await object.version();
    const sync = { t: "sync", protocol: SYNC_PROTOCOL, schema: label("reader"), version, n: 1 };
    const asked = async (life) => (await post(token, { ...sync, life })).json();
    expect(await asked("another")).toEqual([{ t: "snapshot", path: `/live/cards/${object.name}/snapshot`, schema: label("reader") }]);
    const life = await lifeOf(object.name);
    expect((await asked(null)).filter((message) => "life" in message)).toEqual([{ t: "delta", from: version, to: version, tables: [], applied: [], life }]);
    // One of protocol 1 knows of no life.
    expect(JSON.stringify(await (await post(token, { ...sync, protocol: 1 })).json())).not.toContain(life);
  });

  it("answers an older device with reload and a newer one with unavailable", async () => {
    expect(await catchUp(READER, { schema: label("reader"), version: 1, protocol: 0 })).toEqual([{ t: "reload" }]);
    expect(await catchUp(READER, { schema: label("reader"), version: 1, protocol: SYNC_PROTOCOL + 1 })).toEqual([
      { t: "error", error: { code: "unavailable" } },
    ]);
  });

  it("refuses a person with no role as the socket does, and a missing or expired token", async () => {
    expect(await catchUp("stranger", { schema: label("reader"), version: 1 })).toEqual([{ t: "error", error: { code: "forbidden" } }]);
    for (const [token, code] of [
      [null, "unauthenticated"],
      [await tokenFor(READER, Date.now() - 60 * 60_000), "token_expired"],
    ]) {
      const response = await post(token, { t: "sync", protocol: SYNC_PROTOCOL, schema: label("reader"), version: 1, n: 1 });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: { code } });
    }
  });

  it("takes only a POSTed sync message", async () => {
    const token = await tokenFor(READER);
    // The examples' Worker routes no other method there.
    expect((await post(token, null, "GET")).status).toBe(404);
    const response = await post(token, { t: "rows", table: "cards", ids: ["a"] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "bad_message" } });
  });

  it("refuses a body that isn't JSON or isn't a valid sync message as a bad message", async () => {
    const token = await tokenFor(READER);
    for (const sent of ["not json", { t: "sync", protocol: SYNC_PROTOCOL, schema: "x", version: -1 }, "x".repeat(3_000)]) {
      const response = await post(token, sent);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "bad_message" } });
    }
  });

  it("keeps nothing: later commits reach no one for it", async () => {
    await catchUp(READER, { schema: label("reader"), version: await object.version() });
    await object.mutate("cards.add", { id: "f", body: "fly", owner: READER });
    expect(await object.inObject((state) => state.getWebSockets().length)).toBe(0);
  });
});
