import { createHash } from "node:crypto";
import http from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connectionTo } from "../src/testing/index.ts";

// A server with a page, a route under /live and a socket, and one person's connection to it.

let server, sockets, connection, asked;
const later = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  sockets = [];
  asked = [];
  server = http.createServer(async (request, response) => {
    asked.push(request.headers);
    if (request.url === "/page") return void response.end("the page");
    if (request.url === "/live/notes/board/never") return;
    // One word in two pieces: on the wire there is a chunk's length between them.
    response.write("a sec");
    await later();
    response.end("ret note");
  });
  server.on("upgrade", (request, socket) => {
    asked.push(request.headers);
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => undefined);
    sockets.push(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  connection = await connectionTo(`http://127.0.0.1:${server.address().port}`);
});
afterEach(async () => {
  await connection.close();
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** A message as a server frames it, in as many parts as it is given. */
function frames(...parts) {
  return Buffer.concat(
    parts.map((text, index) => {
      const data = Buffer.from(text);
      const head = Buffer.alloc(data.length > 65_535 ? 10 : data.length > 125 ? 4 : 2);
      head[0] = (index === parts.length - 1 ? 128 : 0) | (index === 0 ? 1 : 0);
      if (data.length > 65_535) (head[1] = 127), head.writeBigUInt64BE(BigInt(data.length), 2);
      else if (data.length > 125) (head[1] = 126), head.writeUInt16BE(data.length, 2);
      else head[1] = data.length;
      return Buffer.concat([head, data]);
    }),
  );
}
const get = (path) => fetch(connection.origin + path).then((response) => response.text());
async function socket() {
  const made = new WebSocket(`${connection.origin.replace("http", "ws")}/live/notes/board`);
  const heard = [];
  made.onmessage = ({ data }) => heard.push(data);
  const closed = new Promise((resolve) => (made.onclose = resolve));
  await new Promise((resolve, reject) => ((made.onopen = resolve), (made.onerror = reject)));
  return { heard, closed };
}

it("ends an open socket when it is cut, and lets nothing through until it is restored", async () => {
  const { closed } = await socket();
  const hanging = get("/live/notes/board/never");
  await later();
  connection.cut();
  await closed;
  await expect(hanging).rejects.toThrow();
  await expect(get("/page")).rejects.toThrow();
  await expect(socket()).rejects.toBeDefined();
  connection.restore();
  expect(await get("/page")).toBe("the page");
  await socket();
});

it("cuts sync alone, so that a page still loads", async () => {
  const { closed } = await socket();
  connection.cut("sync");
  await closed;
  expect(await get("/page")).toBe("the page");
  await expect(get("/live/notes/board/snapshot")).rejects.toThrow();
});

it("keeps what the server sent, whole where the wire had it in pieces", async () => {
  const { heard } = await socket();
  expect(await get("/live/notes/board/snapshot")).toBe("a secret note");
  const [long, longest] = ["m".repeat(300), "l".repeat(70_000)];
  const sent = Buffer.concat([frames("one whi", "sper"), Buffer.from([0x89, 0]), frames(long), frames(longest)]);
  // Cut in the middle of a frame's head.
  sockets[0].write(sent.subarray(0, 18));
  await later();
  sockets[0].write(sent.subarray(18));
  await expect.poll(() => heard.length).toBe(3);
  const received = connection.received();
  for (const text of ["a secret note", "one whisper", long, longest]) expect(received).toContain(text);
  expect(received).not.toContain("something else");
  // Compressed, it couldn't be searched.
  for (const headers of asked) for (const name of ["accept-encoding", "sec-websocket-extensions"]) expect(headers[name]).toBeUndefined();
});

it("goes only to a server over http", async () => {
  await expect(connectionTo("https://example.com")).rejects.toThrow("on this machine over http");
});
