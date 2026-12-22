/**
 * Calls over a message port (a worker, a `MessageChannel` end): one side
 * serves operations, the other holds a client. The hub reaches the holder
 * tab's SQLite worker this way.
 */

export type RpcPort = {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

type Request = { rpc: number; op: string; args?: unknown };
type Reply = { rpc: number; ok: true; value: unknown } | { rpc: number; ok: false; error: { name: string; message: string } };

export type RpcHandler = (args: never, event: MessageEvent) => unknown;

/** A failed call: the error's name and message as the other side threw them. */
export class RpcError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/** The holder went away with calls waiting: they fail with this. */
export const HOLDER_GONE = "HolderGoneError";

const isRequest = (data: unknown): data is Request =>
  typeof data === "object" && data !== null && typeof (data as Request).rpc === "number" && typeof (data as Request).op === "string";

/**
 * Serves `handlers` on `port`, one call at a time in arrival order, so a
 * replica sees its messages in the order the hub sent them. Operations named in
 * `immediate` start as they arrive instead, beside the queue (the holder's
 * reads, which must not wait behind a snapshot download). Messages that
 * aren't calls go to `other`.
 */
export function serveRpc(port: RpcPort, handlers: Record<string, RpcHandler>, other?: (event: MessageEvent) => void, immediate: readonly string[] = []) {
  let queue: Promise<void> = Promise.resolve();
  const answer = async (data: Request, event: MessageEvent) => {
    let reply: Reply;
    try {
      const handler = Object.hasOwn(handlers, data.op) ? handlers[data.op] : undefined;
      if (!handler) throw new Error(`Unknown operation ${data.op}`);
      reply = { rpc: data.rpc, ok: true, value: await handler(data.args as never, event) };
    } catch (error) {
      reply = {
        rpc: data.rpc,
        ok: false,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: "Error", message: String(error) },
      };
    }
    port.postMessage(reply);
  };
  port.onmessage = (event) => {
    const data: unknown = event.data;
    if (!isRequest(data)) return other?.(event);
    if (immediate.includes(data.op)) return void answer(data, event);
    queue = queue.then(() => answer(data, event));
  };
}

export class RpcClient {
  readonly #port: RpcPort;
  readonly #waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  #next = 1;
  #failed: Error | null = null;

  constructor(port: RpcPort) {
    this.#port = port;
    port.onmessage = (event) => {
      const reply = event.data as Reply;
      const entry = typeof reply?.rpc === "number" ? this.#waiting.get(reply.rpc) : undefined;
      if (!entry) return;
      this.#waiting.delete(reply.rpc);
      if (reply.ok) entry.resolve(reply.value);
      else entry.reject(new RpcError(reply.error.name, reply.error.message));
    };
  }

  call<T>(op: string, args?: unknown, transfer: Transferable[] = []): Promise<T> {
    if (this.#failed) return Promise.reject(this.#failed);
    return new Promise<T>((resolve, reject) => {
      const rpc = this.#next++;
      this.#waiting.set(rpc, { resolve: resolve as (value: unknown) => void, reject });
      this.#port.postMessage({ rpc, op, args } satisfies Request, transfer);
    });
  }

  /** Fails every waiting call and every later one (the other side is gone). */
  fail(error: Error) {
    this.#failed = error;
    for (const entry of this.#waiting.values()) entry.reject(error);
    this.#waiting.clear();
  }
}
