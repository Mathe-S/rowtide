import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { DurableObject } from "cloudflare:workers";
import { acceptsPages, MAX_MUTATION_ID_LENGTH, parseSyncClientMessage, type Json, type ScopeRef, type SyncIdentity, type WireError } from "../../core/index.js";
import {
  createSyncTables,
  explainRow,
  nextPruneDelay,
  PRUNE_INTERVAL_MS,
  pruneChanges,
  raiseVersion,
  readReceipt,
  readSnapshot,
  RECEIPT_KEEP_MS,
  reconcileTriggers,
  recordReceipt,
  snapshotStream,
  SocketSync,
  storageRefuses,
  syncState,
  tablesReachingRules,
  writeOfAnotherLife,
  writeTooOld,
  type RowExplanation,
  type SocketSyncHost,
  type SocketSyncState,
  type SyncSource,
} from "../../cloudflare/index.js";
import {
  CLOSE_OTHER_PERSON,
  CLOSE_TOKEN_EXPIRED,
  CLOSE_TRY_LATER,
  drizzleSql,
  isExpired,
  methodOf,
  PING,
  PONG,
  Refusal,
  schemaVersionOf,
  SOCKET_PROTOCOL,
  syncCallerFor,
  tableNames,
  tokenOf,
  trackedStorage,
  wireError,
  withDependencies,
  type Caller,
  type Db,
  type Method,
  type MethodContext,
  type Methods,
  type ObjectDefinition,
  type Schema,
  type Tracked,
} from "../index.js";
import { migrate } from "./migrate.js";
import { rulesProblem } from "./rule-check.js";
import { answered, isLocal, MAX_CALL_BYTES, MAX_CATCH_UP_BYTES, refused, routeOf, saysTooLarge, textWithin, TOO_LARGE } from "./routes.js";
import { schemaProblem } from "./schema-check.js";
import { visibleStatements, type AskedStatements, type RewriteStatement } from "./visible-statements.js";

/**
 * The Durable Object of a described object (`defineObject`): the
 * authoritative copy of its rows, and everything around them.
 *
 * - **Start.** Run the migrations, create the sync tables, then reconcile
 *   the change-log triggers with the rules.
 * - **Requests.** `fetch` answers all of `/live/<kind>/<name>`: the socket,
 *   `/snapshot`, `/catch-up` and `/call`. A Worker may also call `snapshot`,
 *   `catchUp` and `call` over RPC.
 * - **Sockets.** The token comes in a subprotocol. The WebSocket hibernates;
 *   its attachment holds its ID, the verified caller and the path, which is
 *   what `SocketSync` reads.
 * - **Queries.** One that a replica can't answer reads here what the caller's
 *   role may see, as in the replica (`visibleStatements`).
 * - **Writes.** A mutation runs in one transaction: raise the version, run
 *   the handler, record the receipt. After the commit, `afterCommit` sends
 *   each synced socket what its role may see.
 * - **Retries.** A mutation ID that was recorded is answered from its
 *   record, so a write sent twice runs once.
 * - **A storage that refuses everything**, past the account's spending limit,
 *   say. Any answer would end the write on its device, so there is none: the
 *   socket closes (`CLOSE_TRY_LATER`), what still comes on it is left, and the
 *   device sends its writes again on the next one, in order.
 * - **Pruning** uses the object's alarm.
 */

/** Checks a token: the caller it names, or null. It may throw a `Refusal`, such as `token_expired`. */
export type Verify<Env> = (token: string, env: Env) => Promise<Caller | null> | Caller | null;

