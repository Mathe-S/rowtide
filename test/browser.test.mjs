import initialize from "@sqlite.org/sqlite-wasm";
import { expect, it, vi } from "vitest";
import { ReplicaStore, createSqliteLoader } from "../src/browser/index.ts";

it("shares lazy initialization across callers and retries after failure", async () => {
  const unavailable = new Error("download failed");
  const initializeOnce = vi.fn().mockRejectedValueOnce(unavailable).mockResolvedValueOnce({});
  const load = createSqliteLoader(initializeOnce);
  expect(initializeOnce).not.toHaveBeenCalled();
  const first = load();
  expect(load()).toBe(first);
  await expect(first).rejects.toBe(unavailable);
  const retry = load();
  expect(retry).not.toBe(first);
  await retry;
  expect(load()).toBe(retry);
  expect(initializeOnce).toHaveBeenCalledTimes(2);
});

it("keeps a host's storage namespace, identity and retention policy separate", async () => {
  let now = 10;
  const store = await ReplicaStore.open(
    { mode: "memory", now: () => now },
    {
      location: { poolName: "test", root: "/offline/", suffix: ".db" },
      unusedMs: 50,
      loadSqlite: createSqliteLoader(initialize),
    },
  );
  const input = {
    object: { kind: "list", name: "groceries" },
    schemaVersion: "v1",
    migrations: { journal: { entries: [{ idx: 0, tag: "0000_items" }] }, migrations: { m0000: "CREATE TABLE items(id TEXT PRIMARY KEY, name TEXT)" } },
  };
  try {
    const a = await store.openReplica({ ...input, person: "alice" });
    const b = await store.openReplica({ ...input, person: "bob" });
    expect(a.path).toMatch(/^\/offline\/[a-f0-9]{32}\/list-[a-f0-9]{32}\.db$/);
    expect(b.path).not.toBe(a.path);
    a.close();
    now += 50;
    expect(await store.wipeUnused()).toBe(0);
    now++;
    expect(await store.wipeUnused()).toBe(1);
    expect(await store.wipePerson("alice")).toBe(0);
    expect(await store.wipePerson("bob")).toBe(1);
  } finally {
    store.close();
  }
});
