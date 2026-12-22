import {
  all,
  SYNC_PROTOCOL,
  SyncRefusal,
  syncCopySchema,
  tablesDependingOn,
  type ErrorMessage,
  type SyncCaller,
  type SyncClientMessage,
  type SyncIdentity,
  type SyncServerMessage,
  type SyncTableChanges,
  type WireError,
} from "../core/index.js";
import { changedRows, changedScopes, logReaches, syncState, tablesReachingRules, type ChangedRows } from "./change-log.js";
import { appliedReceipts } from "./receipts.js";
import { visibleIds, visibleRows, type SyncSource, type VisibleIds } from "./visible-rows.js";

/**
 * Replicas over the live socket: `sync` and `rows` from a device, and the
 * deltas sent after every commit.
 *
 * - A socket becomes synced when it sends `sync` for a copy the object can
 *   catch up. Its attachment then holds `sync: { v, role, n }`: the version
 *   its copy has been sent up to, the role the copy was built for and the
 *   number the device gave that `sync`, if any. That and SQLite are all a
 *   wake from hibernation needs.
 * - Every `snapshot`, `delta` and `visible` carries that number. A device
 *   that sends `sync` again on an open socket goes back to its saved version,
 *   and what the object sent before it read the new `sync` no longer fits
 *   that copy: the number tells the device which those are.
 * - Who the person is and their role come from the socket's verified token
 *   and the object's own rows (`callerOf`), checked again at every commit. The
 *   copy's label (`syncCopySchema`, schema version and role) that a device
 *   sends only chooses between a snapshot and a catch-up; everything sent is
 *   filtered for the verified role, so a false label can only cost its own
 *   device rows it already held.
 * - A role change replaces the copy with a snapshot rather than reconciling
 *   by `visible`: roles hold different columns, and a kept row would keep the
 *   old role's columns. Losing every role answers `forbidden`.
 * - Every message is filtered by the receiving socket's role. A table the
 *   role has no entry for sends nothing, not even IDs to remove; a removal
 *   names only a row the person could have held (`#sendDelta`).
 *
 * Message order on a socket is the device's guarantee: the deltas of a
 * commit go out before the writer's `mutResult`, and the deltas up to now go
 * out before any `rows` answer.
 *
 * Change notices: the last delta of every commit's pass carries
 * `changed`, the commit's `ChangeNotice` names, even when it holds no rows
 * for this socket; a commit that raised no version still sends one, empty,
 * at the socket's version. A change outside a commit (presence, a relay
 * source) is an empty delta with `changed` alone (`notice`). A `sync`'s
 * catch-up and `rows` answers carry no `changed`: a device asks its `once`
 * queries again after it reconnects anyway.
 */

/** The oldest sync protocol this object speaks; a device below it gets `reload`. */
export const MIN_SYNC_PROTOCOL = 1;
/** Rows (upserts and removals) one `delta` carries at most; a larger change is split. */
export const MAX_DELTA_ROWS = 500;
/** Logged changes beyond which a catch-up reconciles by `visible` instead of replaying deltas. */
export const MAX_CATCH_UP_ROWS = 5_000;

/** A synced socket's state, in its attachment: the version sent up to, the role its copy was built for and the number of its last `sync` (absent for a device that doesn't number them). */
export type SocketSyncState = { v: number; role: string; n?: number };

/** The attachment fields this module reads; the rest (presence, say) is kept as it is. `sync` is null once the socket stopped being synced. */
type SyncAttachment<C> = { socketId: string; caller: C; path?: string; sync?: SocketSyncState | null };

/** What a sync socket is sent. */
export type SyncReply = SyncServerMessage | ErrorMessage;

type Db<Sql> = { values<T extends unknown[]>(query: Sql): T[] };