export type SyncObjectOptions<S extends Schema, Env> = {
  verify: Verify<Env>;
  /**
   * A check only the server makes, in a write's transaction and before its
   * method: throw a `Refusal` to turn it down. It is for what must not reach
   * a browser, where the method itself runs too: limits, a list of words, a
   * secret rule. A device that ran the write first undoes it. `args` are
   * the method's, checked: null for one that takes none.
   *
   * It can't be async: a transaction doesn't wait. One that answers a promise
   * fails every write. What it needs from `env`, look up in the Worker (`allow`).
   * (`void` alone would take an async function too.)
   */
  guard?(ctx: Omit<MethodContext<S>, "role"> & { role: string | null }, write: { method: string; args: Json }, env: Env): void | undefined;
  /** Hears what failed; no message holds row data. `console.error` when left out. */
  report?(error: unknown, phase: string): void;
  /** Share of catch-ups after which a device is offered a comparison of its replica with the rows here (`SocketSyncHost.checks`). */
  checks?: number;
  limits?: SocketSyncHost<SQL, Db<S>, Caller>["limits"];
  /** What a call may take, over HTTP and on the socket: 1 MB when left out. Give `syncWorker` the same. All of it is in the object's memory at once. */
  maxCallBytes?: number;
};

type Attachment = { socketId: string; caller: Caller; path: string; sync?: SocketSyncState };

/** What a `rows` message may take: 5,000 IDs of 1,000 characters, and what JSON adds to them. */
const MAX_ROWS_MESSAGE = 8 * 1024 * 1024;

/** The object's name in its storage. Under `name`, where it was, a subclass may keep something of its own. */
const NAME_KEY = "rowtide:name";

/** What a request hears while the storage refuses: a page keeps what it shows, and may ask again. */
const UNAVAILABLE: WireError = { code: "unavailable" };

/** A write keeps its device's time when that is at most this long ago. */
const CLOCK_TRUST_MS = 2 * 60_000;

/** A promise has no place in a transaction. */
type InOneTurn<T> = T extends PromiseLike<unknown> ? "It runs in a transaction, which can't wait: it can't be async" : unknown;

/** `tables`: those a query read, so that a page asks again only for a change to one of them. */
export type Answer =
  | { ok: true; value: Json; version: number; tables?: string[] }
  /** `ran` false, of a mutation: it hasn't run under this ID before either, so one sent again surely didn't. */
  | { ok: false; error: WireError; ran?: false };
type Body<T> = { ok: true; body: T } | { ok: false; error: WireError };
export type Call = { method: string; args: Json; mutationId?: string };

export class SyncObject<S extends Schema = Schema, Env = unknown> extends DurableObject<Env> {
  readonly #definition: ObjectDefinition<S>;
  readonly #options: SyncObjectOptions<S, Env>;
  readonly #db: Db<S>;
  readonly #source: SyncSource<SQL, Db<S>>;
  readonly #sync: SocketSync<SQL, Db<S>, Caller>;
  readonly #tables: string[];
  readonly #schemaVersion: string;
  #tracked: Tracked | null = null;
  /** While a query runs: makes its statements read only what the caller may see. */
  #narrowed: RewriteStatement | null = null;
  readonly #asked: AskedStatements = new Map();
  /** While `roleOf` runs. */
  #derivingRole = false;
  /** Something async was called in a transaction: what is left of it still runs, and must not write. */
  #straying = false;
  /** By table without a change log, the tables whose writes can write it by a foreign key; null until a write needs it. */
  #cascades: Map<string, ReadonlySet<string>> | null = null;
  #name: string;
  #nameKept = false;
  /** What the developer forgot: a migration, or another `rulesRevision`. */
  #problem: string | null = null;
  #pruneAsked = false;

