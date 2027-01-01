import { drizzle } from "drizzle-orm/durable-sqlite";
import { deviceStorage } from "../../src/browser/wasm-storage.ts";
import * as cloudflare from "../../src/cloudflare/index.ts";
import * as core from "../../src/core/index.ts";
import { migrate } from "../../src/drizzle/cloudflare/migrate.ts";
import { schemaProblem } from "../../src/drizzle/cloudflare/schema-check.ts";
import { drizzleSql, Refusal, syncCallerFor, tableNames, trackedStorage } from "../../src/drizzle/index.ts";
import { CLOSE_TOKEN_EXPIRED, CLOSE_TRY_LATER, PING, PONG, readToken, TOKEN_PROTOCOL_PREFIX } from "../support/transport/app.mjs";
import * as previous from "../support/previous.mjs";
import { cardsSchema } from "../workers/definitions.mjs";
import { argsIn, identityOf, inParts, MAY_SEE, RELEASES, RELEASES_IN_PARTS, syncBefore } from "./definition.mjs";

/**
 * The object of a simulated run: the package's server code and the
 * kit's parts over SQLite WebAssembly, in the order the kit's object uses it
 * (src/drizzle/cloudflare/sync-object.ts), with its sockets on lanes. It can sleep,
 * be wiped, go back to a backup, be deployed with the release before this
 * one and have a storage that refuses, and checks every message as it is sent:
 * a device gets nothing its person may not see.
 */

/** Its server code: this one's, and the release's before (test/support/previous.mjs). */
const BUILDS = { now: { ...cloudflare, ...core }, before: { ...previous.cloudflare, ...previous.core } };

const NAMES = tableNames(cardsSchema);
const CLOCK_TRUST_MS = 2 * 60_000;
/** Another host's object may run these; the example's doesn't. */
const CLOSE_RESTORED = 1012;
const WRITES = /^\s*(insert|update|delete|replace|create|drop|alter)\b/i;

/** What the storage throws past its account's limits. */
class StorageRefused extends Error {}

const keysOf = (scopes = []) => new Set(scopes.map(core.scopeKey));

export class SimObject {
  sockets = new Set();
  /** How often each write ran, in the rows as they are now. */
  ran = new Map();
  /** Every write that ever ran, also in rows that are gone (a wipe, a restore). */
  everRan = new Set();
  /** The object's life each write ran in; left out by a build that doesn't look at it. */
  ranIn = new Map();
  /** Writes refused because their receipts may be gone: they may have run. */
  tooOld = new Set();
  /** What went wrong, for the run to end with. */
  problems = [];
  #backup = null;
  #tracked = null;
  /** The cards each person ever owned, and those their devices ever asked for by ID. */
  #owned = new Map();
  #asked = new Map();
  #visible = new Map();
  #sockets = 0;
  #messages = 0;
  /** Rises when the rows change without a new version (a restore, a wipe). */
  life = 0;
  /** Its storage refuses every statement, or those that write, once `after` more of them have run; null while it works. */
  refusing = null;
  /** Its storage as it is and a Drizzle over it, for the run to look through: those refuse nothing. */
  #whole = null;
  #looks = null;
  /** What was asked of the object, in order, and what it sent for each: for a real one to answer the same (trace.mjs). */
  trace = [];

  constructor(world, sqlite3, { skew = 0, numbers = true, build = "now", pages = null, limits, checks = 0, unsent = [], parts = false, releases = parts ? RELEASES_IN_PARTS : RELEASES, name = "home", counts }) {
    /** Whether it sends its cards in parts, and by socket, the parts its device asked for. */
    this.parts = parts;
    this.releases = releases;
    this.kind = releases[1].definition.kind;
    this.name = name;
    this.world = world;
    this.sqlite3 = sqlite3;
    this.skew = skew;
    this.build = build;
    /** Off for the build before when it doesn't number what it sends, as older ones didn't. */
    this.numbers = numbers;
    /** What a page of a snapshot holds at most, or null for a host that sends each whole. */
    this.pages = pages;
    /** What a delta and a catch-up may hold, small enough for a run to reach. */
    this.limits = limits;
    this.checks = checks;
    /** Which of the messages sent, counted from the first, the socket doesn't take; the same row isn't refused twice, which stops a replica. */
    this.unsent = new Set(unsent);
    this.refusedOnce = new Set();
    this.counts = counts;
    this.path = `/live/${this.kind}/${name}`;
    this.#open(null);
  }

