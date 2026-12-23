import { env, runInDurableObject } from "cloudflare:test";
import { objectLife, raiseVersion, reconcileTriggers, SocketSync, syncState } from "@rowtide/sync/cloudflare";
import { syncReplicaSchema } from "@rowtide/sync/core";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect } from "vitest";
import { issueToken } from "../../examples/shared/auth";
import { drizzleSql, schemaVersionOf, syncCallerFor } from "../../examples/shared/define";
import { SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../../examples/shared/protocol";
import { wireError } from "../../examples/shared/sync-object";
import { ADMIN, cardsDefinition, cardsSchema } from "./definitions.mjs";

/** Helpers for the server tests: tokens, calls, and sockets as a tab holds them. */

export const EDITOR = "editor1";
export const READER = "reader1";
export const OTHER = "reader2";

const BINDINGS = { cards: "CARDS", notes: "NOTES", plain: "PLAIN", simulated: "SIMULATED" };

/** An object stub by kind and name. */
export const objectOf = (name, kind = "cards") => {
  const namespace = env[BINDINGS[kind]];
  return namespace.get(namespace.idFromName(name));
};

/** A token the examples' Worker accepts; `now` in the past makes an expired one. */
export const tokenFor = (userId, now = Date.now()) => issueToken(env.TOKEN_SECRET, userId, now);

/** The replica label for a role of the cards definition. */
export const label = (role, definition = cardsDefinition) => syncReplicaSchema(schemaVersionOf(definition), role);

export const inObject = (name, run, kind = "cards") => runInDurableObject(objectOf(name, kind), (_instance, state) => run(state));
export const versionOf = (name, kind = "cards") => inObject(name, (state) => syncState(state.storage.sql).version, kind);

export const lifeOf = (name, kind = "cards") => inObject(name, (state) => objectLife(state.storage.sql), kind);

/** One query or confirmed mutation over the object's RPC, as the examples' `POST /api/<kind>/<name>/call` makes it. */
export const call = async (name, userId, method, args, mutationId = crypto.randomUUID(), kind = "cards") =>
  objectOf(name, kind).call(await tokenFor(userId), name, { method, args, mutationId });

export function value(answer) {
  if (!answer.ok) throw new Error(`refused: ${JSON.stringify(answer.error)}`);
  return answer.value;
}

/** Sets or removes (null) a member's role, as the admin. */
export const setMember = async (name, userId, role) => value(await call(name, ADMIN, "members.set", { identity: userId, role }));

/** A live socket as a tab holds one, with the messages it received. */
export class TestSocket {
  messages = [];
  closed = null;
  #waiters = [];

  constructor(ws) {
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (event) => {
      if (event.data === "pong") return;
      this.messages.push(JSON.parse(event.data));
      this.#wake();
    });
    ws.addEventListener("close", (event) => {
      this.closed = { code: event.code, reason: event.reason };
      this.#wake();
    });
  }

  #wake() {
    for (const waiter of this.#waiters.splice(0)) waiter();
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  /** Waits until a received message matches, and takes it. */
  async next(t, id, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.messages.findIndex((message) => message.t === t && (id === undefined || message.id === id));
      if (index >= 0) return this.messages.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`No ${t} message${id ? ` for ${id}` : ""}; got ${JSON.stringify(this.messages)}`);
      await new Promise((resolve) => {
        this.#waiters.push(resolve);
        setTimeout(resolve, 20);
      });
    }
  }

  /**
   * Waits until the object has handled everything sent before: a socket
   * handles its messages in order, and a mutation of an unknown method is
   * answered with an error under its ID, writing nothing.
   */
  async settle() {
    const id = `settle-${crypto.randomUUID()}`;
    this.send({ t: "mut", id, method: "settle.none", args: {} });
    expect((await this.next("error", id)).error.code).toBe("unknown_method");
  }

  close() {
    if (!this.closed) this.ws.close(1000, "done");
  }
}

/** Opens a socket to an object as the examples' tab does: the token in the second subprotocol. */
export async function openSocket(name, userId, kind = "cards") {
  const token = await tokenFor(userId);
  const response = await objectOf(name, kind).fetch(
    new Request(`https://rowtide.test/live/${kind}/${name}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${token}` },
    }),
  );
  if (response.status !== 101 || !response.webSocket) throw new Error(`The socket was refused with ${response.status}`);
  return new TestSocket(response.webSocket);
}

/** Takes every message the object sent before it handled this point (deltas go out with their commit). */
export async function drain(socket) {
  await socket.settle();
  return socket.messages.splice(0);
}

