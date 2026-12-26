import { RpcClient, type RpcPort } from "./rpc.js";

/**
 * Holding the replicas in this tab: wait for the holder lock, then
 * start the dedicated SQLite worker and give the hub a `MessagePort` to it.
 * The worker lives as long as the tab holds; other tabs wait on the lock, and
 * the browser grants it to the next one when this tab closes, which is the
 * hand-over (the hub learns of it through the tab's own lock).
 *
 * A graceful stop tells the hub first (`release`), then closes the worker's
 * stores, which pauses the SAH pool so the next holder can open the files,
 * and only then lets the lock go. A worker that fails to start gives the
 * lock up at once, so another tab can try.
 *
 * The lock is one for every build, so after a deploy a tab of the older
 * build may hold it: `hand-over.ts` asks that tab to let go.
 */

export type HoldOptions = {
  /** The Web Lock the holding tab keeps; the same name in every tab of the application. */
  lock: string;
  locks: Pick<LockManager, "request">;
  createWorker: () => Worker;
  /** Hands the hub its port to the SQLite worker. */
  attach(port: MessagePort, generation: string): void;
  /** Tells the hub this tab is letting go, and waits for it. */
  release(generation: string): Promise<void>;
  onHolding(holding: boolean): void;
  /** The SQLite worker didn't start: this tab gave the lock up and doesn't try again. */
  onFailed?(): void;
};

export type Hold = {
  /** What the hub knows this tab's running SQLite worker by; null while the tab waits for the lock or the worker starts. */
  readonly generation: string | null;
  /** This tab has the lock and its SQLite worker is starting. */
  readonly starting: boolean;
  /** Gives the hub a new port to the running SQLite worker (a restarted hub lost the last one). */
  reattach(): void;
  stop(): Promise<void>;
};

export function holdReplicas(options: HoldOptions): Hold {
  const abort = new AbortController();
  let stopped = false;
  let letGo: (() => void) | null = null;
  let running: { worker: Worker; generation: string } | null = null;
  let starting = false;
  const attach = (worker: Worker, generation: string) => {
    const channel = new MessageChannel();
    worker.postMessage({ t: "serve" }, [channel.port1]);
    options.attach(channel.port2, generation);
  };
  const done = options.locks
    .request(options.lock, { signal: abort.signal }, async () => {
      if (stopped) return;
      const generation = crypto.randomUUID();
      starting = true;
      let worker: Worker;
      try {
        worker = options.createWorker();
      } catch {
        starting = false;
        return options.onFailed?.();
      }
      const rpc = new RpcClient(worker as unknown as RpcPort);
      worker.addEventListener("error", () => rpc.fail(new Error("The SQLite worker failed to start")));
      try {
        await rpc.call("hello");
        starting = false;
      } catch {
        starting = false;
        worker.terminate();
        return options.onFailed?.();
      }
      if (stopped) {
        worker.terminate();
        return;
      }
      attach(worker, generation);
      running = { worker, generation };
      options.onHolding(true);
      await new Promise<void>((resolve) => {
        letGo = resolve;
        if (stopped) resolve();
      });
      running = null;
      options.onHolding(false);
      await options.release(generation).catch(() => undefined);
      await rpc.call("close").catch(() => undefined);
      worker.terminate();
    })
    .catch(() => undefined);
  return {
    get generation() {
      return running?.generation ?? null;
    },
    get starting() {
      return starting;
    },
    reattach() {
      const now = running as { worker: Worker; generation: string } | null;
      if (now && !stopped) attach(now.worker, now.generation);
    },
    async stop() {
      stopped = true;
      // Withdraws a request still waiting; a granted lock is let go below.
      abort.abort();
      (letGo as (() => void) | null)?.();
      await done;
    },
  };
}

/** Resolves after the page's first paint (the engine must not compete with it), or after a second in a hidden tab, where frames don't run. */
export function afterFirstPaint(): Promise<void> {
  return new Promise((resolve) => {
    const paint = () => {
      const timer = setTimeout(resolve, 1_000);
      requestAnimationFrame(() =>
        setTimeout(() => {
          clearTimeout(timer);
          resolve();
        }, 0),
      );
    };
    if (document.readyState === "complete") paint();
    else window.addEventListener("load", paint, { once: true });
  });
}