  /** The owner of each card, for the parts it is in. */
  #owners() {
    return new Map(this.db.selectArrays("SELECT id, owner FROM cards"));
  }

  /** Which of a table's visible rows are in these parts, by ID. */
  within(parts, table, rows) {
    if (!this.parts) return rows;
    const owners = this.#owners();
    return new Map(
      [...rows].filter(([id]) => {
        const card = table === "card_tags" ? JSON.parse(id)[0] : id;
        return inParts(parts, table, card, owners.get(card));
      }),
    );
  }

  /** Which release of the application it runs (`RELEASES`). */
  release = 1;

  get schemaVersion() {
    return this.releases[this.release].schemaVersion;
  }

  get rules() {
    return this.build === "now" ? this.releases[this.release].definition.sync : syncBefore;
  }

  get engine() {
    return BUILDS[this.build];
  }

  now(run) {
    return this.world.bySkew(this.skew, run);
  }

  #open(bytes) {
    const { sqlite3 } = this;
    this.db?.close();
    this.db = new sqlite3.oo1.DB(":memory:", "c");
    if (bytes) {
      const pointer = sqlite3.wasm.allocFromTypedArray(bytes);
      const flags = sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
      this.db.checkRc(sqlite3.capi.sqlite3_deserialize(this.db.pointer, "main", pointer, bytes.byteLength, bytes.byteLength, flags));
    }
    this.db.exec("PRAGMA foreign_keys = ON");
    this.#whole = deviceStorage(sqlite3, this.db);
    this.#looks = drizzle(this.#whole, { schema: cardsSchema });
    this.storage = {
      transactionSync: this.#whole.transactionSync,
      sql: {
        exec: (statement, ...bindings) => {
          this.#mayRefuse(statement);
          return this.#whole.sql.exec(statement, ...bindings);
        },
      },
    };
    this.life++;
    this.#visible.clear();
    this.start();
  }

  /** The object's constructor: after a deploy, a sleep or a crash. Only SQLite and the sockets' attachments are left. */
  start() {
    const { createSyncTables, reconcileTriggers, SocketSync, UnsentMessageError } = this.engine;
    this.now(() => {
      const { sql } = this.storage;
      // One that a rollback of the release leaves behind stays, as in a real object.
      this.storage.transactionSync(() => migrate(sql, this.releases[this.release].definition.migrations));
      const missing = schemaProblem(sql, cardsSchema);
      if (missing) this.problems.push(["object", missing]);
      createSyncTables(sql);
      reconcileTriggers(this.storage, this.rules);
      const db = drizzle(
        trackedStorage(this.storage, NAMES, () => this.#tracked),
        { schema: cardsSchema },
      );
      this.source = { db, sql, rules: this.rules, build: drizzleSql };
      this.sync = new SocketSync({
        ctx: { getWebSockets: (tag) => [...this.sockets].filter((ws) => tag === undefined || ws.tag === tag) },
        source: this.source,
        schemaVersion: () => this.schemaVersion,
        kind: this.kind,
        objectName: () => this.name,
        callerOf: (caller) => this.callerOf(caller, db),
        isExpired: (caller) => this.#expired(caller),
        closeExpired: (ws) => ws.end(CLOSE_TOKEN_EXPIRED, "token expired"),
        closeTryLater: (ws) => this.#tryLater(ws),
        wireError: (error) => ({ code: error?.code ?? "internal" }),
        checks: this.checks,
        random: () => 0,
        limits: this.#limitsOf(this.build),
        report: (error, phase) => error instanceof UnsentMessageError || this.refusing || this.problems.push(["object", `${phase}: ${error?.stack ?? error}`]),
      });
    });
  }

  /**
   * The release before cuts a catch-up of over `deltaRows` rows into ranges of
   * versions, and a device cut off after one can miss rows for good. That is
   * known (docs/limitations.md) and was fixed in 0.2.0-beta.3, so here it has
   * its own 500, which no run comes near.
   */
  #limitsOf(build) {
    if (build !== "before" || !this.limits) return this.limits;
    const { deltaRows: _deltaRows, ...limits } = this.limits;
    return limits;
  }

  get version() {
    return cloudflare.syncState(this.#whole.sql).version;
  }

  /** `db`: the object's own when it is the object that asks. */
  callerOf(caller, db = this.#looks) {
    return syncCallerFor(this.rules, { db, caller, objectName: this.name });
  }

  // ---- Its account's limits ----------------------------------------------------

  /** Past them from some statement on. False for the build before, which ends the writes of that time as `internal`. */
  refuse(refusing) {
    if (this.build !== "now" || this.refusing) return false;
    this.refusing = refusing;
    return true;
  }

  recover() {
    const refused = this.refusing;
    this.refusing = null;
    return refused !== null;
  }

  #mayRefuse(statement) {
    const { refusing } = this;
    if (!refusing || (refusing.writes && !WRITES.test(statement)) || refusing.after-- > 0) return;
    refusing.after = 0;
    this.counts.refusedStatements++;
    throw new StorageRefused("Past the account's limits (simulated)");
  }

  /** The platform lets no new request or socket through to an object that may not even read. */
  get outOfReach() {
    return this.refusing !== null && !this.refusing.writes && this.refusing.after <= 0;
  }

  #tryLater(ws) {
    this.counts.triedLater++;
    ws.end(CLOSE_TRY_LATER, "try again later");
  }

  /** The Worker opens a socket in the place of an object that is out of reach, and closes it (`routeSync`). */
  opened(ws) {
    if (this.outOfReach) this.#tryLater(ws);
  }

  #expired(caller) {
    return caller.exp !== undefined && caller.exp * 1000 <= Date.now();
  }

  // ---- Writes ----------------------------------------------------------------

  /** `deviceNow` and `life` as the example's object takes them. Null when the storage refused: no answer then. */
  mutate(caller, name, given, id, deviceNow, life) {
    // A plan's own commits; a device's come as its code wrote them.
    const args = deviceNow === undefined ? argsIn(this.releases[this.release].form, name, given) : given;
    const { readReceipt, recordReceipt, syncState, writeTooOld, writeOfAnotherLife, RECEIPT_KEEP_MS } = this.engine;
    if (deviceNow === undefined) this.#asks({ do: "commit", person: caller.userId, method: name, args, id });
    return this.now(() => {
      const { sql } = this.storage;
      const serverNow = Date.now();
      const tracked = { read: new Set(), written: new Set() };
      let looked = false;
      let done;
      try {
        const recorded = readReceipt(sql, caller.identity, id);
        looked = true;
        if (recorded) {
          const { version } = syncState(sql);
          this.counts.repeated++;
          return { value: recorded.value, version };
        }
        if (writeTooOld(deviceNow, serverNow, RECEIPT_KEEP_MS)) {
          this.tooOld.add(id);
          throw new Refusal("conflict");
        }
        if (writeOfAnotherLife?.(sql, life)) {
          this.counts.otherLife++;
          this.tooOld.add(id);
          throw new Refusal("conflict");
        }
        const method = this.releases[this.release].definition.methods[name];
        // The other release's, which a host's method refuses too.
        if (name === "cards.append" && !args[this.releases[this.release].form === 1 ? "id" : "card"]) throw new Refusal("invalid_args");
        const now = deviceNow !== undefined && Math.abs(deviceNow - serverNow) <= CLOCK_TRUST_MS ? deviceNow : serverNow;
        done = this.storage.transactionSync(() => {
          const version = this.engine.raiseVersion(sql, serverNow);
          this.#tracked = tracked;
          try {
            const value = method.run({ db: this.source.db, caller, now, objectName: this.name, onServer: true }, args) ?? null;
            recordReceipt(sql, caller.identity, id, value, version, serverNow, RECEIPT_KEEP_MS);
            return { value, version };
          } finally {
            this.#tracked = null;
          }
        });
      } catch (error) {
        if (error instanceof Refusal) this.counts.refused++;
        else if (!looked || this.engine.storageRefuses?.(sql)) return null;
        // A key taken or a card gone, which the test's methods leave to SQLite.
        return { error: { code: error instanceof Refusal ? error.code : error instanceof StorageRefused ? "internal" : "conflict" } };
      }
      this.ran.set(id, (this.ran.get(id) ?? 0) + 1);
      this.everRan.add(id);
      if (writeOfAnotherLife) this.ranIn.set(id, cloudflare.objectLife(this.#whole.sql));
      if (this.ran.get(id) > 1) this.problems.push(["ran-twice", `${name} ${id} ran ${this.ran.get(id)} times`]);
      this.#committed(done.version, [...tracked.written]);
      return done;
    });
  }

  /** A host's own statement, outside any method. */
  write(statement, ...bindings) {
    this.now(() => {
      const version = this.storage.transactionSync(() => {
        const raised = this.engine.raiseVersion(this.storage.sql, Date.now());
        this.storage.sql.exec(statement, ...bindings);
        return raised;
      });
      this.#committed(version, ["cards"]);
    });
  }

  #committed(version, written) {
    this.counts.commits++;
    const { sql } = this.#whole;
    for (const { id, owner } of sql.exec("SELECT id, owner FROM cards").toArray()) {
      if (!this.#owned.has(owner)) this.#owned.set(owner, new Set());
      this.#owned.get(owner).add(id);
    }
    // Those a foreign key wrote too, which no statement names.
    const logged = sql.exec("SELECT DISTINCT tbl FROM _changes WHERE version = ?", version).toArray().map(({ tbl }) => tbl);
    const changed = [...new Set([...written, ...logged])].sort();
    this.sync.afterCommit(new Map(changed.map((table) => [table, { table }])), version, changed);
  }

  // ---- What happens to objects ---------------------------------------------------

  prune(windowMs) {
    this.#asks({ do: "prune", windowMs });
    this.now(() => this.engine.pruneChanges(this.storage, Date.now(), windowMs, 3));
  }

  pruneOld() {
    this.prune(core.CATCH_UP_WINDOW_MS);
  }

  /** Every row and the log go, as with `deleteAll()`, and the object starts empty but for who may see it. */
  wipe() {
    this.#endAll();
    const members = this.storage.sql.exec("SELECT identity, role FROM members").toArray();
    this.ran = new Map();
    this.#backup = null;
    this.#open(null);
    for (const { identity, role } of members) this.storage.sql.exec("INSERT INTO members (identity, role) VALUES (?, ?)", identity, role);
  }

  backUp() {
    this.#backup = { bytes: this.sqlite3.capi.sqlite3_js_db_export(this.db), ran: new Map(this.ran) };
  }

  /** Back to the backup, as a host restores an object: versions go on past every one a device can hold. */
  restore() {
    if (!this.#backup) return false;
    this.#endAll();
    this.ran = new Map(this.#backup.ran);
    this.#open(this.#backup.bytes);
    this.now(() => this.engine.restartVersions(this.storage.sql, Date.now()));
    return true;
  }

  /** It leaves memory, and comes back at the next message: to a storage that works, or it couldn't. */
  sleep() {
    this.recover();
    this.#asks({ do: "sleep" });
    this.start();
  }

  /** Another build's code over the same rows; its sockets close, as the platform closes them. False when it runs that one. */
  deploy(build) {
    if (build === this.build) return false;
    this.#endAll();
    this.build = build;
    this.start();
    return true;
  }

  /** The application's next release: another schema over the same rows. False when it runs that. */
  upgrade() {
    if (this.release === 2) return false;
    this.#endAll();
    this.release = 2;
    this.start();
    return true;
  }

  #asks(what) {
    this.trace.push({ ...what, version: this.version, sent: [] });
  }

  #endAll() {
    this.recover();
    for (const ws of [...this.sockets]) ws.end(CLOSE_RESTORED, "starting over");
  }

  // ---- Sockets and requests --------------------------------------------------------

  #tokenCaller(token) {
    const claims = token ? readToken(token) : null;
    if (!claims) return null;
    const caller = { userId: claims.sub, identity: identityOf(claims.sub), exp: claims.exp };
    return this.#expired(caller) ? null : caller;
  }

  /** A socket at the object, or null when it refuses the token. `down` sends to the device, `ended` tells it the socket closed. */
  accept(protocols, down, ended) {
    return this.now(() => {
      const caller = this.#tokenCaller(protocols.find((protocol) => protocol.startsWith(TOKEN_PROTOCOL_PREFIX))?.slice(TOKEN_PROTOCOL_PREFIX.length));
      if (!caller) return null;
      let attachment = null;
      const object = this;
      const ws = {
        tag: `socket-${++this.#sockets}`,
        parts: new Set(),
        send: (data) => {
          if (!this.sockets.has(ws)) throw new Error("The socket is closed");
          if (data === PONG) return down(data);
          const message = JSON.parse(data);
          if (["delta", "visible", "followed", "unfollowed"].includes(message.t) && !message.refused && this.unsent.has(++this.#messages)) {
            const [change] = message.tables ?? [message];
            const same = `${message.t} ${change?.table} ${change?.upsert?.ids[0] ?? change?.remove?.[0]}`;
            if (!this.refusedOnce.has(same)) {
              this.refusedOnce.add(same);
              this.counts.unsent++;
              throw new Error("The message is too large (simulated)");
            }
          }
          this.#check(attachment.caller, message, ws.parts);
          this.trace.at(-1).sent.push([ws.tag, data]);
          if (this.numbers || this.build === "now") return down(data);
          delete message.n;
          down(JSON.stringify(message));
        },
        serializeAttachment: (value) => {
          attachment = structuredClone(value);
        },
        deserializeAttachment: () => structuredClone(attachment),
        get readyState() {
          return object.sockets.has(ws) ? 1 : 3;
        },
        close: (code, reason) => ws.end(code, reason),
        end: (code, reason) => {
          if (!this.sockets.delete(ws)) return;
          this.sync?.forget(ws.tag);
          ended(code, reason);
        },
      };
      ws.serializeAttachment({ socketId: ws.tag, caller, path: this.path });
      this.sockets.add(ws);
      this.#asks({ do: "open", socket: ws.tag, person: caller.userId });
      return ws;
    });
  }

  /** What the device sent on its socket. */
  receive(ws, data) {
    if (!this.sockets.has(ws)) return;
    if (data !== PING) this.#asks({ do: "receive", socket: ws.tag, data });
    this.now(() => {
      if (data === PING) return ws.send(PONG);
      const { caller } = ws.deserializeAttachment();
      const message = JSON.parse(data);
      if (message.t === "auth") {
        const fresh = this.#tokenCaller(message.token);
        if (!fresh) return ws.send(JSON.stringify({ t: "error", error: { code: "unauthenticated" } }));
        ws.serializeAttachment({ ...ws.deserializeAttachment(), caller: fresh });
        return ws.send(JSON.stringify({ t: "authOk", exp: fresh.exp, now: Date.now() }));
      }
      if (this.#expired(caller)) {
        this.counts.expired++;
        return ws.end(CLOSE_TOKEN_EXPIRED, "token expired");
      }
      if (message.t === "mut") {
        const answer = this.mutate(caller, message.method, message.args, message.id, message.now, message.life);
        // The commit may have closed it (a token that ran out).
        if (!this.sockets.has(ws)) return;
        if (!answer) return this.#tryLater(ws);
        return ws.send(
          JSON.stringify(
            answer.error ? { t: "error", id: message.id, error: answer.error } : { t: "mutResult", id: message.id, value: answer.value, version: answer.version },
          ),
        );
      }
      if (!this.numbers && this.build === "before") delete message.n;
      if (message.t === "sync") this.counts[`protocol${message.protocol}`]++;
      if (message.t === "rows") this.#asked.set(caller.identity, new Set([...(this.#asked.get(caller.identity) ?? []), ...message.ids]));
      if (message.t === "sync") ws.parts = keysOf(message.scopes);
      if (message.t === "follow") ws.parts.add(core.scopeKey(message));
      this.sync.receive(ws, this.engine.parseSyncClientMessage(message));
      if (message.t === "unfollow") for (const key of keysOf(message.scopes)) ws.parts.delete(key);
    });
  }

  /** The device's end is gone; the object hears of it now. */
  gone(ws) {
    if (!this.sockets.delete(ws)) return;
    this.#asks({ do: "gone", socket: ws.tag });
    this.sync.forget(ws.tag);
  }

  /** `GET …/snapshot` and `POST …/catch-up`: `{ status, body }`, or `{ status, next }` for a snapshot in pages. */
  request(pathname, token, body, accept) {
    return this.now(() => {
      // The platform's own page.
      if (this.outOfReach) return { status: 500, body: "error code: 1101" };
      const caller = this.#tokenCaller(token);
      if (!caller) return { status: 401, body: { error: { code: "unauthenticated" } } };
      try {
        if (pathname === `${this.path}/snapshot`) {
          if (this.pages && this.engine.acceptsPages?.(accept)) return this.#paged(caller);
          const snapshot = this.engine.readSnapshot(this.source, this.callerOf(caller, this.source.db), () => this.schemaVersion);
          this.counts.snapshots++;
          this.#check(caller, { t: "delta", tables: snapshot.tables.map(({ table, ...upsert }) => ({ table, upsert, remove: [] })) });
          this.#asks({ do: "snapshot", person: caller.userId, answer: JSON.stringify(snapshot) });
          return { status: 200, body: snapshot };
        }
        const messages = this.sync.catchUp(caller, this.engine.parseSyncClientMessage(JSON.parse(body)), this.path);
        for (const message of messages) this.#check(caller, message, keysOf(JSON.parse(body).scopes));
        this.counts.requests++;
        this.#asks({ do: "catch-up", person: caller.userId, body, answer: JSON.stringify(messages) });
        return { status: 200, body: messages };
      } catch (error) {
        return error?.code ? { status: 403, body: { error: { code: error.code } } } : { status: 503, body: { error: { code: "unavailable" } } };
      }
    });
  }

  /** `next()` reads the next line's text, "" once there is none; throws when the object it was asked of is gone. */
  #paged(caller) {
    const { source } = this;
    const lines = this.engine.snapshotLines(source, { caller: () => this.callerOf(caller, source.db), schemaVersion: () => this.schemaVersion, limits: this.pages });
    let ahead = lines.next();
    let text = "[";
    this.counts.paged++;
    const next = () =>
      this.now(() => {
        if (this.source !== source) throw new Error("The object started again");
        if (ahead === null) return "";
        if (ahead.done) return (ahead = null), "]";
        const line = ahead.value;
        if (line.t === "rows") {
          this.counts.pages++;
          const { t: _, table, ...upsert } = line;
          this.#check(caller, { t: "delta", tables: [{ table, upsert, remove: [] }] });
        }
        const sent = `${text}${JSON.stringify(line)}\n`;
        text = ",";
        ahead = undefined;
        return sent;
      });
    // Read when it is sent, so that what is checked is what may be seen then.
    return {
      status: 200,
      next: () => {
        if (ahead === undefined) {
          if (this.source !== source) throw new Error("The object started again");
          ahead = this.now(() => lines.next());
        }
        return next();
      },
    };
  }

  // ---- What each person may see -----------------------------------------------------

  /** The rows of each ruled table the caller may see now: `{ columns, rows: id → row }`. */
  visible(caller) {
    const key = `${caller.identity} ${this.version}`;
    const kept = this.#visible.get(caller.identity);
    if (kept?.key === key) return kept.tables;
    const role = this.db.selectValue("SELECT role FROM members WHERE identity = ?", [caller.identity]);
    const tables = new Map();
    for (const [table, { columns, sql }] of Object.entries(MAY_SEE[role] ?? {})) {
      const rows = this.db.selectArrays(sql, sql.includes("?") ? [caller.identity] : undefined);
      tables.set(table, { columns, rows: new Map(rows.map(([id, ...values]) => [String(id), JSON.stringify(values)])) });
    }
    this.#visible.set(caller.identity, { key, tables });
    return tables;
  }

  /** `parts`: those the device asked for on the socket (`scopeKey`), or none in a snapshot. */
  #check(caller, message, parts = new Set()) {
    const leak = (text) => this.problems.push(["leak", `to ${caller.identity}: ${text} in ${JSON.stringify(message).slice(0, 400)}`]);
    if (message.t === "followed" || message.t === "unfollowed") this.counts[message.refused ? "refusedParts" : message.t]++;
    if (!["delta", "visible", "followed", "unfollowed"].includes(message.t) || message.refused) return;
    this.counts.checked++;
    const tables = new Map([...this.visible(caller)].map(([table, { columns, rows }]) => [table, { columns, rows: this.within(parts, table, rows) }]));
    if (message.t === "visible") {
      for (const [id] of message.rows) if (!tables.get(message.table)?.rows.has(String(id))) leak(`${message.table} ${id} is listed`);
      // The cards a list is about are named in it: someone else's may not be.
      if (message.among && this.callerOf(caller)?.role === "reader")
        for (const id of message.among.ids) if (!this.#knew(caller, id)) leak(`card ${id} is named`);
      return;
    }
    for (const { table, upsert, remove } of message.tables) {
      const now = tables.get(table);
      if (upsert.ids.length && JSON.stringify(upsert.columns) !== JSON.stringify(now?.columns)) leak(`columns of ${table}`);
      upsert.ids.forEach((id, index) => {
        if (now?.rows.get(String(id)) !== JSON.stringify(upsert.rows[index])) leak(`${table} ${id}`);
      });
      // A reader is told of a card leaving only if it was theirs, or if their device named it itself (`rows`).
      if (this.callerOf(caller)?.role === "reader" && table === "cards")
        for (const id of remove) if (!this.#knew(caller, id)) leak(`${table} ${id} is removed`);
    }
  }

  #knew({ identity }, card) {
    return this.#owned.get(identity)?.has(card) || this.#asked.get(identity)?.has(card);
  }
}