/** The object a test works on, and its own sockets, closed after the test. */
export function testObject(prefix) {
  let count = 0;
  const sockets = [];
  const object = {
    name: "",
    next() {
      object.name = `${prefix}-${++count}`;
      return object.name;
    },
    async open(userId) {
      const socket = await openSocket(object.name, userId);
      sockets.push(socket);
      return socket;
    },
    /** A socket whose device holds a replica at the current version and has caught up. */
    async synced(userId, role) {
      const socket = await object.open(userId);
      const at = await versionOf(object.name);
      socket.send({ t: "sync", protocol: 1, schema: label(role), version: at });
      expect(await socket.next("delta")).toEqual({ t: "delta", from: at, to: at, tables: [], applied: [] });
      expect(await drain(socket)).toEqual([]);
      return socket;
    },
    closeAll() {
      for (const socket of sockets.splice(0)) socket.close();
    },
    version: () => versionOf(object.name),
    inObject: (run) => inObject(object.name, run),
    call: (userId, method, args, mutationId) => call(object.name, userId, method, args, mutationId),
    mutate: async (method, args, mutationId) => value(await call(object.name, EDITOR, method, args, mutationId)),
    setMember: (userId, role) => setMember(object.name, userId, role),
  };
  return object;
}

/** The seed most tests start from: an editor, two readers, a reader's card with a hint and a tag, the other's card and a comment. */
export async function seedCards(object, { archived = false } = {}) {
  await object.setMember(EDITOR, "editor");
  await object.setMember(READER, "reader");
  await object.setMember(OTHER, "reader");
  await object.mutate("cards.add", { id: "a", body: "dog", owner: READER, hint: "canine", tags: ["pet"] });
  if (archived) await object.mutate("cards.add", { id: "b", body: "cat", owner: READER, archived: true, tags: ["pet"] });
  await object.mutate("cards.add", { id: "c", body: "house", owner: OTHER, tags: ["home"] });
  await object.mutate("comments.add", { cardId: "a", body: "good" });
}

export const tableOf = (delta, table) => delta.tables.find((change) => change.table === table);

/** `serving(object)`: the object's rows served by `rules` to sockets of `people`, each synced; `run` commits, and what each was sent since comes back. */
export const serving = (object) => (rules, people, run, { protocol = 2, limits, from } = {}) =>
  object.inObject((state) => {
    const { sql } = state.storage;
    reconcileTriggers(state.storage, rules);
    const db = drizzle(state.storage, { schema: cardsSchema });
    const definition = { ...cardsDefinition, sync: rules };
    const sockets = people.map((userId, index) => {
      let attachment = { socketId: `s${index}`, caller: { userId, identity: userId, exp: Date.now() / 1000 + 600 }, path: "/live/cards/x" };
      const ws = { readyState: 1, sent: [], take: () => true, deserializeAttachment: () => structuredClone(attachment), serializeAttachment: (next) => void (attachment = structuredClone(next)) };
      ws.send = (text) => {
        const message = JSON.parse(text);
        if (!ws.take(message)) throw new Error("too large");
        ws.sent.push(message);
      };
      return ws;
    });
    const create = () => new SocketSync({
      ctx: { getWebSockets: (id) => sockets.filter((ws) => id === undefined || ws.deserializeAttachment().socketId === id) },
      source: { db, sql, rules, build: drizzleSql },
      schemaVersion: () => schemaVersionOf(definition),
      kind: "cards",
      objectName: () => "x",
      callerOf: (caller) => syncCallerFor(rules, { db, caller, objectName: "x" }),
      isExpired: () => false,
      closeExpired: () => undefined,
      wireError,
      report: (error, phase) => {
        if (!/couldn't be sent/.test(error.message)) throw error;
        void phase;
      },
      limits,
    });
    let sync = create();
    const role = (ws) => syncCallerFor(rules, { db, caller: ws.deserializeAttachment().caller, objectName: "x" }).role;
    const ask = (ws, version, more = {}) =>
      sync.receive(ws, { t: "sync", protocol, schema: syncReplicaSchema(schemaVersionOf(definition), role(ws)), version, n: 1, life: objectLife(sql), ...more });
    for (const ws of sockets) ask(ws, from ?? syncState(sql).version);
    if (from === undefined) for (const ws of sockets) ws.sent.length = 0;
    const commit = (table, text, ...bindings) => {
      const at = state.storage.transactionSync(() => {
        const raised = raiseVersion(sql, Date.now());
        sql.exec(text, ...bindings);
        return raised;
      });
      sync.afterCommit(new Map([[table, { table }]]), at, [table]);
    };
    /** It left memory: only SQLite and the attachments are left. */
    const sleep = () => void (sync = create());
    run?.({ commit, sql, state, sockets, receive: (ws, message) => sync.receive(ws, message), sync, ask, sleep });
    return { sent: sockets.map((ws) => ws.sent), counters: sync.counters };
  });
