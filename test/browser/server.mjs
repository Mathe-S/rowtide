import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { acceptsPages } from "../../src/core/protocol.ts";

/**
 * The harness's server: the built pages, and a fake object for every
 * `/live/board/<name>` that speaks protocols 1 and 2 (docs/protocol.md) as
 * the Cloudflare entry does, simplified: one table (`cards`), a role per person, every row sent to
 * every role, and a catch-up delta that carries every row as it is now
 * (deltas carry rows as they are now, so a device can't tell).
 *
 * - The socket carries its token in the subprotocol list; snapshots,
 *   catch-up requests and confirmed writes carry it in `Authorization`.
 * - `mut` runs the two instant mutations of cards.ts, commits, sends every
 *   synced socket its delta (the writer's names the write in `applied`),
 *   then answers `mutResult`. A repeated mutation ID is answered from its
 *   receipt, per person, so a write runs once.
 * - Tests can hold mutations back, release them, refuse a method, and read
 *   every run (`runs`) to prove each write ran exactly once.
 *
 * The WebSocket side is a minimal RFC 6455 server (text, ping, close; no
 * extensions), so the harness needs nothing beyond Vite and Playwright.
 */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };
const OBJECT_PATH = /^\/live\/board\/([^/]+)$/;
const ROUTE_PATH = /^\/live\/board\/([^/]+)\/(snapshot|catch-up|call)$/;
const SOCKET_PROTOCOL = "rowtide-harness.v1";
const COLUMNS = ["id", "owner", "body", "archived"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SCHEMA = "1.00000000harness";

/** The person an unsigned harness token names, or null. */
export function personOf(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof claims.sub === "string" && claims.exp * 1000 > Date.now() ? claims.sub : null;
  } catch {
    return null;
  }
}

/** A sync message, with the number of the socket's last `sync`, as `SocketSync` sends it. */
const sendSync = (connection, message) => connection.send({ ...message, n: connection.n });

export class FakeObject {
  version = 1;
  /** The schema version of its code. */
  schema = SCHEMA;
  /** The newest protocol it speaks; 1 as an object of the release before. */
  speaks = 2;
  life = "harness-life";
  /** Called after each page of a snapshot is sent, with its number. */
  betweenPages = null;
  /** Snapshots answered in pages, among `snapshots`. */
  paged = 0;
  /** Role by person; anyone else is an editor. */
  roles = new Map();
  cards = new Map();
  removed = [];
  connections = new Set();
  /** Sockets opened, snapshots served and catch-up requests answered. */
  sockets = 0;
  snapshots = 0;
  catchUps = 0;
  /** Mutations wait unrun while true; `release()` runs them in order. */
  holdMutations = false;
  held = [];
  /** Methods refused with `forbidden`, as if the rows had changed. */
  refuse = new Set();
  /** Receipts: `<person> <mutation ID>` → { value, version }. */
  receipts = new Map();
  /** Every mutation run (repeats answered from a receipt aren't), with how it ended. */
  runs = [];
  /** Every `mut` received, repeats included. */
  received = [];

  constructor(cards = []) {
    for (const row of cards) this.cards.set(row[0], row);
  }

  label(person) {
    return `${this.schema}:${this.roles.get(person) ?? "editor"}`;
  }

  rows(ids = [...this.cards.keys()]) {
    return { columns: COLUMNS, ids, rows: ids.map((id) => this.cards.get(id)) };
  }

  connect(connection) {
    this.sockets++;
    this.connections.add(connection);
  }

  disconnect(connection) {
    this.connections.delete(connection);
  }

  /** It is deployed with another schema: every socket drops, and what it held back never ran. */
  deploy(schema) {
    this.schema = schema;
    this.held.length = 0;
    this.holdMutations = false;
    for (const connection of [...this.connections]) connection.drop();
  }

  receive(connection, message) {
    switch (message.t) {
      case "auth":
        return connection.send({ t: "authOk", now: Date.now() });
      case "mut":
        this.received.push({ person: connection.person, id: message.id, method: message.method });
        return this.mutate(connection, message);
      case "rows": {
        if (connection.synced === null) return connection.send({ t: "error", error: { code: "bad_message" } });
        const found = message.ids.filter((id) => this.cards.has(id));
        return sendSync(connection, {
          t: "delta",
          from: this.version,
          to: this.version,
          tables: [{ table: "cards", upsert: this.rows(found), remove: message.ids.filter((id) => !this.cards.has(id)) }],
          applied: [],
        });
      }
      case "sync":
        connection.synced = null;
        if (message.protocol > this.speaks) return connection.send({ t: "error", error: { code: "unavailable" } });
        connection.n = message.n;
        for (const answer of this.answerSync(connection.person, message)) sendSync(connection, answer);
        if (this.isCatchUp(connection.person, message)) connection.synced = this.version;
        return;
      default:
        return;
    }
  }

