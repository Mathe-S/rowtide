import { afterEach, describe, expect, it, vi } from "vitest";
import { noChannels, signOuts } from "../src/browser/index.ts";
import { askHubToSignOut } from "../src/browser/sign-out.ts";
import { objectKeyOf } from "../src/browser/endpoints.ts";

function memoryStorage() {
  const items = new Map();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: (key) => void items.delete(key), items };
}

const config = { recordKey: "app:sign-outs", personKey: "app:person", poolDirectory: ".app-pool", fallbackChannel: "app-sync" };

describe("the sign-out record", () => {
  it("keeps each person once under the application's keys until wiped", () => {
    const store = memoryStorage();
    const record = signOuts(config);
    record.recordSignOut("ada", store);
    record.recordSignOut("bo", store);
    record.recordSignOut("ada", store);
    expect(record.signOutRecord(store)).toEqual(["ada", "bo"]);
    expect([...store.items.keys()]).toEqual(["app:sign-outs"]);
    record.forgetSignOuts(["ada"], store);
    expect(record.signOutRecord(store)).toEqual(["bo"]);
    record.forgetSignOuts(["bo"], store);
    expect(store.items.size).toBe(0);
  });

  it("owes the last person a wipe when another is seen on the device", () => {
    const store = memoryStorage();
    const record = signOuts(config);
    record.notePerson("ada", store);
    record.notePerson("ada", store);
    expect(record.signOutRecord(store)).toEqual([]);
    record.notePerson("bo", store);
    expect(record.signOutRecord(store)).toEqual(["ada"]);
    expect(store.items.get("app:person")).toBe("bo");
  });

  it("survives storage that throws or holds something else", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => undefined,
    };
    const record = signOuts(config);
    expect(record.signOutRecord(broken)).toEqual([]);
    expect(() => record.recordSignOut("ada", broken)).not.toThrow();
    const odd = memoryStorage();
    odd.setItem("app:sign-outs", JSON.stringify({ not: "a list" }));
    expect(record.signOutRecord(odd)).toEqual([]);
    expect(record.signOutRecord(null)).toEqual([]);
  });
});

describe("asking a hub to sign out", () => {
  it("resolves with whether the holder wiped, from the answer with its own ID", async () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      channel.port1.postMessage({ t: "signed-out", id: event.data.id + 1, wiped: false });
      channel.port1.postMessage({ t: "signed-out", id: event.data.id, wiped: true });
    };
    channel.port2.start();
    expect(await askHubToSignOut(channel.port2, "ada")).toBe(true);
    channel.port1.close();
    channel.port2.close();
  });
});

describe("signing out", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("deletes the replicas also when the host's own wipe fails, and then rejects with its error", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const channel = new MessageChannel();
    const asked = [];
    channel.port1.onmessage = (event) => {
      asked.push(event.data.person);
      channel.port1.postMessage({ t: "signed-out", id: event.data.id, wiped: true });
    };
    channel.port2.start();
    const record = signOuts({ ...config, beforeWipe: () => Promise.reject(new Error("the host's files")) });
    await expect(record.signOutReplicas("ada", channel.port2)).rejects.toThrow("the host's files");
    expect(asked).toEqual(["ada"]);
    expect(record.signOutRecord(store)).toEqual([]);
    channel.port1.close();
    channel.port2.close();
  });
});

describe("a link without application channels", () => {
  it("takes no message and sends nothing", () => {
    expect(noChannels.incoming({ t: "reload" })).toBe(false);
    expect(noChannels.outgoing("tab", 1, "{}")).toBeNull();
    expect([noChannels.remove("tab", 1), noChannels.removeTab("tab", 1000, "closed")]).toEqual([[], []]);
    expect(objectKeyOf({ kind: "list", name: "home" })).toBe("list/home");
  });
});