/** What the object gives its sync sockets. */
export type SocketSyncHost<Sql, D extends Db<Sql>, C extends SyncIdentity> = {
  ctx: DurableObjectState;
  /** The database, rules and SQL builder the rows are read with. */
  source: SyncSource<Sql, D>;
  /** The schema version of the object's migrations and rules. Read once. */
  schemaVersion: () => string;
  /** The socket path's fallback, for a socket opened without one in its attachment. */
  kind: string;
  objectName: () => string;
  /** The verified caller with the role the object derives from its own rows, or null for none. */
  callerOf: (caller: C) => SyncCaller | null;
  isExpired: (caller: C) => boolean;
  /** Closes a socket whose token expired as the object does, forgetting its marks and presence. */
  closeExpired: (ws: WebSocket) => void;
  /** The wire form of a thrown value: the host's refusals keep their code, anything else is `internal`. */
  wireError: (error: unknown) => WireError;
  /** Reports a failure the device only hears as an error. Keep row data out of it. */
  report: (error: unknown, phase: string) => void;
};

/**
 * Where sync messages go: a socket, or one catch-up request (`catchUp`),
 * whose answer is the messages it collected and which keeps no state after.
 */
type Peer<C> = {
  socket: boolean;
  /** The number of the `sync` being answered, put on what is sent. */
  n?: number;
  send(message: SyncReply): void;
  attachment(): SyncAttachment<C> | null;
  store(attachment: SyncAttachment<C>): void;
};

/** Reads shared by every socket in one pass after a commit. */
type Pass = {
  callers: Map<string, SyncCaller | null>;
  changes: Map<string, Map<string, ChangedRows>>;
  scopes: Map<string, Map<string, Map<string, Set<string>>>>;
  counts: Map<number, LogCount[]>;
};
type LogCount = { version: number; n: number };

const newPass = (): Pass => ({ callers: new Map(), changes: new Map(), scopes: new Map(), counts: new Map() });

export class SocketSync<Sql, D extends Db<Sql>, C extends SyncIdentity> {
  readonly #host: SocketSyncHost<Sql, D, C>;
  readonly #source: SyncSource<Sql, D>;
  /** IDs of synced sockets; null after a wake until the attachments are read once. */
  #synced: Set<string> | null = null;
  #schemaVersion: string | null = null;
  /** Dependencies of rules on tables without a rule (no change log), each with the tables whose writes can write it. */
  #unlogged: Map<string, Set<string>> | null = null;
  /** Tables some rule depends on with `own()`. */
  #own: Set<string> | null = null;

  constructor(host: SocketSyncHost<Sql, D, C>) {
    this.#host = host;
    this.#source = host.source;
  }

  /** A device's `sync` or `rows`. */
  receive(ws: WebSocket, message: SyncClientMessage) {
    const attachment = attachmentOf<C>(ws);
    if (!attachment) return;
    const peer = socketPeer<C>(ws, message.t === "sync" ? message.n : attachment.sync?.n);
    this.#guarded(peer, message.t, () => (message.t === "sync" ? this.#sync(peer, attachment, message) : this.#rows(peer, attachment, message)));
  }

  /**
   * What a socket's `sync` would get now, for a verified caller, as one
   * request on the connection the page already has. Nothing is kept: the
   * device still sends `sync` on its socket, from the version this brought
   * it to, for the deltas after. `path` is the object's socket path, which
   * a `snapshot` answer names.
   */
  catchUp(caller: C, message: Extract<SyncClientMessage, { t: "sync" }>, path: string): SyncReply[] {
    const messages: SyncReply[] = [];
    let attachment: SyncAttachment<C> = { socketId: "catch-up", caller, path };
    const peer: Peer<C> = {
      socket: false,
      send: (sent) => messages.push(sent),
      attachment: () => attachment,
      store: (stored) => {
        attachment = stored;
      },
    };
    this.#guarded(peer, "catch-up", () => this.#sync(peer, attachment, message));
    return messages;
  }

