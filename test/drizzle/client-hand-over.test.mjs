// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, PERSON, tabSync, tokenFor, until } from "../support/transport/test-hub.mjs";

// The kit's `useQuery` in a tab whose build let the replicas go, over a real hub and holder.

const engine = vi.hoisted(() => ({ sync: null }));
vi.mock("../../src/drizzle/browser/tab.ts", async (original) => ({ ...(await original()), startSync: () => engine.sync }));
const { createClient } = await import("../../src/drizzle/react/index.ts");
const { kitDefinition } = await import("../workers/kit-definition.mjs");
await import("../../src/drizzle/browser/index.ts");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const f = hubFixture();
/** React shows what came as each `act` ends, so in short turns. */
const pause = async (ms) => {
  for (const end = Date.now() + ms; Date.now() < end; ) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
};

/** `before`: another build takes the replicas before the page asks anything. */
async function page(before = false) {
  const holding = f.tab();
  const channel = holding.hold(f.holder(), "one");
  f.ports.push(channel.port1, channel.port2);
  const real = tabSync(f.hub, f.ports);
  engine.sync = { get state() { return real.state; }, subscribe: (listener) => real.subscribe(listener), stop: async () => undefined, open: () => real.open(boardSpec()) };
  const letGo = async () => {
    holding.send({ t: "holder-yield", generation: "one" });
    await until(() => expect(real.state.status).toBe("waiting"));
  };
  const opened = real.open(boardSpec());
  await until(() => expect(opened.status.phase).toBe("current"));
  if (before) await letGo();
  vi.stubGlobal("fetch", async (_url, init) => {
    const { method, args } = JSON.parse(init.body);
    if (method === "cards.setBody") f.board.commit({ upsert: [[args.id, PERSON, args.body, 0]] });
    const value = [...f.board.cards.values()].map(([id, , body]) => ({ id, body }));
    return { json: async () => ({ ok: true, value, version: f.board.version, tables: ["cards"] }) };
  });
  const client = createClient(kitDefinition, { app: "one", getToken: async () => tokenFor(PERSON), workers: {}, onProblem: () => undefined });
  const seen = {};
  const Inside = () => {
    const replica = client.useReplica("home");
    seen.list = client.useQuery(replica, "cards.mine", {});
    seen.write = client.useWrite(replica);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(client.SyncProvider, { person: PERSON }, createElement(Inside))));
  const shown = () => seen.list.value?.map(({ body }) => body);
  const end = async () => {
    act(() => root.unmount());
    await real.stop();
  };
  return { letGo, seen, shown, end };
}

describe("the kit's useQuery, once another build has the replicas", () => {
  it("shows the page's own write", async () => {
    const { letGo, seen, shown, end } = await page();
    await pause(500);
    expect([seen.list.from, shown()]).toEqual(["replica", ["house", "car"]]);
    await act(letGo);
    let wrote;
    await act(async () => void (wrote = await seen.write("cards.setBody", { id: "a", body: "mine" })));
    expect(wrote).toMatchObject({ ok: true, instant: false });
    // The replica's answer stands for a second, and the server is asked a second after.
    await pause(2_500);
    const now = [seen.list.from, shown()];
    await end();
    expect(now).toEqual(["server", ["mine", "car"]]);
  }, 10_000);

  it("shows someone else's change", async () => {
    const { shown, end } = await page(true);
    // Given a moment to open, then the server is asked.
    await pause(1_300);
    expect(shown()).toEqual(["house", "car"]);
    f.board.commit({ upsert: [["a", PERSON, "someone else's", 0]] });
    await pause(500);
    const now = shown();
    await end();
    expect(now).toEqual(["someone else's", "car"]);
  }, 10_000);
});
