import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { EDITOR, label, lifeOf, OTHER, READER, seedCards, testObject, tokenFor } from "./support.mjs";

/**
 * A replica's first snapshot over HTTP: the examples' route
 * `GET /live/<kind>/<name>/snapshot` (src/drizzle/cloudflare/sync-worker.ts) and the
 * object's `readSnapshot`, on the test-only cards rules.
 */

const object = testObject("sync-snapshot");

const get = async (token, init = {}) => {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  return SELF.fetch(init.url ?? `https://rowtide.test/live/cards/${object.name}/snapshot`, { method: init.method ?? "GET", headers });
};

describe("an object's snapshot", () => {
  beforeEach(async () => {
    object.next();
    await seedCards(object, { archived: true });
  });

  it("sends an editor every ruled table's visible rows at the object's version", async () => {
    const response = await get(await tokenFor(EDITOR));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({
      schema: label("editor"),
      version: await object.version(),
      life: await lifeOf(object.name),
      tables: [
        {
          table: "cards",
          columns: ["id", "owner", "body", "hint", "archived"],
          ids: ["a", "c"],
          rows: [
            ["a", READER, "dog", "canine", 0],
            ["c", OTHER, "house", null, 0],
          ],
        },
        {
          table: "card_tags",
          columns: ["card_id", "tag"],
          ids: ['["a","pet"]', '["b","pet"]', '["c","home"]'],
          rows: [
            ["a", "pet"],
            ["b", "pet"],
            ["c", "home"],
          ],
        },
        { table: "card_comments", columns: ["id", "card_id", "body"], ids: ["1"], rows: [[1, "a", "good"]] },
      ],
    });
  });

  it("sends a reader only their rows and their role's columns, and nothing of a table their role has no entry for", async () => {
    const sent = await (await get(await tokenFor(READER))).json();
    expect(sent.schema).toBe(label("reader"));
    expect(sent.tables).toEqual([
      { table: "cards", columns: ["id", "owner", "body", "archived"], ids: ["a"], rows: [["a", READER, "dog", 0]] },
      {
        table: "card_tags",
        columns: ["card_id", "tag"],
        ids: ['["a","pet"]', '["b","pet"]'],
        rows: [
          ["a", "pet"],
          ["b", "pet"],
        ],
      },
      { table: "card_comments", columns: [], ids: [], rows: [] },
    ]);
  });

  it("reports the version every row was read at, which rises with each write", async () => {
    const before = (await (await get(await tokenFor(EDITOR))).json()).version;
    await object.mutate("cards.add", { id: "d", body: "car", owner: READER });
    const after = await (await get(await tokenFor(READER))).json();
    expect(after.version).toBe(before + 1);
    expect(after.version).toBe(await object.version());
    expect(after.tables[0].ids).toEqual(["a", "d"]);
  });

  it("refuses a signed-in person with no role on the object", async () => {
    const response = await get(await tokenFor("stranger"));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { code: "forbidden" } });
    // A removed member loses it at once.
    await object.setMember(READER, null);
    expect((await get(await tokenFor(READER))).status).toBe(403);
  });

  it("answers 401 for no token, a bad one or an expired one", async () => {
    for (const [token, code] of [
      [null, "unauthenticated"],
      ["not-a-token", "unauthenticated"],
      [await tokenFor(EDITOR, Date.now() - 60 * 60_000), "token_expired"],
    ]) {
      const response = await get(token);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: { code } });
    }
  });

  it("never takes the token from the URL", async () => {
    const token = await tokenFor(EDITOR);
    for (const query of ["token", "access_token", "bearer", "authorization"]) {
      const response = await get(null, { url: `https://rowtide.test/live/cards/${object.name}/snapshot?${query}=${encodeURIComponent(token)}` });
      expect(response.status).toBe(401);
    }
  });

  it("answers only GET", async () => {
    // The examples' Worker routes no other method there.
    expect((await get(await tokenFor(EDITOR), { method: "POST" })).status).toBe(404);
  });
});