  constructor(ctx: DurableObjectState, env: Env, definition: ObjectDefinition<S>, options: SyncObjectOptions<S, Env>) {
    super(ctx, env);
    this.#definition = definition;
    this.#options = options;
    this.#name = ctx.id.name ?? "";
    this.#tables = tableNames(definition.schema);
    this.#schemaVersion = schemaVersionOf(definition);
    const storage = {
      sql: {
        exec: (query: string, ...given: unknown[]) => {
          const { statement, bindings } = this.#narrowed?.(query, given) ?? { statement: query, bindings: given };
          return ctx.storage.sql.exec(statement, ...bindings);
        },
      },
      transactionSync: <T>(closure: () => T) => ctx.storage.transactionSync(closure),
    } as DurableObjectStorage;
    this.#db = drizzle(
      trackedStorage(
        storage,
        this.#tables,
        () => this.#tracked,
        (written) => this.#mayWrite(written),
      ),
      { schema: definition.schema },
    ) as unknown as Db<S>;
    // Answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    const rules = withDependencies(this.#db, definition.sync, this.#tables, (error) => this.#report(error, "definition"));
    void ctx.blockConcurrencyWhile(async () => {
      // The name in its address, which a host may map to another ID; the same before the first request as after it.
      const kept = await ctx.storage.get<unknown>([NAME_KEY, "name"]);
      this.#nameKept = kept.has(NAME_KEY);
      this.#name = [kept.get(NAME_KEY), kept.get("name")].find((name) => typeof name === "string") ?? this.#name;
      ctx.storage.transactionSync(() => {
        migrate(ctx.storage.sql, definition.migrations);
        createSyncTables(ctx.storage.sql);
        reconcileTriggers(ctx.storage, definition.sync);
        this.#problem = schemaProblem(ctx.storage.sql, definition.schema) ?? rulesProblem(ctx.storage, this.#db, rules, this.#schemaVersion);
      });
      if (this.#problem) this.#report(new Error(this.#problem), "definition");
    });
    this.#source = { db: this.#db, sql: ctx.storage.sql, rules, build: drizzleSql };
    this.#sync = new SocketSync<SQL, Db<S>, Caller>({
      ctx,
      source: this.#source,
      schemaVersion: () => this.#schemaVersion,
      kind: definition.kind,
      objectName: () => this.#name,
      callerOf: (caller) => this.#withRole(caller),
      isExpired: (caller) => isExpired(caller),
      closeExpired: (ws) => this.#close(ws, CLOSE_TOKEN_EXPIRED, "token expired"),
      closeTryLater: (ws) => this.#close(ws, CLOSE_TRY_LATER, "try again later"),
      wireError,
      report: (error, phase) => this.#report(error, phase),
      checks: options.checks,
      limits: options.limits,
    });
  }

  /** The object's database, for a subclass. Read with it; write with `write`, or no device hears of it. */
  protected get db(): Db<S> {
    return this.#db;
  }

  /** The object's name, as in its address. */
  protected get objectName(): string {
    return this.#name;
  }

  #report(error: unknown, phase: string) {
    if (this.#options.report) this.#options.report(error, phase);
    else console.error(`${this.#definition.kind} failed in ${phase}: ${error instanceof Error ? error.message : "unknown error"}`);
  }

  #withRole(caller: Caller) {
    this.#derivingRole = true;
    try {
      return syncCallerFor(this.#definition.sync, { db: this.#db, caller, objectName: this.#name });
    } finally {
      this.#derivingRole = false;
    }
  }

  /** Stops a statement that writes where no device would hear of it. */
  #mayWrite(written: readonly string[]) {
    if (!written.length) return;
    if (this.#derivingRole) throw new Error(`roleOf writes ${written.join(", ")}, but it only reads: it runs whenever rows are sent. Add a person in a mutation for \`anyone\``);
    if (this.#straying && !this.#tracked) throw new Error(`${written.join(", ")} written after the transaction was over: what runs in one can't be async`);
  }

  /** What `run` answers, unless that is a promise, or a Drizzle query that never ran: it fails the transaction it is in. */
  #inOneTurn<T>(what: string, run: () => T): T {
    const value = run();
    if (typeof (value as { then?: unknown } | null | undefined)?.then !== "function") return value;
    this.#straying = true;
    // How it ends says nothing more. Not `then`: that would start a query.
    if (value instanceof Promise) value.catch(() => undefined);
    throw new Error(
      `${what} answered a promise, but it runs in a transaction, which can't wait: nothing it did is kept. ` +
        "Take out `async` and `await`, end each Drizzle query with .all(), .get() or .run(), and do what must wait before the call.",
    );
  }

  /** The object's name is part of every address that reaches it; kept for a wake that has no request. */
  #named(name: string) {
    if (this.#nameKept && this.#name === name) return;
    this.#name = name;
    this.#nameKept = true;
    void this.ctx.storage.put(NAME_KEY, name);
  }

  // ---- Requests ---------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = routeOf(url.pathname);
    if (!route || route.kind !== this.#definition.kind) return new Response("Not found", { status: 404 });
    // On the developer's machine a forgotten migration or revision stops them; anywhere else it is reported at every start.
    if (this.#problem && isLocal(url)) return refused({ code: "internal", data: this.#problem });
    const token = tokenOf(request.headers);
    const { action, name } = route;
    const maxCallBytes = this.#options.maxCallBytes ?? MAX_CALL_BYTES;
    if (saysTooLarge(request, route, maxCallBytes)) return refused(TOO_LARGE);
    if (action === "socket" && request.method === "GET") return this.#socket(request, token, name, url.pathname);
    if (action === "snapshot" && request.method === "GET") return answered(await this.snapshot(token, name, acceptsPages(request.headers.get("accept"))));
    if (action === "catch-up" && request.method === "POST") {
      const text = await textWithin(request, MAX_CATCH_UP_BYTES);
      return text === null ? refused(TOO_LARGE) : answered(await this.catchUp(token, name, text, route.path));
    }
    if (action === "call" && request.method === "POST") {
      const text = await textWithin(request, maxCallBytes);
      if (text === null) return refused(TOO_LARGE);
      const body = parsed(text) as { method?: unknown; args?: Json; mutationId?: unknown } | null;
      if (typeof body?.method !== "string") return refused({ code: "invalid_args" });
      const mutationId = typeof body.mutationId === "string" ? body.mutationId : undefined;
      const answer = await this.call(token, name, { method: body.method, args: body.args ?? null, mutationId });
      return answer.ok ? Response.json(answer, { headers: { "cache-control": "no-store" } }) : refused(answer.error, answer.ran);
    }
    return new Response("Not found", { status: 404 });
  }

  /** The caller's whole replica as JSON, read and sent a page at a time for a device that asks so. */
  async snapshot(token: string | null, name: string, pages = false): Promise<Body<string | ReadableStream<Uint8Array>>> {
    return this.#verified(token, name, (verified) => {
      const caller = () => this.#withRole(verified);
      const schemaVersion = () => this.#schemaVersion;
      if (!pages) return { ok: true as const, body: JSON.stringify(readSnapshot(this.#source, caller(), schemaVersion)) };
      return { ok: true as const, body: snapshotStream(this.#source, { caller, schemaVersion, report: (error) => this.#report(error, "snapshot") }) };
    });
  }

  /** What a socket's `sync` would get now, for a returning replica whose socket is still opening. `path` is the socket's. */
  async catchUp(token: string | null, name: string, body: string, path: string): Promise<Body<string>> {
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

  /** One query, or one confirmed mutation with its client-chosen ID. */
  async call(token: string | null, name: string, { method: called, args, mutationId }: Call): Promise<Answer> {
    return this.#verified<Answer>(token, name, (caller) => {
      const method = this.#method(called);
      if (method.type === "mutation") {
        const answer = this.#mutate(caller, called, args, mutationId ?? crypto.randomUUID(), {});
        if (!answer) return { ok: false, error: UNAVAILABLE };
        // It looked for a receipt first.
        return answer.ok ? answer : { ...answer, ran: false };
      }
      return { ok: true, ...this.#read(called, method, caller, args), version: syncState(this.ctx.storage.sql).version };
    });
  }

  async #verify(token: string | null | undefined): Promise<Caller> {
    const caller = token ? await this.#options.verify(token, this.env) : null;
    if (!caller) throw new Refusal("unauthenticated");
    if (isExpired(caller)) throw new Refusal("token_expired");
    return caller;
  }

  async #verified<T>(token: string | null, name: string, run: (caller: Caller) => T): Promise<T | { ok: false; error: WireError }> {
    try {
      const caller = await this.#verify(token);
      this.#named(name);
      return run(caller);
    } catch (error) {
      const wire = this.#refusal(error, "request");
      return { ok: false, error: wire.code === "internal" && storageRefuses(this.ctx.storage.sql) ? UNAVAILABLE : wire };
    }
  }

  /** What the caller hears of a failure; one that is no refusal is reported, as they hear only `internal`. */
  #refusal(error: unknown, phase: string): WireError {
    const wire = wireError(error);
    if (wire.code === "internal") this.#report(error, phase);
    return wire;
  }

  // ---- Sockets ------------------------------------------------------------------

  async #socket(request: Request, token: string | null, name: string, path: string): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((value) => value.trim());
    if (!offered.includes(SOCKET_PROTOCOL)) return new Response("Unsupported protocol", { status: 400 });
    let caller: Caller;
    try {
      caller = await this.#verify(token);
    } catch (error) {
      return refused(this.#refusal(error, "socket"));
    }
    this.#named(name);
    const pair = new WebSocketPair();
    const socketId = crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], [socketId]);
    pair[1].serializeAttachment({ socketId, caller, path } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": SOCKET_PROTOCOL } });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    // What was on its way as the object closed the socket still comes: a write among it mustn't run ahead of one that got no answer.
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) return;
    const attachment = ws.deserializeAttachment() as Attachment;
    // The message is here already: what counts is what parsing it would add, for which its characters do.
    const size = typeof data === "string" ? data.length : data.byteLength;
    const isRows = typeof data === "string" && data.startsWith('{"t":"rows"');
    const max = this.#options.maxCallBytes ?? MAX_CALL_BYTES;
    if (size > (isRows ? Math.max(max, MAX_ROWS_MESSAGE) : max)) return send(ws, { t: "error", ...idOf(data), error: TOO_LARGE });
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
      if (!answer) return this.#close(ws, CLOSE_TRY_LATER, "try again later");
      return send(ws, answer.ok ? { t: "mutResult", id, value: answer.value, version: answer.version } : { t: "error", id, error: answer.error });
    }
    try {
      this.#sync.receive(ws, parseSyncClientMessage(message));
    } catch {
      send(ws, { t: "error", error: { code: "bad_message" } });
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.#forget(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.#forget(ws);
  }

  /** A fresh token on an open socket. One for another person closes it. */
  async #refresh(ws: WebSocket, attachment: Attachment, token: unknown) {
    let caller: Caller;
    try {
      caller = await this.#verify(typeof token === "string" ? token : null);
    } catch (error) {
      return send(ws, { t: "error", error: this.#refusal(error, "refresh") });
    }
    if (caller.identity !== attachment.caller.identity || caller.userId !== attachment.caller.userId) return this.#close(ws, CLOSE_OTHER_PERSON, "token is for another person");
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

  // ---- Methods ------------------------------------------------------------------

  #method(name: string): Method<S> {
    const method = methodOf(this.#definition, name);
    if (!method) throw new Refusal("unknown_method");
    return method;
  }

  #context(method: Method<S>, caller: Caller, now: number): MethodContext<S> {
    const role = this.#withRole(caller)?.role ?? null;
    if (role === null ? !method.anyone : method.only && !method.only.includes(role)) throw new Refusal("forbidden");
    return { db: this.#db, caller, role: role as string, now, objectName: this.#name, onServer: true };
  }

  /** Runs a query over what the caller may see, or over every row when it is the server's alone. One that writes is a mistake no device would hear of: it is undone and reported. */
  #read(name: string, method: Extract<Method<S>, { type: "query" }>, caller: Caller, args: Json): { value: Json; tables: string[] } {
    const tracked: Tracked = { read: new Set(), written: new Set() };
    return this.ctx.storage.transactionSync(() => {
      this.#tracked = tracked;
      try {
        const context = this.#context(method, caller, Date.now());
        const role = context.role as string | null;
        if (!method.server) this.#narrowed = visibleStatements(this.#source, this.#tables, role === null ? null : { userId: caller.userId, identity: caller.identity, role }, name, this.#asked);
        const value = this.#inOneTurn(name, () => method.run(context, args));
        if (tracked.written.size) throw new Error(`${name} is a query, but it writes ${[...tracked.written].join(", ")}: make it a mutation`);
        // A write to one of these can change which rows it is given.
        const behind = method.server ? [] : [...tracked.read].flatMap((table) => this.#source.rules.tables.get(table)?.dependsOn ?? []);
        return { value, tables: [...new Set([...tracked.read, ...behind])].sort() };
      } finally {
        this.#tracked = null;
        this.#narrowed = null;
      }
    });
  }

  /** Runs `write` in one transaction under a new version, noting the tables it writes. */
  #transaction<T>(write: (version: number) => T): { version: number; value: T; tables: string[] } {
    const tracked: Tracked = { read: new Set(), written: new Set() };
    return this.ctx.storage.transactionSync(() => {
      // Raised first, so the triggers log every row written under it.
      const version = raiseVersion(this.ctx.storage.sql, Date.now());
      this.#tracked = tracked;
      try {
        const value = write(version);
        return { version, value, tables: this.#writtenIn(version, tracked.written) };
      } finally {
        this.#tracked = null;
      }
    });
  }

  /** The tables a transaction wrote: those its statements name, and those written by a foreign key or a trigger, which the log has or a cascade says. */
  #writtenIn(version: number, named: ReadonlySet<string>): string[] {
    const { sql } = this.ctx.storage;
    const logged = this.#definition.sync.tables;
    const unnamed = this.#tables.filter((table) => logged.has(table) && !named.has(table));
    const found = sql.exec<{ name: string }>(
      "SELECT value AS name FROM json_each(?) WHERE EXISTS (SELECT 1 FROM _changes WHERE version = ? AND tbl = value)",
      JSON.stringify(unnamed),
      version,
    );
    const written = new Set([...named, ...found.toArray().map(({ name }) => name)]);
    if (!this.#cascades) {
      const lower = (names: Iterable<string>) => new Set([...names].map((name) => name.toLowerCase()));
      this.#cascades = new Map(this.#tables.filter((table) => !logged.has(table)).map((table) => [table, lower(tablesReachingRules(sql, [table]))]));
    }
    for (const [table, reaching] of this.#cascades) if ([...written].some((name) => reaching.has(name.toLowerCase()))) written.add(table);
    return this.#tables.filter((table) => written.has(table)).sort();
  }

  /** After the commit, and before the writer hears of it: every synced socket gets what its role may see. */
  #committed({ version, tables }: { version: number; tables: string[] }) {
    this.#sync.afterCommit(new Map(tables.map((table) => [table, { table }])), version, tables);
    void this.#schedulePrune();
  }

  /**
   * Runs a mutation once. Its receipt is written in the same transaction: a
   * retry after a lost answer finds it. Null when the storage refuses: the
   * write hasn't run now, and whether it ran before can't be looked up.
   */
  #mutate(caller: Caller, name: string, args: Json, id: string, device: { now?: number; life?: unknown }): Answer | null {
    const { sql } = this.ctx.storage;
    let looked = false;
    try {
      const method = this.#method(name);
      if (method.type !== "mutation") throw new Refusal("unknown_method");
      if (id.length === 0 || id.length > MAX_MUTATION_ID_LENGTH) throw new Refusal("invalid_args");
      const recorded = readReceipt(sql, caller.identity, id);
      looked = true;
      if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
      const serverNow = Date.now();
      // Older than the receipts are kept, or made before the object started over: it may have run already, and its receipt would be gone.
      if (writeTooOld(device.now, serverNow, RECEIPT_KEEP_MS) || writeOfAnotherLife(sql, device.life)) throw new Refusal("conflict");
      // An instant write keeps the time it showed the person, when it is sent within two minutes. Never a time ahead: it would sort above what others write next.
      const now = method.instant && device.now !== undefined && serverNow - device.now <= CLOCK_TRUST_MS ? Math.min(device.now, serverNow) : serverNow;
      const done = this.#transaction((version) => {
        const context = this.#context(method, caller, now);
        const checked = method.check ? method.check(args) : args;
        this.#inOneTurn("guard", () => this.#options.guard?.(context, { method: name, args: checked }, this.env));
        const value = this.#inOneTurn(name, () => method.run(context, args));
        recordReceipt(sql, caller.identity, id, value, version, serverNow, RECEIPT_KEEP_MS);
        return value;
      });
      this.#committed(done);
      return { ok: true, value: done.value, version: done.version };
    } catch (error) {
      const wire = this.#refusal(error, `method ${name}`);
      // Before that, nothing of the application's has run that could have failed.
      if (wire.code === "internal" && (!looked || storageRefuses(sql))) return null;
      return { ok: false, error: wire };
    }
  }

  /** Writes from the server's own code (a subclass's RPC method, say), in one transaction; every device is sent what it may see. */
  protected write<T>(run: (db: Db<S>) => T & InOneTurn<T>): T {
    const done = this.#transaction(() => this.#inOneTurn("The function given to `write`", () => run(this.#db)));
    this.#committed(done);
    return done.value;
  }

  /**
   * Why a person sees a row, or doesn't (`explainRow`), with the role this
   * object derives for them. The answer says whether a row is there, and
   * whose rule keeps it from them: decide who may ask before you call it.
   */
  protected explainRow(person: SyncIdentity, table: string, id: string, options: { scopes?: readonly ScopeRef[] } = {}): RowExplanation {
    // No token is at hand: the question isn't theirs.
    return explainRow(this.#source, this.#withRole({ ...person, exp: Number.MAX_SAFE_INTEGER }), table, id, options);
  }

  // ---- Change-log pruning -------------------------------------------------------

  async #schedulePrune() {
    if (this.#pruneAsked) return;
    this.#pruneAsked = true;
    // After the code that wrote: an alarm that it sets is there by then, and kept.
    await new Promise((resolve) => setTimeout(resolve));
    this.#pruneAsked = false;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.#definition.sync.catchUpWindowMs);
  }

  /** Prunes the change log and sets the next run. A subclass with an alarm of its own calls `prune` from it and sets the sooner of the two. */
  override async alarm(): Promise<void> {
    const delay = this.prune();
    if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  /** Prunes the change log once; answers how long until the next run is due, or null when there is nothing left to prune. */
  protected prune(): number | null {
    const window = this.#definition.sync.catchUpWindowMs;
    try {
      const { more } = pruneChanges(this.ctx.storage, Date.now(), window);
      return nextPruneDelay(this.ctx.storage.sql, Date.now(), window, more);
    } catch (error) {
      // Tried again tomorrow: a failure thrown from an alarm would be retried a few times and then never.
      this.#report(error, "pruning");
      return PRUNE_INTERVAL_MS;
    }
  }
}

export type SyncObjectClass<S extends Schema, Env> = new (ctx: DurableObjectState, env: Env) => SyncObject<S, Env>;

/** The Durable Object class of a described object. Export it from the Worker, or extend it. */
export function syncObject<S extends Schema, M extends Methods<S>, Env = unknown>(definition: ObjectDefinition<S, M>, options: SyncObjectOptions<S, Env>): SyncObjectClass<S, Env> {
  return class extends SyncObject<S, Env> {
    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env, definition as unknown as ObjectDefinition<S>, options);
    }
  };
}

/** What a body says, or null when it isn't JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The ID of a write too large to read, from where a device puts it, so that it ends and those behind it go on. */
function idOf(data: string | ArrayBuffer): { id?: string } {
  const start = typeof data === "string" ? data.slice(0, 300) : new TextDecoder().decode(data.slice(0, 300));
  const id = /^\{"t":"mut","id":"([^"\\]{1,200})"/.exec(start)?.[1];
  return id === undefined ? {} : { id };
}

function send(ws: WebSocket, message: Record<string, unknown>) {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The socket closed; its device catches up when it reconnects.
  }
}
