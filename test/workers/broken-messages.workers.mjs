import { afterEach, beforeEach, expect, it } from "vitest";
import { random } from "../simulation/world.mjs";
import { broken } from "../support/broken.mjs";
import { drain, EDITOR, label, OTHER, READER, testObject } from "./support.mjs";

/** Messages with fields missing or of another type, to the examples' object: a typed error or a proper answer, nothing written and nothing of anyone else's. */

const object = testObject("broken-messages");

beforeEach(async () => {
  object.next();
  await object.setMember(EDITOR, "editor");
  await object.setMember(READER, "reader");
  await object.setMember(OTHER, "reader");
  await object.mutate("cards.add", { id: "a", body: "mine", owner: READER, hint: "for editors", tags: ["pet"] });
  await object.mutate("cards.add", { id: "c", body: "theirs", owner: OTHER, tags: ["home"] });
});

afterEach(() => object.closeAll());

it("are answered with an error, write nothing and show nothing", async () => {
  const at = await object.version();
  const good = [
    { t: "sync", protocol: 1, schema: label("reader"), version: at - 1, n: 1 },
    { t: "rows", table: "cards", ids: ["a", "c"] },
    { t: "rows", table: "card_comments", ids: ["1"] },
    { t: "mut", id: "w1", method: "cards.none", args: { id: "c" }, now: Date.now() },
    { t: "auth", token: "not a token" },
  ];
  const kinds = new Set();
  let sent = 0;
  while (sent < 600) {
    const reader = await object.open(READER);
    for (let turn = 0; turn < 60; turn++) {
      const seed = ++sent;
      reader.send(seed % 40 === 0 ? good[0] : broken(good[seed % good.length], random(seed)));
    }
    for (const message of await drain(reader)) {
      kinds.add(message.t);
      expect(["error", "delta", "visible", "snapshot", "reload", "authOk"]).toContain(message.t);
      if (message.t === "error") expect(message.error.code).toMatch(/^[a-z_]+$/);
      const text = JSON.stringify(message);
      expect(text).not.toContain("theirs");
      expect(text).not.toContain("for editors");
    }
    reader.close();
  }
  expect([...kinds]).toEqual(expect.arrayContaining(["error", "delta"]));
  expect(await object.version()).toBe(at);
});