  /**
   * After a commit (a mutation, a job's write, a relay's hold or settle):
   * each synced socket gets the deltas since its last one, the last naming
   * `changed` (the commit's notice), then `visible` for tables whose
   * `dependsOn` was written. Returns at once while no socket is synced or
   * the commit wrote nothing.
   */
  afterCommit(writes: ReadonlyMap<string, { table: string }>, syncVersion: number | null, changed: string[]) {
    if (writes.size === 0 && syncVersion === null) return;
    const sockets = this.#syncedSockets();
    if (sockets.length === 0) return;
    const pass = newPass();
    let unlogged: Set<string>;
    try {
      unlogged = this.#unloggedWritten(writes);
    } catch (error) {
      // The commit stands; its devices catch up when they next sync.
      return this.#host.report(error, "sync.delta");
    }
    for (const ws of sockets) {
      const attachment = attachmentOf<C>(ws);
      if (!attachment?.sync) continue;
      // As the object's live queries do: a socket that missed its token refresh reconnects and catches up.
      if (this.#host.isExpired(attachment.caller)) {
        this.#host.closeExpired(ws);
        continue;
      }
      const peer = socketPeer<C>(ws, attachment.sync.n);
      this.#guarded(peer, "delta", () => {
        const caller = this.#callerOf(attachment.caller, pass);
        if (!caller || caller.role !== attachment.sync!.role) return this.#replace(peer, attachment, caller);
        this.#catchUp(peer, caller, attachment.sync!.v, unlogged, pass, false, changed);
      });
    }
  }

  /**
   * A change outside a commit (who is present, a relay source): each synced
   * socket gets an empty delta at its version naming it. Names only, so no
   * role check; a socket past its token is closed, as after a commit.
   */
  notice(changed: string[]) {
    for (const ws of this.#syncedSockets()) {
      const attachment = attachmentOf<C>(ws);
      if (!attachment?.sync) continue;
      if (this.#host.isExpired(attachment.caller)) {
        this.#host.closeExpired(ws);
        continue;
      }
      const { v, n } = attachment.sync;
      socketPeer<C>(ws, n).send({ t: "delta", from: v, to: v, tables: [], applied: [], changed });
    }
  }

  /** Whether the caller holds a role here (`callerOf`). */
  hasRole(caller: C): boolean {
    return this.#callerOf(caller) !== null;
  }

  /** A closed socket. */
  forget(socketId: string) {
    this.#synced?.delete(socketId);
  }

  /** After a wipe: every socket is closed and the version starts again. */
  reset() {
    this.#synced = null;
    this.#unlogged = null;
  }

  /**
   * Runs one socket's sync work. A failure (a bug, or a rule that can't be
   * read) never fails the commit before it: it is reported, the socket stops
   * getting deltas, and its device hears the error without an `id` and syncs
   * again.
   */
  #guarded(peer: Peer<C>, phase: string, run: () => void) {
    try {
      run();
    } catch (error) {
      const wire = this.#wireError(error);
      if (wire.code === "internal") this.#host.report(error, `sync.${phase}`);
      this.#unsync(peer);
      peer.send({ t: "error", error: wire });
    }
  }

  #wireError(error: unknown): WireError {
    return error instanceof SyncRefusal ? { code: error.code } : this.#host.wireError(error);
  }

  // ---- Messages -----------------------------------------------------------

  #sync(peer: Peer<C>, attachment: SyncAttachment<C>, message: Extract<SyncClientMessage, { t: "sync" }>) {
    this.#unsync(peer);
    if (message.protocol < MIN_SYNC_PROTOCOL) return peer.send({ t: "reload" });
    // A device newer than this object, during a deploy: it tries again later.
    if (message.protocol > SYNC_PROTOCOL) return peer.send({ t: "error", error: { code: "unavailable" } });
    const caller = this.#callerOf(attachment.caller);
    if (!caller) return this.#replace(peer, attachment, null);
    const { version } = syncState(this.#source.sql);
    // No copy, another schema or role, or a copy from before a wipe.
    if (message.version === null || message.schema !== this.#copySchema(caller.role) || message.version > version) {
      return peer.send(this.#snapshot(attachment, caller.role));
    }
    this.#catchUp(peer, caller, message.version, new Set(this.#unloggedDependencies().keys()), newPass(), true);
  }

  /** The rows a device lacks after `visible`, as deltas at the current version. IDs it may not hold come back as removals. */
  #rows(peer: Peer<C>, attachment: SyncAttachment<C>, message: Extract<SyncClientMessage, { t: "rows" }>) {
    // Asked before the device heard that the socket stopped being synced (a new role's `snapshot`, an error): it asks again after that.
    if (attachment.sync === null) return;
    if (!attachment.sync) return peer.send({ t: "error", error: { code: "bad_message" } });
    const caller = this.#callerOf(attachment.caller);
    if (!caller || caller.role !== attachment.sync.role) return this.#replace(peer, attachment, caller);
    // Anything committed since this socket's last delta goes first, so the rows below match the device's version.
    this.#catchUp(peer, caller, attachment.sync.v, new Set(), newPass(), false);
    let found;
    try {
      found = visibleRows(this.#source, caller, message.table, { ids: message.ids });
    } catch (error) {
      return peer.send({ t: "error", error: this.#wireError(error) });
    }
    const shown = new Set(found.ids);
    const change = {
      table: message.table,
      upsert: { columns: found.columns, ids: found.ids, rows: found.rows },
      remove: message.ids.filter((id) => !shown.has(id)),
    };
    for (const tables of split([change], MAX_DELTA_ROWS)) peer.send({ t: "delta", from: found.version, to: found.version, tables, applied: [] });
  }

  // ---- Catching up ----------------------------------------------------------

  /**
   * Sends a socket what changed after `from`: deltas from the change log,
   * then `visible` for each table whose `dependsOn` was written (`unlogged`
   * adds dependencies without a change log); an `own()` dependency counts
   * only when some of its written rows were the caller's. When the log no longer reaches
   * `from`, or a device's catch-up (`onSync`) is longer than
   * `MAX_CATCH_UP_ROWS`, it sends `visible` for every table the role holds
   * instead. A device's catch-up always ends at the current version, with
   * an empty delta when nothing changed. `changed`, after a commit: the
   * notice the pass's last delta carries, sent empty when no delta was.
   */
  #catchUp(peer: Peer<C>, caller: SyncCaller, from: number, unlogged: ReadonlySet<string>, pass: Pass, onSync: boolean, changed?: string[]) {
    const { sql, rules } = this.#source;
    const { version } = syncState(sql);
    const held = heldTables(rules, caller.role);
    const counts = logReaches(sql, from) ? this.#counts(from, version, pass) : null;
    if (!counts || (onSync && counts.reduce((total, count) => total + count.n, 0) > MAX_CATCH_UP_ROWS)) {
      for (const table of held) peer.send(visibleMessage(visibleIds(this.#source, caller, table)));
      // After the lists: a device that has nothing to ask for learns from it that this was all.
      peer.send({ t: "delta", from: version, to: version, tables: [], applied: [], ...(changed ? { changed } : {}) });
      return this.#keep(peer, { v: version, role: caller.role });
    }
    const written = new Set(unlogged);
    const mine = new Set<string>();
    const reconcile = new Set<string>();
    const spans = ranges(counts, from, version, MAX_DELTA_ROWS);
    spans.forEach(([start, end], index) => {
      const changes = this.#changes(start, end, pass);
      for (const table of changes.keys()) {
        written.add(table);
        if (!mine.has(table) && this.#ownDependencies().has(table) && this.#touches(caller, table, start, end, pass)) mine.add(table);
      }
      const notice = index === spans.length - 1 ? changed : undefined;
      for (const table of this.#sendDelta(peer, caller, start, end, changes, held, pass, notice)) reconcile.add(table);
    });
    if (onSync && from === version) peer.send({ t: "delta", from, to: from, tables: [], applied: [] });
    if (changed && spans.length === 0) peer.send({ t: "delta", from: version, to: version, tables: [], applied: [], changed });
    for (const table of tablesDependingOn(rules, written, mine)) reconcile.add(table);
    for (const table of held) {
      if (reconcile.has(table)) peer.send(visibleMessage(visibleIds(this.#source, caller, table)));
    }
    this.#keep(peer, { v: version, role: caller.role });
  }

  /**
   * One version range as deltas: written rows the caller may hold are
   * upserted. A changed row they may not hold now is named for removal only
   * when they could have held it: their role sees
   * the whole table, or is scoped and the row was theirs before or after.
   * Otherwise the table is returned, to be reconciled by `visible`, which
   * names only rows they may hold. `changed` comes with the last part.
   */
  #sendDelta(
    peer: Peer<C>,
    caller: SyncCaller,
    from: number,
    to: number,
    changes: Map<string, ChangedRows>,
    held: ReadonlySet<string>,
    pass: Pass,
    changed?: string[],
  ): Set<string> {
    const tables: SyncTableChanges[] = [];
    const reconcile = new Set<string>();
    for (const [table, { written, deleted }] of changes) {
      // A role that holds nothing of the table gets nothing of it, not even IDs.
      if (!held.has(table)) continue;
      const rule = this.#source.rules.tables.get(table)!;
      const role = rule.roles.get(caller.role)!;
      const found = visibleRows(this.#source, caller, table, { ids: written });
      const shown = new Set(found.ids);
      const gone = [...deleted, ...written.filter((id) => !shown.has(id))];
      let remove: string[] = [];
      if (role.scoped && rule.scope) {
        const me = caller[rule.scope.is];
        const scopes = gone.length ? this.#scopes(from, to, pass).get(table) : undefined;
        remove = gone.filter((id) => scopes?.get(id)?.has(me) === true);
      } else if (role.rows === all) {
        remove = gone;
      } else if (gone.length) {
        reconcile.add(table);
      }
      if (found.ids.length === 0 && remove.length === 0) continue;
      tables.push({ table, upsert: { columns: found.columns, ids: found.ids, rows: found.rows }, remove });
    }
    const applied = appliedReceipts(this.#source.sql, caller.identity, from, to, Date.now());
    const parts = split(tables, MAX_DELTA_ROWS);
    // A part after the first carries more rows of the same version (from = to); `applied` and `changed` come with the last.
    parts.forEach((part, index) => {
      const last = index === parts.length - 1;
      peer.send({ t: "delta", from: index === 0 ? from : to, to, tables: part, applied: last ? applied : [], ...(last && changed ? { changed } : {}) });
    });
    return reconcile;
  }

  /** The tables some rule depends on with `own()`. */
  #ownDependencies(): ReadonlySet<string> {
    this.#own ??= new Set([...this.#source.rules.tables.values()].flatMap((rule) => [...rule.ownDependsOn]));
    return this.#own;
  }

  /** Whether any row of `table` changed in `(from, to]` belonged to the caller before or after, by the table's scope. */
  #touches(caller: SyncCaller, table: string, from: number, to: number, pass: Pass): boolean {
    const scope = this.#source.rules.tables.get(table)?.scope;
    // Not scoped (the compiler refuses that for an own() dependency): every caller's rows may have changed.
    if (!scope) return true;
    const me = caller[scope.is];
    for (const people of this.#scopes(from, to, pass).get(table)?.values() ?? []) if (people.has(me)) return true;
    return false;
  }

  #scopes(from: number, to: number, pass: Pass): Map<string, Map<string, Set<string>>> {
    const key = `${from}:${to}`;
    let scopes = pass.scopes.get(key);
    if (!scopes) {
      scopes = changedScopes(this.#source.sql, from, to);
      pass.scopes.set(key, scopes);
    }
    return scopes;
  }

  #counts(from: number, to: number, pass: Pass): LogCount[] {
    let counts = pass.counts.get(from);
    if (!counts) {
      counts = this.#source.sql
        .exec<LogCount>("SELECT version, count(*) AS n FROM _changes WHERE version > ? AND version <= ? GROUP BY version ORDER BY version", from, to)
        .toArray();
      pass.counts.set(from, counts);
    }
    return counts;
  }

  #changes(from: number, to: number, pass: Pass): Map<string, ChangedRows> {
    const key = `${from}:${to}`;
    let changes = pass.changes.get(key);
    if (!changes) {
      changes = changedRows(this.#source.sql, from, to);
      pass.changes.set(key, changes);
    }
    return changes;
  }

  // ---- Sockets and callers --------------------------------------------------

  #callerOf(caller: C, pass?: Pass): SyncCaller | null {
    const cached = pass?.callers.get(caller.identity);
    if (cached !== undefined) return cached;
    const found = this.#host.callerOf(caller);
    pass?.callers.set(caller.identity, found);
    return found;
  }

  #copySchema(role: string): string {
    this.#schemaVersion ??= this.#host.schemaVersion();
    return syncCopySchema(this.#schemaVersion, role);
  }

  #snapshot(attachment: SyncAttachment<C>, role: string): SyncReply {
    const socketPath = attachment.path ?? `/live/${this.#host.kind}/${encodeURIComponent(this.#host.objectName())}`;
    return { t: "snapshot", path: `${socketPath}/snapshot`, schema: this.#copySchema(role) };
  }

  /** A copy the caller may no longer hold as it is: a snapshot for a new role, `forbidden` for none. */
  #replace(peer: Peer<C>, attachment: SyncAttachment<C>, caller: SyncCaller | null) {
    this.#unsync(peer);
    if (caller) peer.send(this.#snapshot(attachment, caller.role));
    else peer.send({ t: "error", error: { code: "forbidden" } });
  }

  #syncedSockets(): WebSocket[] {
    this.#synced ??= this.#scan();
    if (this.#synced.size === 0) return [];
    const sockets: WebSocket[] = [];
    for (const socketId of [...this.#synced]) {
      const [ws] = this.#host.ctx.getWebSockets(socketId);
      if (ws) sockets.push(ws);
      else this.#synced.delete(socketId);
    }
    return sockets;
  }

  /** After a wake: the synced sockets, from their attachments. */
  #scan(): Set<string> {
    const synced = new Set<string>();
    for (const ws of this.#host.ctx.getWebSockets()) {
      const attachment = attachmentOf<C>(ws);
      if (attachment?.sync) synced.add(attachment.socketId);
    }
    return synced;
  }

  /** Records what the socket has been sent; the attachment is read again, so nothing else in it is lost. */
  #keep(peer: Peer<C>, { v, role }: { v: number; role: string }) {
    const attachment = peer.attachment();
    if (!attachment) return;
    const state: SocketSyncState = { v, role, ...(peer.n === undefined ? {} : { n: peer.n }) };
    // A request keeps nothing after its answer; only a socket gets later deltas.
    if (peer.socket) (this.#synced ??= this.#scan()).add(attachment.socketId);
    if (attachment.sync?.v === v && attachment.sync.role === role && attachment.sync.n === peer.n) return;
    try {
      peer.store({ ...attachment, sync: state } satisfies SyncAttachment<C>);
    } catch {
      // Closed: it is no longer listed.
    }
  }

  #unsync(peer: Peer<C>) {
    const attachment = peer.attachment();
    if (!attachment) return;
    this.#synced?.delete(attachment.socketId);
    if (!attachment.sync) return;
    try {
      peer.store({ ...attachment, sync: null } satisfies SyncAttachment<C>);
    } catch {
      // Closed.
    }
  }

  // ---- Dependencies without a change log --------------------------------------

  /**
   * Tables rules depend on that have no rule, so no change log: a catch-up
   * can't tell whether they changed and always sends `visible` for their
   * dependents. Each comes with the tables whose writes can write it
   * (itself, and its parents through cascading foreign keys).
   */
  #unloggedDependencies(): Map<string, Set<string>> {
    if (!this.#unlogged) {
      const { rules, sql } = this.#source;
      this.#unlogged = new Map();
      for (const rule of rules.tables.values()) {
        for (const dependency of rule.dependsOn) {
          if (!rules.tables.has(dependency) && !this.#unlogged.has(dependency)) this.#unlogged.set(dependency, tablesReachingRules(sql, [dependency]));
        }
      }
    }
    return this.#unlogged;
  }

  /** The unlogged dependencies a commit with these writes may have written. */
  #unloggedWritten(writes: ReadonlyMap<string, { table: string }>): Set<string> {
    const dependencies = this.#unloggedDependencies();
    const written = new Set<string>();
    if (dependencies.size === 0) return written;
    const tables = new Set([...writes.values()].map((write) => write.table));
    for (const [dependency, reaching] of dependencies) {
      if ([...reaching].some((table) => tables.has(table))) written.add(dependency);
    }
    return written;
  }
}

/** Tables the role has an entry for, in rule order. */
function heldTables(rules: { readonly tables: ReadonlyMap<string, { name: string; roles: ReadonlyMap<string, unknown> }> }, role: string): Set<string> {
  return new Set([...rules.tables.values()].filter((rule) => rule.roles.has(role)).map((rule) => rule.name));
}

/**
 * Splits `(from, to]` into contiguous ranges of about `max` logged rows each,
 * by whole versions: a version's rows stay in one range, and the last range
 * ends at `to`, after versions that logged nothing.
 */
export function ranges(counts: readonly LogCount[], from: number, to: number, max: number): [number, number][] {
  const found: [number, number][] = [];
  let start = from;
  let end = from;
  let size = 0;
  for (const { version, n } of counts) {
    if (size > 0 && size + n > max) {
      found.push([start, end]);
      start = end;
      size = 0;
    }
    size += n;
    end = version;
  }
  if (start < to) found.push([start, to]);
  return found;
}

/** Splits table changes into parts of at most `max` rows (upserts and removals); always at least one part. */
export function split(tables: readonly SyncTableChanges[], max: number): SyncTableChanges[][] {
  const parts: SyncTableChanges[][] = [];
  let part: SyncTableChanges[] = [];
  let size = 0;
  for (const change of tables) {
    let upserted = 0;
    let removed = 0;
    while (upserted < change.upsert.ids.length || removed < change.remove.length) {
      if (size >= max) {
        parts.push(part);
        part = [];
        size = 0;
      }
      const room = max - size;
      const ids = change.upsert.ids.slice(upserted, upserted + room);
      const rows = change.upsert.rows.slice(upserted, upserted + room);
      const remove = change.remove.slice(removed, removed + room - ids.length);
      upserted += ids.length;
      removed += remove.length;
      part.push({ table: change.table, upsert: { columns: change.upsert.columns, ids, rows }, remove });
      size += ids.length + remove.length;
    }
  }
  if (part.length || parts.length === 0) parts.push(part);
  return parts;
}

function visibleMessage({ table, version, rows }: VisibleIds): SyncReply {
  return { t: "visible", version, table, rows };
}

function socketPeer<C>(ws: WebSocket, n: number | undefined): Peer<C> {
  return {
    socket: true,
    n,
    send: (message) => send(ws, n === undefined || message.t === "error" || message.t === "reload" ? message : { ...message, n }),
    attachment: () => attachmentOf<C>(ws),
    store: (attachment) => ws.serializeAttachment(attachment),
  };
}

function attachmentOf<C>(ws: WebSocket): SyncAttachment<C> | null {
  try {
    return ws.deserializeAttachment() as SyncAttachment<C> | null;
  } catch {
    return null;
  }
}

function send(ws: WebSocket, message: SyncReply) {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The socket closed; its close handler forgets it.
  }
}
