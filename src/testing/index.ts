import http, { type IncomingMessage } from "node:http";
import net, { type Socket } from "node:net";
import type { Duplex } from "node:stream";

/**
 * For an application's browser tests, in Node: a connection between one
 * person's browser and your server that a test can cut, and that keeps what
 * the server sent.
 *
 * A test needs both. A browser's "offline" switch (Playwright's
 * `context.setOffline`) doesn't reach a socket that a shared worker has open
 * already: the page says that it is offline and sync goes on, so a test of
 * offline work passes without having been offline. And a page's network events
 * don't show what its shared worker receives.
 */

export type TestConnection = {
  /** Where this person opens the application, instead of at the server's own address. */
  readonly origin: string;
  /**
   * Ends what is open and lets nothing new through until `restore`. `"sync"`
   * cuts only the objects' routes (`/live/…`), so that a page still loads.
   */
  cut(what?: "all" | "sync"): void;
  restore(): void;
  /**
   * All that the server sent this person since the start: headers, bodies and
   * socket messages, as text. A test that a person was never sent something
   * looks for it here, and finds it with the same search in the traffic of someone who was.
   */
  received(): string;
  close(): Promise<void>;
};

/** Starts a connection to the server at `server`, such as `http://localhost:8787`, on a free port of this machine. */
export async function connectionTo(server: string): Promise<TestConnection> {
  const { hostname, port: named, protocol } = new URL(server);
  if (protocol !== "http:") throw new Error(`A test's connection goes to a server on this machine over http, not to ${server}`);
  const target = { host: hostname.replace(/^\[|\]$/g, ""), port: Number(named || 80) };
  let blocked: "all" | "sync" | null = null;
  const passes = (url = "") => blocked === null || (blocked === "sync" && !url.startsWith("/live/"));
  const parts: Buffer[] = [];
  const keep = (part: Buffer | string) => void parts.push(Buffer.from(part), Buffer.from("\n"));
  const open = new Set<{ url: string; end(): void }>();

  /** Keeps two sockets together: when one goes, so does the other. */
  const pair = (url: string, one: Duplex, other: Duplex) => {
    const connection = {
      url,
      end() {
        open.delete(connection);
        one.destroy();
        other.destroy();
      },
    };
    open.add(connection);
    for (const socket of [one, other]) socket.on("close", connection.end).on("error", connection.end);
  };

  const proxy = http.createServer((request, response) => {
    if (!passes(request.url)) return void request.socket.destroy();
    const upstream = http.request({ ...target, path: request.url, method: request.method, headers: plain(request) }, (answer) => {
      keep(answer.rawHeaders.join("\n"));
      const body: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => body.push(chunk));
      // Also of an answer that was cut: what came of it arrived.
      answer.on("close", () => keep(Buffer.concat(body)));
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    const waiting = { url: request.url ?? "", end: () => void (open.delete(waiting), upstream.destroy(), request.socket.destroy()) };
    open.add(waiting);
    response.on("close", () => open.delete(waiting));
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });

  proxy.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (!passes(request.url)) return void socket.destroy();
    const upstream = net.connect(target, () => {
      const headers = Object.entries(plain(request)).flatMap(([name, value]) => [value ?? []].flat().map((one) => `${name}: ${one}`));
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on("data", socketReader(keep));
    pair(request.url ?? "", socket, upstream);
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://localhost:${(proxy.address() as net.AddressInfo).port}`,
    cut(what = "all") {
      blocked = what;
      for (const connection of [...open]) if (!passes(connection.url)) connection.end();
      if (what === "all") proxy.closeAllConnections();
    },
    restore() {
      blocked = null;
    },
    received: () => Buffer.concat(parts).toString("utf8"),
    async close() {
      blocked = "all";
      for (const connection of [...open]) connection.end();
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    },
  };
}

/** The request's headers, without what would let the server compress its answer: that couldn't be searched. */
function plain({ headers }: IncomingMessage): http.OutgoingHttpHeaders {
  const { "accept-encoding": _encoding, "sec-websocket-extensions": _extensions, ...kept } = headers;
  return kept;
}

/** Reads what a server sends on an upgraded connection: the answer's headers, then each message whole, however it was cut up on the way. */
function socketReader(keep: (part: Buffer | string) => void): (chunk: Buffer) => void {
  let rest: Buffer = Buffer.alloc(0);
  let upgraded = false;
  let message: Buffer[] = [];
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    if (!upgraded) {
      const end = rest.indexOf("\r\n\r\n");
      if (end === -1) return;
      keep(rest.subarray(0, end));
      rest = rest.subarray(end + 4);
      upgraded = true;
    }
    // A frame: a byte with the end mark and the kind, a length in one, three or nine bytes, then the data. A server masks nothing.
    while (rest.length >= 2) {
      const [first, short] = [rest[0]!, rest[1]! & 127];
      const start = short === 127 ? 10 : short === 126 ? 4 : 2;
      if (rest.length < start) return;
      const length = short === 127 ? Number(rest.readBigUInt64BE(2)) : short === 126 ? rest.readUInt16BE(2) : short;
      if (rest.length < start + length) return;
      const data = rest.subarray(start, start + length);
      rest = rest.subarray(start + length);
      // Pings and the like (8 and up) may come between the parts of a message.
      if ((first & 15) >= 8) {
        keep(data);
        continue;
      }
      message.push(data);
      if (first & 128) {
        keep(Buffer.concat(message));
        message = [];
      }
    }
  };
}
