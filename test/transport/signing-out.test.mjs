import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOLDER_IMMEDIATE_OPS, serveRpc, startDeviceSync } from "../../src/browser/index.ts";
import { tabApp, testSignOuts } from "../support/transport/app.mjs";
import { fakeClock, hubFixture } from "../support/transport/fixture.mjs";
import { boardSpec, BrowserLocks, PERSON, tokenFor, until } from "../support/transport/test-hub.mjs";

// A tab that signs out while it starts: a sign-out page, or a quick click.
// The hub, the holder and the locks are real; the disk is the fixture's.

const f = hubFixture();
let items;
let hellos;

beforeEach(async () => {
  items = new Map();
  hellos = 0;
  vi.stubGlobal("Worker", class {});
  vi.stubGlobal("localStorage", { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: (key) => void items.delete(key) });
  // The replicas' folder can be removed while no worker has its files open.
  const removeEntry = async () => {
    if (f.disk.openNow().length) throw new DOMException("busy", "NoModificationAllowedError");
    f.disk.disk.clear();
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ removeEntry }) } });
  // An earlier visit left Ada's replica.
  await f.ready();
  f.hub.close();
  f.disk.files.release();
  f.restart();
  expect(f.disk.disk.size).toBe(1);
});

/** Ada's tab; its SQLite worker takes `workerMs` to start. */
function startTab({ workerMs = 0, shared = true } = {}) {
  const connect = () => {
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    const post = channel.port2.postMessage.bind(channel.port2);
    channel.port2.postMessage = (message, transfer) => {
      if (message.t === "hello") hellos++;
      post(message, transfer);
    };
    f.hub.connect(channel.port1);
    return { port: channel.port2 };
  };
  const sqliteWorker = () => {
    const holder = f.holder();
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    serveRpc(channel.port1, { hello: () => new Promise((resolve) => setTimeout(resolve, workerMs)), close: () => holder.close() }, (event) => {
      serveRpc(event.ports[0], holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
      f.ports.push(event.ports[0]);
    });
    return Object.assign(channel.port2, { terminate: () => undefined });
  };
  const sync = startDeviceSync(
    {
      person: PERSON,
      viewAs: false,
      getToken: async () => tokenFor(PERSON),
      locks: new BrowserLocks(),
      afterFirstPaint: async () => undefined,
      workers: { sharedWorker: shared ? connect : null, sqliteWorker },
    },
    tabApp(() => f.hub),
  );
  sync.open(boardSpec());
  return sync;
}

/** What `signOut` resolves with, its waits passed at once. */
async function signOut(sync) {
  let how;
  void sync.signOut().then((answer) => (how = answer));
  await until(async () => {
    await vi.advanceTimersByTimeAsync(100);
    expect(how).toBeDefined();
  });
  return how;
}

describe("signing out while sync starts", () => {
  it("before the tab knows a hub: it never says hello, and the replicas go", async () => {
    fakeClock();
    const sync = startTab();
    expect(await signOut(sync)).toBe("folder");
    expect({ hellos, files: f.disk.disk.size, owed: testSignOuts.signOutRecord() }).toEqual({ hellos: 0, files: 0, owed: [] });
    expect(sync.state.status).toBe("stopped");
  });

  for (const shared of [true, false])
    it(`while its SQLite worker starts, ${shared ? "with" : "without"} a shared worker: it doesn't take the replicas`, async () => {
      fakeClock();
      const sync = startTab({ workerMs: 1_000, shared });
      await until(() => expect(sync.state.status).toBe(shared ? "waiting" : "elsewhere"));
      await vi.advanceTimersByTimeAsync(20);
      expect(await signOut(sync)).toBe("folder");
      await vi.advanceTimersByTimeAsync(2_000);
      expect({ files: f.disk.disk.size, open: f.disk.openNow(), owed: testSignOuts.signOutRecord() }).toEqual({ files: 0, open: [], owed: [] });
    });

  it("with the files held elsewhere: the sign-out stays on record", async () => {
    fakeClock();
    const [path] = f.disk.disk.keys();
    await f.disk.files.open(path);
    expect(await signOut(startTab())).toBe("later");
    expect(testSignOuts.signOutRecord()).toEqual([PERSON]);
  });
});

it("a person who signs in again takes their old sign-out off the record, and keeps the replica", async () => {
  testSignOuts.recordSignOut(PERSON);
  const sync = startTab();
  await until(() => expect(sync.state.status).toBe("ready"));
  await until(() => expect(testSignOuts.signOutRecord()).toEqual([]));
  expect(f.disk.disk.size).toBe(1);
  await sync.stop();
});