  isCatchUp(person, message) {
    if (message.life && message.life !== this.life) return false;
    return message.version !== null && message.schema === this.label(person) && message.version <= this.version;
  }

  /** What a `sync` gets: a snapshot to fetch, or one delta from the device's version with every row as it is now. */
  answerSync(person, message) {
    if (!this.isCatchUp(person, message)) return [{ t: "snapshot", path: `/live/board/${encodeURIComponent(this.name)}/snapshot`, schema: this.label(person) }];
    const from = message.version;
    return [
      {
        t: "delta",
        from,
        to: this.version,
        tables: [{ table: "cards", upsert: this.rows(), remove: this.removed.filter((entry) => entry.at > from).map((entry) => entry.id) }],
        applied: [],
        ...(message.protocol >= 2 && !message.life ? { life: this.life } : {}),
      },
    ];
  }

  /** A catch-up request: the messages a socket's `sync` would get, keeping nothing. */
  catchUp(person, message) {
    this.catchUps++;
    return this.answerSync(person, message);
  }

  snapshot(person) {
    this.snapshots++;
    return { schema: this.label(person), version: this.version, ...(this.speaks >= 2 ? { life: this.life } : {}), tables: [{ table: "cards", ...this.rows() }] };
  }

  /** The same in pages of one row: the text of each line, with time between two for a browser to read the first. */
  async *snapshotLines(person) {
    this.snapshots++;
    this.paged++;
    const line = (value, first = false) => `${first ? "[" : ","}${JSON.stringify(value)}\n`;
    yield line({ t: "start", schema: this.label(person), version: this.version, life: this.life }, true);
    let after = "";
    for (let page = 1; ; page++) {
      const id = [...this.cards.keys()].sort().find((each) => each > after);
      if (id === undefined) break;
      const text = line({ t: "rows", table: "cards", ...this.rows([id]) });
      after = id;
      // In two pieces, which a reader has to put together.
      yield text.slice(0, 20);
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield text.slice(20);
      await new Promise((resolve) => setTimeout(resolve, 5));
      this.betweenPages?.(page);
    }
    yield line({ t: "end", version: this.version });
    yield "]";
  }

  /** Runs a mutation, answers a repeat from its receipt, or holds it back. */
  mutate(connection, message) {
    const receipt = this.receipts.get(`${connection.person} ${message.id}`);
    if (receipt) return connection.send({ t: "mutResult", id: message.id, value: receipt.value, version: receipt.version });
    if (this.holdMutations) return void this.held.push({ connection, message });
    const outcome = this.run(connection.person, message);
    if ("error" in outcome) return connection.send({ t: "error", id: message.id, error: outcome.error });
    connection.send({ t: "mutResult", id: message.id, value: outcome.value, version: outcome.version });
  }

  /** A confirmed write over HTTP, as a host's own route takes it, with the same receipts. */
  call(person, { id, method, args }) {
    const receipt = this.receipts.get(`${person} ${id}`);
    if (receipt) return { status: 200, body: receipt };
    const outcome = this.run(person, { id, method, args, now: Date.now() });
    return "error" in outcome ? { status: 409, body: outcome } : { status: 200, body: outcome };
  }

  /** Runs the held mutations, in order, for sockets still open. */
  release() {
    this.holdMutations = false;
    for (const { connection, message } of this.held.splice(0)) if (this.connections.has(connection)) this.mutate(connection, message);
  }

  /** cards.ts's two instant mutations, in one "transaction": commit, deltas, receipt. */
  run(person, message) {
    const args = message.args ?? {};
    const body = typeof args.body === "string" ? args.body.trim() : "";
    const id = typeof args.id === "string" ? args.id : "";
    const refuse = (code) => {
      this.runs.push({ person, mutation: message.id, method: message.method, card: id, ok: false, code });
      return { error: { code } };
    };
    if (this.refuse.has(message.method)) return refuse("forbidden");
    if (!body) return refuse("invalid_args");
    let row;
    let value;
    if (message.method === "cards.create") {
      if (!UUID.test(id)) return refuse("invalid_args");
      if (this.cards.has(id)) return refuse("conflict");
      row = [id, person, body, 0];
      value = { id, createdAt: message.now };
    } else if (message.method === "cards.setBody") {
      const card = this.cards.get(id);
      if (!card) return refuse("not_found");
      if (card[1] !== person) return refuse("forbidden");
      row = [id, card[1], body, card[3]];
      value = { id, body };
    } else return refuse("unknown_method");
    this.commit({ upsert: [row] }, { person, id: message.id });
    this.runs.push({ person, mutation: message.id, method: message.method, card: id, ok: true });
    this.receipts.set(`${person} ${message.id}`, { value, version: this.version });
    return { value, version: this.version };
  }

