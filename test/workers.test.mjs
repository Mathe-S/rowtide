import { describe, expect, it } from "vitest";
import { deviceCode, HOLDER_GONE, holdReplicas, RpcClient, RpcError, serveRpc, watchReplica } from "../src/browser/index.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function ports() {
  const channel = new MessageChannel();
  return { server: channel.port1, client: channel.port2, close: () => (channel.port1.close(), channel.port2.close()) };
}

describe("calls over a port", () => {
  it("answers in arrival order, carries errors by name and passes other messages on", async () => {
    const { server, client, close } = ports();
    const order = [];
    const other = [];
    serveRpc(
      server,
      {
        slow: async (value) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push(value);
          return value;
        },
        fast: (value) => (order.push(value), value),
        fail: () => {
          const error = new Error("no such replica");
          error.name = "ReplicaGoneError";
          throw error;
        },
      },
      (event) => other.push(event.data),
    );
    const rpc = new RpcClient(client);
    expect(await Promise.all([rpc.call("slow", 1), rpc.call("fast", 2)])).toEqual([1, 2]);
    expect(order).toEqual([1, 2]);
    await expect(rpc.call("fail")).rejects.toMatchObject({ name: "ReplicaGoneError", message: "no such replica" });
    await expect(rpc.call("missing")).rejects.toBeInstanceOf(RpcError);
    // A property of every object is no operation.
    await expect(rpc.call("constructor")).rejects.toThrow("Unknown operation constructor");
    client.postMessage({ t: "serve" });
    await tick();
    await tick();
    expect(other).toEqual([{ t: "serve" }]);
    close();
  });

  it("starts an immediate operation beside the queue, and fails waiting calls when the other side goes", async () => {
    const { server, client, close } = ports();
    let release;
    serveRpc(server, { download: () => new Promise((resolve) => (release = resolve)), query: () => "now" }, undefined, ["query"]);
    const rpc = new RpcClient(client);
    const download = rpc.call("download");
    expect(await rpc.call("query")).toBe("now");
    const gone = new Error("the holder went away");
    gone.name = HOLDER_GONE;
    rpc.fail(gone);
    await expect(download).rejects.toBe(gone);
    await expect(rpc.call("query")).rejects.toBe(gone);
    release();
    close();
  });
});

describe("a watched query", () => {
  function source(answers) {
    const listeners = { changed: new Set(), status: new Set() };
    let runs = 0;
    return {
      runs: () => runs,
      change: (tables) => listeners.changed.forEach((listener) => listener(tables)),
      watch: {
        run: async () => answers[Math.min(runs++, answers.length - 1)],
        onChange: (listener) => (listeners.changed.add(listener), () => listeners.changed.delete(listener)),
        onStatus: (listener) => (listeners.status.add(listener), () => listeners.status.delete(listener)),
      },
    };
  }

  it("runs again only when a table it read changes, and gives nothing after it stops", async () => {
    const local = (value, version) => ({ local: true, value, tables: ["cards"], version });
    const from = source([local(1, 1), local(2, 2), local(3, 3)]);
    const heard = [];
    const stop = watchReplica(from.watch, (answer) => heard.push(answer.value));
    await tick();
    from.change(["notes"]);
    await tick();
    expect(heard).toEqual([1]);
    from.change(["cards"]);
    await tick();
    expect(heard).toEqual([1, 2]);
    stop();
    from.change(["cards"]);
    await tick();
    expect(heard).toEqual([1, 2]);
  });
});

describe("the application's device code", () => {
  const runner = (synced) => ({
    synced,
    schemaVersion: synced ? "3.abc" : null,
    migrations: { journal: { entries: [] }, migrations: {} },
    instant: ["cards.add"],
  });

  it("loads a kind once, tries a failed download again and refuses an unknown kind", async () => {
    let loads = 0;
    let fail = true;
    const code = deviceCode({
      list: async () => (loads++, runner(true)),
      flaky: async () => {
        if (fail) throw new Error("offline");
        return runner(true);
      },
    });
    expect(code.kinds).toEqual(["list", "flaky"]);
    expect([code.has("list"), code.has("other"), code.has("toString")]).toEqual([true, false, false]);
    await Promise.all([code.load("list"), code.load("list")]);
    expect(loads).toBe(1);
    await expect(code.load("flaky")).rejects.toThrow("offline");
    fail = false;
    await expect(code.load("flaky")).resolves.toMatchObject({ synced: true });
    await expect(code.load("other")).rejects.toThrow("No device code for other objects");
  });

  it("gives a tab the spec of a kind with rules, and none for a kind without", async () => {
    const code = deviceCode({ list: async () => runner(true), plain: async () => runner(false) });
    expect(await code.spec("list", "home")).toEqual({
      kind: "list",
      name: "home",
      schemaVersion: "3.abc",
      migrations: runner(true).migrations,
      instant: ["cards.add"],
    });
    expect([await code.synced("list"), await code.synced("plain"), await code.spec("plain", "home")]).toEqual([true, false, null]);
  });
});

describe("holding the replicas", () => {
  // Web Locks in one page: a lock goes to the next request when its holder's callback ends.
  function locks() {
    const queues = new Map();
    return {
      async request(name, options, run) {
        const previous = queues.get(name) ?? Promise.resolve();
        let done;
        queues.set(name, new Promise((resolve) => (done = resolve)));
        await previous;
        if (options.signal.aborted) {
          done();
          throw new Error("aborted");
        }
        try {
          return await run();
        } finally {
          done();
        }
      },
    };
  }

  function worker(log, name) {
    const listeners = new Set();
    const fake = {
      onmessage: null,
      postMessage(message, transfer) {
        if (message?.t === "serve") return void log.push(`${name}: serve`);
        if (typeof message?.rpc === "number") {
          log.push(`${name}: ${message.op}`);
          queueMicrotask(() => fake.onmessage?.({ data: { rpc: message.rpc, ok: true, value: null } }));
        }
        for (const port of transfer ?? []) port.close?.();
      },
      addEventListener: (_type, listener) => listeners.add(listener),
      terminate: () => log.push(`${name}: terminate`),
    };
    return fake;
  }

  it("holds in one tab at a time under the application's lock, and hands over after closing the stores", async () => {
    const shared = locks();
    const log = [];
    const requested = [];
    const tab = (name) =>
      holdReplicas({
        lock: "app-holder",
        locks: { request: (lock, options, run) => (requested.push(lock), shared.request(lock, options, run)) },
        createWorker: () => worker(log, name),
        attach: (port) => (log.push(`${name}: attach`), port.close()),
        release: async () => void log.push(`${name}: release`),
        onHolding: (holding) => log.push(`${name}: ${holding ? "holding" : "let go"}`),
      });
    const first = tab("a");
    const second = tab("b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested).toEqual(["app-holder", "app-holder"]);
    expect(log).toEqual(["a: hello", "a: serve", "a: attach", "a: holding"]);
    await first.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log).toEqual([
      "a: hello",
      "a: serve",
      "a: attach",
      "a: holding",
      "a: let go",
      "a: release",
      "a: close",
      "a: terminate",
      "b: hello",
      "b: serve",
      "b: attach",
      "b: holding",
    ]);
    await second.stop();
  });
});
