import { DurableObject } from "cloudflare:workers";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import {
  createSyncTables,
  nextPruneDelay,
  PRUNE_INTERVAL_MS,
  pruneChanges,
  raiseVersion,
  readReceipt,
  RECEIPT_KEEP_MS,
  writeOfAnotherLife,
  writeTooOld,
  readSnapshot,
  reconcileTriggers,
  recordReceipt,
  snapshotStream,
  SocketSync,
  syncState,
  type SocketSyncState,
  type SyncSource,
} from "@rowtide/sync/cloudflare";
import { parseSyncClientMessage, SyncRefusal, type Json, type WireError } from "@rowtide/sync/core";
import { isExpired, TokenError, verifyToken } from "./auth";
import {
  drizzleSql,
  Refusal,
  schemaVersionOf,
  syncCallerFor,
  tableNames,
  type Db,
  type Method,
  type MethodContext,
  type ObjectDefinition,
  type Schema,
} from "./define";
import { CLOSE_OTHER_PERSON, CLOSE_TOKEN_EXPIRED, PING, PONG, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "./protocol";
import type { Caller } from "./tokens";
import { trackedStorage, type Tracked } from "./tracking";

/**
 * The examples' Durable Object: the authoritative copy of one object's
 * rows. The application owns it. Rowtide supplies the parts it is built
 * from: the change log and its triggers, visibility, snapshots, receipts
 * and delivery to sockets.
 *
 * - **Start.** Run the migrations, create the sync tables, then reconcile
 *   the change-log triggers with the rules.
 * - **Sockets.** `fetch` verifies the token from the subprotocol and
 *   accepts a hibernating WebSocket. Its attachment holds the socket's ID,
 *   the verified caller and the path, which is what `SocketSync` reads.
 * - **Writes.** A mutation runs in one transaction: raise the version, run
 *   the handler, record the receipt. After the commit, `afterCommit` sends
 *   each synced socket what its role may see.
 * - **Retries.** A mutation ID that was recorded is answered from its
 *   record, so a write sent twice runs once.
 * - **Reads.** `snapshot` and `catchUp` answer the two HTTP routes beside
 *   the socket. `call` runs one query or confirmed mutation over HTTP.
 */

export type ObjectEnv = { TOKEN_SECRET: string };

type Attachment = { socketId: string; caller: Caller; path: string; sync?: SocketSyncState };

/** How long a mutation's record is kept: a device offline for longer has dropped the write itself. */
const RECEIPT_MS = RECEIPT_KEEP_MS;
/** A device's clock is believed within this of the server's. */
const CLOCK_TRUST_MS = 2 * 60_000;

export type Answer = { ok: true; value: Json; version: number } | { ok: false; error: WireError };

export class SyncObject<S extends Schema, E extends ObjectEnv = ObjectEnv> extends DurableObject<E> {
  readonly #definition: ObjectDefinition<S>;
  readonly #db: Db<S>;
  readonly #sync: SocketSync<SQL, Db<S>, Caller>;
  readonly #tables: string[];
  #tracked: Tracked | null = null;
  #name: string;

  constructor(ctx: DurableObjectState, env: E, definition: ObjectDefinition<S>) {
    super(ctx, env);
    this.#definition = definition;
    this.#name = ctx.id.name ?? "";
    this.#tables = tableNames(definition.schema);
    this.#db = drizzle(
      trackedStorage(ctx.storage, this.#tables, () => this.#tracked),
      { schema: definition.schema },
    );
    // Answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    // #region quickstart-start
    void ctx.blockConcurrencyWhile(async () => {
      this.#name ||= (await ctx.storage.get<string>("name")) ?? "";
      ctx.storage.transactionSync(() => {
        this.#migrate();
        createSyncTables(ctx.storage.sql);
        reconcileTriggers(ctx.storage, definition.sync);
      });
    });
    // #endregion quickstart-start
    const source: SyncSource<SQL, Db<S>> = { db: this.#db, sql: ctx.storage.sql, rules: definition.sync, build: drizzleSql };
    this.#sync = new SocketSync<SQL, Db<S>, Caller>({
      ctx,
      source,
      schemaVersion: () => schemaVersionOf(definition),
      kind: definition.kind,
      objectName: () => this.#name,
      callerOf: (caller) => syncCallerFor(definition.sync, { db: this.#db, caller, objectName: this.#name }),
      isExpired: (caller) => isExpired(caller),
      closeExpired: (ws) => this.#close(ws, CLOSE_TOKEN_EXPIRED, "token expired"),
      wireError,
      report: (error, phase) => console.error(`${definition.kind} sync failed in ${phase}`, error instanceof Error ? error.message : "unknown error"),
    });
  }

  /** Applies the migrations that haven't run, in order, each once. */
  #migrate() {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS _migrations (tag TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    const done = new Set(
      sql
        .exec<{ tag: string }>("SELECT tag FROM _migrations")
        .toArray()
        .map((row) => row.tag),
    );
    for (const entry of this.#definition.migrations.journal.entries) {
      if (done.has(entry.tag)) continue;
      const text = this.#definition.migrations.migrations[`m${String(entry.idx).padStart(4, "0")}`] ?? "";
      for (const statement of text.split("--> statement-breakpoint")) if (statement.trim()) sql.exec(statement);
      sql.exec("INSERT INTO _migrations (tag, at) VALUES (?, ?)", entry.tag, Date.now());
    }
  }

  /** The object's name is part of every URL that reaches it; kept for a wake that has no request. */
  #named(name: string) {
    if (this.#name === name) return;
    this.#name = name;
    void this.ctx.storage.put("name", name);
  }

  // ---- Sockets ------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((value) => value.trim());
    if (!protocols.includes(SOCKET_PROTOCOL)) return new Response("Unsupported protocol", { status: 400 });
    const token = protocols.find((value) => value.startsWith(TOKEN_PROTOCOL_PREFIX))?.slice(TOKEN_PROTOCOL_PREFIX.length);
    let caller: Caller;
    try {
      caller = await verifyToken(this.env.TOKEN_SECRET, token);
    } catch {
      return new Response("Unauthorized", { status: 401 });
    }
    const path = new URL(request.url).pathname;
    this.#named(decodeURIComponent(path.split("/")[3] ?? ""));
    const pair = new WebSocketPair();
    const socketId = crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], [socketId]);
    pair[1].serializeAttachment({ socketId, caller, path } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": SOCKET_PROTOCOL } });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const attachment = ws.deserializeAttachment() as Attachment;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Record<string, unknown>;
      if (typeof message !== "object" || message === null || typeof message.t !== "string") throw new Error("not a message");
    } catch {
      return send(ws, { t: "error", error: { code: "bad_message" } });
    }
    if (message.t === "auth") return this.#refresh(ws, attachment, message.token);
    // A tab that missed its refresh reconnects with a fresh token and sends this again.
    if (isExpired(attachment.caller)) return this.#close(ws, CLOSE_TOKEN_EXPIRED, "token expired");
    if (message.t === "mut") {
      const { id, method, args, now, life } = message;
      if (typeof id !== "string" || typeof method !== "string") return send(ws, { t: "error", error: { code: "bad_message" } });
      const answer = this.#mutate(attachment.caller, method, (args ?? null) as Json, id, { now: typeof now === "number" ? now : undefined, life });
      return send(ws, answer.ok ? { t: "mutResult", id, value: answer.value, version: answer.version } : { t: "error", id, error: answer.error });
    }
    try {
      this.#sync.receive(ws, parseSyncClientMessage(message));
    } catch {
      send(ws, { t: "error", error: { code: "bad_message" } });
    }
  }

  async webSocketClose(ws: WebSocket) {
    this.#forget(ws);
  }

  async webSocketError(ws: WebSocket) {
    this.#forget(ws);
  }

  /** A fresh token on an open socket. One for another person closes it. */
  async #refresh(ws: WebSocket, attachment: Attachment, token: unknown) {
    let caller: Caller;
    try {
      caller = await verifyToken(this.env.TOKEN_SECRET, typeof token === "string" ? token : null);
    } catch {
      return send(ws, { t: "error", error: { code: "unauthenticated" } });
    }
    if (caller.identity !== attachment.caller.identity) return this.#close(ws, CLOSE_OTHER_PERSON, "token is for another person");
    // Read again: a commit during the check may have moved the socket's sync state.
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), caller } satisfies Attachment);
    // `now` is this object's clock: a device learns its offset from it.
    send(ws, { t: "authOk", exp: caller.exp, now: Date.now() });
  }

  #close(ws: WebSocket, code: number, reason: string) {
    this.#forget(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  #forget(ws: WebSocket) {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment) this.#sync.forget(attachment.socketId);
  }

  // ---- HTTP beside the socket -----------------------------------------------

  /** `GET /live/<kind>/<name>/snapshot`: the caller's whole replica as JSON, read and sent a page at a time for a device that asks so. */
  async snapshot(token: string | null, name: string, pages = false): Promise<{ ok: true; body: string | ReadableStream<Uint8Array> } | { ok: false; error: WireError }> {
    return this.#verified(token, name, (verified) => {
      const { sync } = this.#definition;
      const source: SyncSource<SQL, Db<S>> = { db: this.#db, sql: this.ctx.storage.sql, rules: sync, build: drizzleSql };
      const caller = () => syncCallerFor(sync, { db: this.#db, caller: verified, objectName: name });
      const schemaVersion = () => schemaVersionOf(this.#definition);
      if (!pages) return { ok: true as const, body: JSON.stringify(readSnapshot(source, caller(), schemaVersion)) };
      const report = (error: unknown) => console.error(`${this.#definition.kind} snapshot failed`, error instanceof Error ? error.message : "unknown error");
      return { ok: true as const, body: snapshotStream(source, { caller, schemaVersion, report }) };
    });
  }

  /** `POST /live/<kind>/<name>/catch-up`: what a socket's `sync` would get now, for a returning replica whose socket is still opening. */
  async catchUp(token: string | null, name: string, body: string, path: string): Promise<{ ok: true; body: string } | { ok: false; error: WireError }> {
    return this.#verified(token, name, (caller) => {
      // A body that isn't JSON, or isn't a sync message, is the caller's mistake, as on the socket.
      let message: ReturnType<typeof parseSyncClientMessage>;
      try {
        message = parseSyncClientMessage(JSON.parse(body) as Record<string, unknown>);
      } catch {
        throw new Refusal("bad_message");
      }
      if (message.t !== "sync") throw new Refusal("bad_message");
      return { ok: true as const, body: JSON.stringify(this.#sync.catchUp(caller, message, path)) };
    });
  }

  /** `POST /api/<kind>/<name>/call`: one query, or one confirmed mutation with its client-chosen ID. */
  async call(token: string | null, name: string, request: { method: string; args: Json; mutationId?: string }): Promise<Answer> {
    const answer = await this.#verified<Answer>(token, name, (caller) => {
      const method = this.#method(request.method);
      if (method.type === "mutation") return this.#mutate(caller, request.method, request.args, request.mutationId ?? crypto.randomUUID(), {});
      const value = method.run(this.#context(caller, Date.now()), request.args);
      return { ok: true, value, version: syncState(this.ctx.storage.sql).version };
    });
    return answer;
  }

  async #verified<T>(token: string | null, name: string, run: (caller: Caller) => T): Promise<T | { ok: false; error: WireError }> {
    try {
      const caller = await verifyToken(this.env.TOKEN_SECRET, token);
      this.#named(name);
      return run(caller);
    } catch (error) {
      return { ok: false, error: wireError(error) };
    }
  }

  // ---- Methods --------------------------------------------------------------

  #method(name: string): Method<S> {
    const method = Object.hasOwn(this.#definition.methods, name) ? this.#definition.methods[name] : undefined;
    if (!method) throw new Refusal("unknown_method");
    return method;
  }

  #context(caller: Caller, now: number): MethodContext<S> {
    return { db: this.#db, caller, now, objectName: this.#name, onServer: true };
  }

  /**
   * Runs a mutation once. The version is raised first, so the triggers log
   * every row the handler writes under it, and the receipt is written in
   * the same transaction: a retry after a lost answer finds it.
   */
  #mutate(caller: Caller, name: string, args: Json, id: string, device: { now?: number; life?: unknown }): Answer {
    const { sql } = this.ctx.storage;
    const deviceNow = device.now;
    const tracked: Tracked = { read: new Set(), written: new Set() };
    let version: number;
    let value: Json;
    try {
      const method = this.#method(name);
      if (method.type !== "mutation") throw new Refusal("unknown_method");
      // #region quickstart-mutate
      const recorded = readReceipt(sql, caller.identity, id);
      if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
      const serverNow = Date.now();
      // Older than the receipts are kept, or made before the object started over: it may have run already, and its receipt would be gone.
      if (writeTooOld(deviceNow, serverNow, RECEIPT_MS) || writeOfAnotherLife(sql, device.life)) throw new Refusal("conflict");
      // An instant write keeps the time the person made it, when the device's clock is believable.
      const now = method.instant && deviceNow !== undefined && Math.abs(deviceNow - serverNow) <= CLOCK_TRUST_MS ? deviceNow : serverNow;
      ({ version, value } = this.ctx.storage.transactionSync(() => {
        const raised = raiseVersion(sql, serverNow);
        this.#tracked = tracked;
        try {
          const result = method.run(this.#context(caller, now), args);
          recordReceipt(sql, caller.identity, id, result, raised, serverNow, RECEIPT_MS);
          return { version: raised, value: result };
        } finally {
          this.#tracked = null;
        }
      }));
      // #endregion quickstart-mutate
    } catch (error) {
      if (!(error instanceof Refusal)) console.error(`${this.#definition.kind}.${name} failed`, error instanceof Error ? error.message : "unknown error");
      return { ok: false, error: wireError(error) };
    }
    // After the commit and before the caller's answer: every synced socket gets what its role may see.
    // #region quickstart-mutate
    const written = [...tracked.written].filter((table) => this.#tables.includes(table));
    this.#sync.afterCommit(new Map(written.map((table) => [table, { table }])), version, written.sort());
    // #endregion quickstart-mutate
    void this.#schedulePrune();
    return { ok: true, value, version };
  }

  // ---- Change-log pruning -----------------------------------------------------

  async #schedulePrune() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.#definition.sync.catchUpWindowMs);
  }

  // #region setup-alarm
  async alarm() {
    const window = this.#definition.sync.catchUpWindowMs;
    // A run that fails is tried again tomorrow: thrown, it would be retried a few times and then never.
    let delay: number | null = PRUNE_INTERVAL_MS;
    try {
      const { more } = pruneChanges(this.ctx.storage, Date.now(), window);
      delay = nextPruneDelay(this.ctx.storage.sql, Date.now(), window, more);
    } catch (error) {
      console.error("Pruning the change log failed", error instanceof Error ? error.message : "unknown error");
    }
    if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  // #endregion setup-alarm
}

function send(ws: WebSocket, message: Record<string, unknown>) {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The socket closed; its device catches up when it reconnects.
  }
}

/** A refusal keeps its code. Anything else is `internal`, with no detail. */
export function wireError(error: unknown): WireError {
  if (error instanceof Refusal) return { code: error.code, ...(error.message !== error.code ? { data: error.message } : {}) };
  if (error instanceof SyncRefusal) return { code: error.code };
  if (error instanceof TokenError) return { code: error.reason === "expired" ? "token_expired" : "unauthenticated" };
  return { code: "internal" };
}