  /** Commits a change and sends every synced socket its delta; `applied` names a write in its person's deltas. */
  commit({ upsert = [], remove = [] }, applied) {
    const from = this.version;
    this.version++;
    for (const row of upsert) this.cards.set(row[0], row);
    for (const id of remove) {
      this.cards.delete(id);
      this.removed.push({ id, at: this.version });
    }
    const ids = upsert.map((row) => row[0]);
    for (const connection of this.connections) {
      if (connection.synced === null) continue;
      sendSync(connection, {
        t: "delta",
        from: connection.synced ?? from,
        to: this.version,
        tables: [{ table: "cards", upsert: { columns: COLUMNS, ids, rows: upsert }, remove }],
        applied: applied && applied.person === connection.person ? [applied.id] : [],
        changed: ["cards"],
      });
      connection.synced = this.version;
    }
  }
}

/**
 * Starts the server on 127.0.0.1:`port` (0: any free port). `serve(dirs)`
 * switches the build it serves: the page from the first directory, other
 * files from the first that has them, so a deploy can keep the previous
 * build's worker files.
 */
export async function startServer({ dirs, port = 0, cards = [] }) {
  let roots = dirs;
  const objects = new Map();
  const object = (name) => {
    let found = objects.get(name);
    if (!found) {
      found = new FakeObject(cards);
      found.name = name;
      objects.set(name, found);
    }
    return found;
  };
  const sockets = new Set();
  const requests = [];

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const answer = (status, body) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    const route = url.pathname.match(ROUTE_PATH);
    if (route) {
      const token = request.headers.authorization?.replace(/^Bearer /, "");
      const person = token ? personOf(token) : null;
      if (!person) return answer(401, { error: { code: "unauthenticated" } });
      const target = object(decodeURIComponent(route[1]));
      if (route[2] === "snapshot") {
        if (target.speaks < 2 || !acceptsPages(request.headers.accept)) return answer(200, target.snapshot(person));
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return void (async () => {
          for await (const text of target.snapshotLines(person)) response.write(text);
          response.end();
        })();
      }
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const body = JSON.parse(text || "{}");
        if (route[2] === "catch-up") return answer(200, target.catchUp(person, body));
        const done = target.call(person, body);
        answer(done.status, done.body);
      });
      return;
    }
    const wanted = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const candidates = wanted === "/index.html" ? roots.slice(0, 1) : roots;
    const file = candidates
      .map((root) => [root, path.resolve(root, `.${wanted}`)])
      .find(([root, full]) => full.startsWith(`${path.resolve(root)}${path.sep}`) && existsSync(full) && statSync(full).isFile())?.[1];
    requests.push({ path: url.pathname, found: Boolean(file) });
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(response);
  });

  server.on("upgrade", (request, socket) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const match = url.pathname.match(OBJECT_PATH);
    const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((part) => part.trim());
    const token = protocols.find((part) => part.startsWith("bearer."))?.slice("bearer.".length);
    const person = token ? personOf(token) : null;
    const key = request.headers["sec-websocket-key"];
    if (!match || !person || !key || !protocols.includes(SOCKET_PROTOCOL)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${SOCKET_PROTOCOL}\r\n\r\n`,
    );
    sockets.add(socket);
    const target = object(decodeURIComponent(match[1]));
    let open = true;
    const connection = {
      person,
      synced: null,
      send: (message) => open && socket.write(frame(0x1, Buffer.from(JSON.stringify(message)))),
      drop: () => socket.destroy(),
    };
    target.connect(connection);
    const gone = () => {
      if (open) target.disconnect(connection);
      open = false;
      sockets.delete(socket);
    };
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const read = readFrame(buffered);
        if (!read) break;
        buffered = buffered.subarray(read.length);
        if (read.opcode === 0x1) {
          const text = read.payload.toString("utf8");
          if (text === "ping") socket.write(frame(0x1, Buffer.from("pong")));
          else if (open) target.receive(connection, JSON.parse(text));
        } else if (read.opcode === 0x8) {
          if (open) socket.end(frame(0x8, read.payload.subarray(0, 2)));
          gone();
        } else if (read.opcode === 0x9) socket.write(frame(0xa, read.payload));
      }
    });
    socket.on("close", gone);
    socket.on("error", gone);
  });

  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    object,
    /** Files asked for, and whether they were found. */
    requests,
    /** Serves another build from now on (a deploy, or a rollback). */
    serve(next) {
      roots = next;
    },
    /** Forgets every object (between browsers). */
    reset() {
      objects.clear();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** An unmasked frame, as a server sends. */
function frame(opcode, payload) {
  const length = payload.length;
  let head;
  if (length < 126) head = Buffer.from([0x80 | opcode, length]);
  else if (length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** One whole (masked, unfragmented) client frame from the front of `buffer`, or null for more bytes. */
function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) for (let index = 0; index < payload.length; index++) payload[index] ^= buffer[maskOffset + (index % 4)];
  return { opcode, payload, length: offset + length };
}
