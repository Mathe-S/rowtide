import {
  all,
  checksumOf,
  isScope,
  MAX_SCOPES,
  scopeKey,
  scopeOf,
  SYNC_PROTOCOL,
  SyncRefusal,
  syncReplicaSchema,
  tablesDependingOn,
  type ErrorMessage,
  type Json,
  type RowId,
  type ScopeRef,
  type SyncCaller,
  type SyncClientMessage,
  type SyncIdentity,
  type SyncServerMessage,
  type SyncTableChanges,
  type VisibleMessage,
  type WireError,
} from "../core/index.js";
import { changedRows, changedScopes, countChangedRows, logReaches, personKey, syncState, tablesReachingRules, type ChangedRows } from "./change-log.js";
import { readReceipt, receiptsBetween } from "./receipts.js";
import { objectLife, storageRefuses } from "./sync-tables.js";
import { idsOnlyIn, masksRead, seesWholeTable, visibleIds, visibleRows, type Parts, type SyncSource, type VisibleIds } from "./visible-rows.js";

/**
 * Replicas over the live socket: `sync` and `rows` from a device, and the
 * deltas sent after every commit. The messages are written down in
 * docs/protocol.md.
 *
 * - A socket becomes synced when it sends `sync` for a replica the object can
 *   catch up. Its attachment then holds `sync: { v, role, n, p }`: the version
 *   its replica has been sent up to, the role the replica was built for, the
 *   number the device gave that `sync`, if any, and the protocol it speaks.
 *   That and SQLite are all a wake from hibernation needs.
 * - A replica of another life of the object (`objectLife`) gets a snapshot.
 *   One that never heard which life it is of is told with its catch-up.
 * - A device of protocol 1 gets what it got before: a table's list in one
 *   message, however long, and never one about some rows alone.
 * - Every `snapshot`, `delta` and `visible` carries that number. A device
 *   that sends `sync` again on an open socket goes back to its saved version,
 *   and what the object sent before it read the new `sync` no longer fits
 *   that replica: the number tells the device which those are.
 * - Who the person is and their role come from the socket's verified token
 *   and the object's own rows (`callerOf`), checked again at every commit. The
 *   replica's label (`syncReplicaSchema`, schema version and role) that a device
 *   sends only chooses between a snapshot and a catch-up; everything sent is
 *   filtered for the verified role, so a false label can only cost its own
 *   device rows it already held.
 * - A role change replaces the replica with a snapshot rather than reconciling
 *   by `visible`: roles hold different columns, and a kept row would keep the
 *   old role's columns. Losing every role answers `forbidden`.
 * - Every message is filtered by the receiving socket's role. A table the
 *   role has no entry for sends nothing, not even IDs to remove; a removal
 *   names only a row the person could have held (`#sendDelta`).
 * - A table the application sends in parts (`ScopeInput`) is filtered by the
 *   scopes the device holds as well, kept in the attachment (`s`). `follow`
 *   brings one more, with its rows; `unfollow` takes some away, naming the
 *   rows no other scope has. Each is one unit at the current version, so a
 *   device holds a part whole or not at all (`#follow`, `#unfollow`).
 *
 * Message order on a socket is the device's guarantee: the deltas of a
 * commit go out before the writer's `mutResult`, and the deltas up to now go
 * out before any `rows` answer.
 *
 * A message that can't be sent to an open socket never counts as sent: the
 * failure is reported, the socket stops being synced and its device asks
 * again from what it saved. When the same message fails again, the device
 * hears `too_large` and stops its replica.
 *
 * What a role that sees a whole table gets of a commit is read and written
 * out once for all its sockets (`seesWholeTable`).
 *
 * Checksums: with `checks`, some of the devices that caught up are offered
 * one comparison of their replica with the rows here (`#check`).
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
/** How much text a `delta`'s rows come to at most, about; one larger row goes alone. */
export const MAX_DELTA_SIZE = 256 * 1024;
/** Changed rows beyond which a catch-up reconciles by `visible` instead of replaying deltas; a row written many times counts once. */
export const MAX_CATCH_UP_ROWS = 5_000;
/** Changed parents (`on()`) beyond which a table is listed whole: `MAX_DELTA_ROWS`, or this share of a message's size. */
const PARENTS_SHARE = 1 / 4;
/** Whole answers a socket gets one after the other: far more than a device asks for, which waits longer after each that failed. */
const WHOLE_ANSWERS = { burst: 20, everyMs: 2_000 };

/**
 * `wholeAnswers`: how many answers that may read all a person sees (a `sync`,
 * a `follow` of a part the socket has) one socket gets at once, `burst`, and
 * then one more `everyMs` milliseconds. Past them it hears `unavailable`,
 * with no row read, and its device tries again later.
 */
export type SyncLimits = { deltaRows: number; deltaSize: number; catchUpRows: number; wholeAnswers: { burst: number; everyMs: number } };

/**
 * A synced socket's state, in its attachment: the version sent up to, the
 * role its replica was built for, the number of its last `sync` (absent for a
 * device that doesn't number them), the protocol of that `sync` (absent for
 * 1), whether it was offered a `check`, and the scopes it holds (`scopeKey`),
 * absent for none. At most `MAX_SCOPES` of `MAX_SCOPE_SIZE` characters: about
 * 10 of the 16 KB an attachment holds.
 */
export type SocketSyncState = { v: number; role: string; n?: number; p?: number; check?: true; s?: string[] };

/** The attachment fields this module reads; the rest (presence, say) is kept as it is. `sync` is null once the socket stopped being synced, and `unsent` names the message that last failed, until it gets through. */
type SyncAttachment<C> = { socketId: string; caller: C; path?: string; sync?: SocketSyncState | null; unsent?: string };

/** What a `SocketSync` has done since the object woke, for a host to add to its metrics. */
export type SyncCounters = {
  /** `sync`s answered, on sockets and over HTTP. */
  syncs: number;
  /** Devices sent to a snapshot. */
  snapshots: number;
  /** Lists of a table's visible IDs, whole or among some parents, and their text. */
  lists: number;
  listSize: number;
  deltas: number;
  deltaSize: number;
  /** Rows read for devices, a row once per read. */
  rowsRead: number;
  /** Messages an open socket didn't take. */
  unsent: number;
  checks: number;
};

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
  /**
   * Closes a socket that the object can't serve now because its storage
   * refuses everything (`storageRefuses`), with the code that the device's
   * `LinkWire.close.tryLater` names. Left out, the device hears `internal`
   * and asks again on the same socket.
   */
  closeTryLater?: (ws: WebSocket) => void;
  /** The wire form of a thrown value: the host's refusals keep their code, anything else is `internal`. */
  wireError: (error: unknown) => WireError;
  /** Reports a failure the device only hears as an error. Keep row data out of it. */
  report: (error: unknown, phase: string) => void;
  /**
   * The share of catch-ups, from 0 to 1, after which a device is offered a
   * comparison of its replica with the rows here. Each reads every row the
   * person may see. None when left out.
   */
  checks?: number;
  /** Other limits than `MAX_DELTA_ROWS`, `MAX_DELTA_SIZE` and `MAX_CATCH_UP_ROWS`. */
  limits?: Partial<SyncLimits>;
  random?: () => number;
};

/** A message an open socket didn't take. It names the table, never the row. */
export class UnsentMessageError extends Error {
  constructor(
    message: SyncReply,
    readonly size: number,
    /** Says which message it was, to tell when the same one fails again. */
    readonly key: string,
    cause: unknown,
  ) {
    super(`A ${message.t} of ${size} characters${tableOf(message)} couldn't be sent: ${cause instanceof Error ? cause.message : "unknown error"}`, { cause });
    this.name = "UnsentMessageError";
  }
}

/**
 * Where sync messages go: a socket, or one catch-up request (`catchUp`),
 * whose answer is the messages it collected and which keeps no state after.
 */
type Peer<C> = {
  socket: boolean;
  /** The number of the `sync` being answered, put on what is sent. */
  n?: number;
  /** The protocol the device speaks. */
  p: number;
  /** The scopes it holds. */
  scopes: Scopes;
  send(message: SyncReply): void;
  attachment(): SyncAttachment<C> | null;
  store(attachment: SyncAttachment<C>): void;
  /** Closes the socket for now, for a host that does. */
  tryLater?(): void;
};

/** The scopes a device holds, and as one text to know the same ones by. */
type Scopes = { keys: readonly string[]; refs: readonly ScopeRef[]; text: string };

function scopesOf(keys: readonly string[] = []): Scopes {
  if (!keys.length) return NO_SCOPES;
  // Sockets with the same scopes come one after the other in a pass.
  const text = keys.join("\n");
  if (lastScopes.text !== text) lastScopes = { keys, refs: keys.map(scopeOf), text };
  return lastScopes;
}
const NO_SCOPES: Scopes = { keys: [], refs: [], text: "" };
let lastScopes = NO_SCOPES;

/** Reads shared by every socket in one pass after a commit. */
type Pass = {
  callers: Map<string, SyncCaller | null>;
  changes: Map<string, Map<string, ChangedRows>>;
  scopes: Map<string, Map<string, Map<string, Set<string>>>>;
  counts: Map<number, LogCount[]>;
  /** By span, the mutations each caller hears are in it: of everyone, or in a pass for one device of its person (`only`) alone. */
  receipts: Map<string, Map<string, string[]>>;
  only?: string;
  /** For the roles that see whole tables, by the scopes held of those sent in parts: a table's changes, a delta's parts and a table's list, each read once. */
  shared: { changes: Map<string, SyncTableChanges | null>; parts: Map<string, SyncTableChanges[][]>; lists: Map<string, List> };
};
/** A table's visible IDs, and the same in parts that each fit a message. */
type List = { version: number; rows: VisibleIds["rows"]; parts?: VisibleIds["rows"][] };
/** What the last delta of a pass carries besides. */
type Last = { changed?: string[]; life?: string };
/** Changed rows of a table others depend on by `on()`: those the caller may hear of, and whether there were others, of anyone's or of the caller's own. */
type Parents = { named: Set<string>; hidden: boolean; hiddenOwn: boolean };
/** The parents (`of`, a table) whose rows a list is about, and the column that names them. */
type Among = { column: string; ids: readonly string[]; of: string };
type LogCount = { version: number; n: number };

const newPass = (only?: string): Pass => ({ only, callers: new Map(), changes: new Map(), scopes: new Map(), counts: new Map(), receipts: new Map(), shared: { changes: new Map(), parts: new Map(), lists: new Map() } });

export class SocketSync<Sql, D extends Db<Sql>, C extends SyncIdentity> {
  readonly #host: SocketSyncHost<Sql, D, C>;
  readonly #source: SyncSource<Sql, D>;
  readonly #limits: SyncLimits;
  /** Since the object woke. */
  readonly counters: SyncCounters = { syncs: 0, snapshots: 0, lists: 0, listSize: 0, deltas: 0, deltaSize: 0, rowsRead: 0, unsent: 0, checks: 0 };
  /** IDs of synced sockets; null after a wake until the attachments are read once. */
  #synced: Set<string> | null = null;
  #schemaVersion: string | null = null;
  /** Dependencies of rules on tables without a rule (no change log), each with the tables whose writes can write it. */
  #unlogged: Map<string, Set<string>> | null = null;
  /** Tables some rule depends on with `own()`. */
  #own: Set<string> | null = null;
  /** Tables some rule depends on with `on()`. */
  #parents: Set<string> | null = null;
  /** By socket ID, the whole answers it has left (`SyncLimits.wholeAnswers`) and when that was counted. An object that slept starts over: its sockets were quiet. */
  readonly #left = new Map<string, { answers: number; at: number }>();

  constructor(host: SocketSyncHost<Sql, D, C>) {
    this.#host = host;
    this.#source = host.source;
    this.#limits = { deltaRows: MAX_DELTA_ROWS, deltaSize: MAX_DELTA_SIZE, catchUpRows: MAX_CATCH_UP_ROWS, wholeAnswers: WHOLE_ANSWERS, ...host.limits };
  }

  /** A device's `sync`, `rows`, `check`, `outcome`, `follow` or `unfollow`. */
  receive(ws: WebSocket, message: SyncClientMessage) {
    const attachment = attachmentOf<C>(ws);
    if (!attachment) return;
    const peer = message.t === "sync" ? this.#peer(ws, message.n, message.protocol, attachment.unsent) : this.#peerOf(ws, attachment);
    this.#guarded(peer, message.t, () => {
      if (message.t === "sync") this.#sync(peer, attachment, message);
      else if (message.t === "rows") this.#rows(peer, attachment, message);
      else if (message.t === "follow") this.#follow(peer, attachment, message);
      else if (message.t === "unfollow") this.#unfollow(peer, attachment, message.scopes);
      // A person's receipts are their own: no role is needed to ask.
      else if (message.t === "outcome") peer.send({ t: "outcome", id: message.id, ran: readReceipt(this.#source.sql, attachment.caller.identity, message.id) !== undefined });
      else this.#check(peer, attachment);
    });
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
      p: message.protocol,
      scopes: NO_SCOPES,
      send: (sent) => {
        this.#count(sent, 0);
        messages.push(sent);
      },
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
    let unlogged: Set<string> | null = null;
    for (const ws of sockets) {
      const attachment = attachmentOf<C>(ws);
      if (!attachment?.sync) continue;
      // As the object's live queries do: a socket that missed its token refresh reconnects and catches up.
      if (this.#host.isExpired(attachment.caller)) {
        this.#host.closeExpired(ws);
        continue;
      }
      const peer = this.#peerOf(ws, attachment);
      this.#guarded(peer, "delta", () => {
        unlogged ??= this.#unloggedWritten(writes);
        const caller = this.#callerOf(attachment.caller, pass);
        if (!caller || caller.role !== attachment.sync!.role) return this.#replace(peer, attachment, caller);
        this.#catchUp(peer, caller, attachment.sync!.v, unlogged, pass, false, { changed });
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
      const { v } = attachment.sync;
      const peer = this.#peerOf(ws, attachment);
      this.#guarded(peer, "notice", () => peer.send({ t: "delta", from: v, to: v, tables: [], applied: [], changed }));
    }
  }

  /** Whether the caller holds a role here (`callerOf`). */
  hasRole(caller: C): boolean {
    return this.#callerOf(caller) !== null;
  }

  /** A closed socket. */
  forget(socketId: string) {
    this.#synced?.delete(socketId);
    this.#left.delete(socketId);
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
   * again. When it is the storage that refuses, it is told by the close code
   * that there is no one to ask.
   */
  #guarded(peer: Peer<C>, phase: string, run: () => void) {
    try {
      run();
    } catch (error) {
      if (error instanceof UnsentMessageError) return this.#unsent(peer, phase, error);
      const wire = this.#wireError(error);
      if (wire.code === "internal") this.#host.report(error, `sync.${phase}`);
      this.#unsync(peer);
      if (wire.code === "internal" && peer.tryLater && storageRefuses(this.#source.sql)) return peer.tryLater();
      peer.send({ t: "error", error: wire });
    }
  }

  /** The socket wasn't sent what it is owed: its device asks again. The same message failing twice would fail for ever. */
  #unsent(peer: Peer<C>, phase: string, error: UnsentMessageError) {
    this.counters.unsent++;
    this.#host.report(error, `sync.${phase}`);
    const again = peer.attachment()?.unsent === error.key;
    this.#unsync(peer, error.key);
    peer.send({ t: "error", error: { code: again ? "too_large" : "internal" } });
  }

  #wireError(error: unknown): WireError {
    return error instanceof SyncRefusal ? { code: error.code } : this.#host.wireError(error);
  }

  // ---- Messages -----------------------------------------------------------

  #sync(peer: Peer<C>, attachment: SyncAttachment<C>, message: Extract<SyncClientMessage, { t: "sync" }>) {
    this.#unsync(peer);
    this.counters.syncs++;
    if (message.protocol < MIN_SYNC_PROTOCOL) return peer.send({ t: "reload" });
    // A device newer than this object, during a deploy: it tries again later.
    if (message.protocol > SYNC_PROTOCOL) return peer.send({ t: "error", error: { code: "unavailable" } });
    this.#spend(peer, attachment);
    const caller = this.#callerOf(attachment.caller);
    if (!caller) return this.#replace(peer, attachment, null);
    const { version } = syncState(this.#source.sql);
    const life = objectLife(this.#source.sql);
    // No replica, another schema or role, or a replica from before a wipe.
    // Or a part this object doesn't give (its application changed): which rows came with it can't be told.
    const known = (message.scopes ?? []).every((ref) => isScope(this.#source.rules.scopes, ref));
    const wiped = message.version !== null && (message.version > version || (typeof message.life === "string" && message.life !== life));
    if (message.version === null || wiped || !known || message.schema !== this.#replicaSchema(caller.role)) {
      return peer.send(this.#snapshot(attachment, caller.role));
    }
    peer.scopes = scopesOf([...new Set((message.scopes ?? []).map(scopeKey))]);
    const tell = message.protocol >= 2 && typeof message.life !== "string" ? { life } : {};
    this.#catchUp(peer, caller, message.version, new Set(this.#unloggedDependencies().keys()), newPass(caller.identity), true, tell);
    if (peer.socket && (this.#host.checks ?? 0) > (this.#host.random ?? Math.random)()) this.#offerCheck(peer);
  }

  /**
   * One more part: what was committed since the socket's last delta, then the
   * part's rows at that version. Later deltas carry the part too. A device
   * that is cut off before the last message doesn't hold it, and says so in
   * its next `sync`.
   */
  #follow(peer: Peer<C>, attachment: SyncAttachment<C>, { scope, args }: ScopeRef) {
    const caller = this.#syncedCaller(peer, attachment);
    if (!caller) return;
    const refuse = (refused: "invalid_args" | "too_large") => peer.send({ t: "followed", scope, args, refused });
    if (!isScope(this.#source.rules.scopes, { scope, args })) return refuse("invalid_args");
    const key = scopeKey({ scope, args });
    const before = peer.scopes;
    const others = before.keys.filter((held) => held !== key);
    // Its rows go again, since the device asks for what it hasn't got: an answer without them would have it hold a part that lacks them.
    if (others.length < before.keys.length) this.#spend(peer, attachment);
    if (others.length >= MAX_SCOPES) return refuse("too_large");
    this.#catchUp(peer, caller, attachment.sync!.v, new Set(), newPass(caller.identity), false);
    if (!this.#holdScopes(peer, scopesOf([...others, key]))) {
      peer.scopes = before;
      return refuse("too_large");
    }
    const ref = [scopeOf(key)];
    this.#sendUnit(peer, { t: "followed", scope, args }, this.#partTables(ref, caller.role), (table) => {
      const { columns, ids, rows } = this.#read(caller, table, ref);
      return { table, upsert: { columns, ids, rows }, remove: [] };
    });
  }

  /** Fewer parts: the rows no scope left has go. Naming them tells nothing, since the device holds them. */
  #unfollow(peer: Peer<C>, attachment: SyncAttachment<C>, refs: readonly ScopeRef[]) {
    const caller = this.#syncedCaller(peer, attachment);
    if (!caller) return;
    const gone = new Set(refs.map(scopeKey));
    const dropped = peer.scopes.keys.filter((key) => gone.has(key)).map(scopeOf);
    this.#catchUp(peer, caller, attachment.sync!.v, new Set(), newPass(caller.identity), false);
    const left = scopesOf(peer.scopes.keys.filter((key) => !gone.has(key)));
    this.#holdScopes(peer, left);
    this.#sendUnit(peer, { t: "unfollowed", scopes: [...refs] }, this.#partTables(dropped, caller.role), (table) => ({
      table,
      upsert: { columns: [], ids: [], rows: [] },
      remove: idsOnlyIn(this.#source, caller, table, dropped, left.refs),
    }));
  }

  /** Counts a whole answer to a socket, or refuses it when it had too many. A request over HTTP is the host's to limit. */
  #spend(peer: Peer<C>, { socketId }: SyncAttachment<C>) {
    if (!peer.socket) return;
    const { burst, everyMs } = this.#limits.wholeAnswers;
    const now = Date.now();
    const { answers, at } = this.#left.get(socketId) ?? { answers: burst, at: now };
    const left = Math.min(burst, answers + Math.max(0, now - at) / everyMs);
    this.#left.set(socketId, { answers: left < 1 ? left : left - 1, at: now });
    if (left < 1) throw new SyncRefusal("unavailable");
  }

  /** The caller of a message only a synced socket sends, as their replica was built, or null when it was answered or needs no answer. */
  #syncedCaller(peer: Peer<C>, attachment: SyncAttachment<C>): SyncCaller | null {
    // Asked before the device heard that the socket stopped being synced (a new role's `snapshot`, an error): it asks again after that.
    if (attachment.sync === null) return null;
    if (!attachment.sync) {
      peer.send({ t: "error", error: { code: "bad_message" } });
      return null;
    }
    const caller = this.#callerOf(attachment.caller);
    if (caller && caller.role === attachment.sync.role) return caller;
    this.#replace(peer, attachment, caller);
    return null;
  }

  /** The tables of these scopes that the role holds rows of, in rule order. */
  #partTables(refs: readonly ScopeRef[], role: string): string[] {
    const { rules } = this.#source;
    return [...heldTables(rules, role)].filter((table) => refs.some(({ scope }) => rules.scopes?.get(scope)?.tables.has(table)));
  }

  /** Sends what comes or goes with a scope at the socket's version, in as many messages as it needs, one after the other. */
  #sendUnit(peer: Peer<C>, about: { t: "followed"; scope: string; args: Json } | { t: "unfollowed"; scopes: ScopeRef[] }, names: readonly string[], change: (table: string) => SyncTableChanges) {
    const { version } = syncState(this.#source.sql);
    const parts = this.#split(names.map(change).filter(({ upsert, remove }) => upsert.ids.length || remove.length));
    parts.forEach((tables, index) => {
      peer.send({ ...about, version, tables, ...(parts.length > 1 ? { part: [index + 1, parts.length] as [number, number] } : {}) });
    });
  }

  /** The attachment keeps these scopes. False when there is no room for them beside what the host keeps there. */
  #holdScopes(peer: Peer<C>, scopes: Scopes): boolean {
    const attachment = peer.attachment();
    if (!attachment?.sync) return false;
    peer.scopes = scopes;
    const { s: _, ...sync } = attachment.sync;
    try {
      peer.store({ ...attachment, sync: { ...sync, ...(scopes.keys.length ? { s: [...scopes.keys] } : {}) } } satisfies SyncAttachment<C>);
      return true;
    } catch {
      return false;
    }
  }

  #offerCheck(peer: Peer<C>) {
    const attachment = peer.attachment();
    if (!attachment?.sync) return;
    try {
      peer.store({ ...attachment, sync: { ...attachment.sync, check: true } } satisfies SyncAttachment<C>);
    } catch {
      return;
    }
    peer.send({ t: "checks" });
  }

  /** The device took the offer: what it should hold now, after anything committed since its last delta. */
  #check(peer: Peer<C>, attachment: SyncAttachment<C>) {
    // Not offered, or answered: it reads every row the person may see, so once.
    if (!attachment.sync?.check) return;
    const { check: _offered, ...sync } = attachment.sync;
    peer.store({ ...attachment, sync } satisfies SyncAttachment<C>);
    const caller = this.#callerOf(attachment.caller);
    if (!caller || caller.role !== sync.role) return this.#replace(peer, attachment, caller);
    this.#catchUp(peer, caller, sync.v, new Set(), newPass(caller.identity), false);
    const { version } = syncState(this.#source.sql);
    const tables = [...heldTables(this.#source.rules, caller.role)].map((table) => {
      const { columns, ids, rows } = this.#read(caller, table, peer.scopes.refs);
      return { table, columns, ...checksumOf(ids, rows) };
    });
    this.counters.checks++;
    peer.send({ t: "check", version, tables });
  }

  /** The rows a device lacks after `visible`, as deltas at the current version. IDs it may not hold come back as removals. */
  #rows(peer: Peer<C>, attachment: SyncAttachment<C>, message: Extract<SyncClientMessage, { t: "rows" }>) {
    const caller = this.#syncedCaller(peer, attachment);
    if (!caller) return;
    // Anything committed since this socket's last delta goes first, so the rows below match the device's version.
    this.#catchUp(peer, caller, attachment.sync!.v, new Set(), newPass(caller.identity), false);
    let found;
    try {
      found = this.#read(caller, message.table, peer.scopes.refs, message.ids);
    } catch (error) {
      return peer.send({ t: "error", error: this.#wireError(error) });
    }
    const shown = new Set(found.ids);
    const change = {
      table: message.table,
      upsert: { columns: found.columns, ids: found.ids, rows: found.rows },
      remove: message.ids.filter((id) => !shown.has(id)),
    };
    for (const tables of this.#split([change])) peer.send({ t: "delta", from: found.version, to: found.version, tables, applied: [] });
  }

  // ---- Catching up ----------------------------------------------------------

  /**
   * Sends a socket what changed after `from`: deltas from the change log,
   * then `visible` for each table whose `dependsOn` was written (`unlogged`
   * adds dependencies without a change log); an `own()` dependency counts
   * only when some of its written rows were the caller's, and an `on()` one
   * lists only the rows of the parents written, when the caller may hear of
   * them all (`#narrowed`). When the log no longer reaches
   * `from`, or a device's catch-up (`onSync`) has more rows than
   * `MAX_CATCH_UP_ROWS`, it sends `visible` for every table the role holds
   * instead. One with more entries than that and fewer rows gets each row
   * once, as it is now. A device's catch-up always ends at the current version, with
   * an empty delta when nothing changed. `last` goes with the pass's last
   * delta: after a commit its notice (`changed`), sent empty when no delta
   * was, and for a catch-up the object's life, if the device doesn't know it.
   *
   * Many changes go in several deltas, and only the last moves the device's
   * version: the lists after it are about them all. A device that got the
   * deltas and lost the lists asks from `from` again.
   */
  #catchUp(peer: Peer<C>, caller: SyncCaller, from: number, unlogged: ReadonlySet<string>, pass: Pass, onSync: boolean, last: Last = {}) {
    const { sql, rules } = this.#source;
    const { version } = syncState(sql);
    const held = heldTables(rules, caller.role);
    const counts = logReaches(sql, from) ? this.#counts(from, version, pass) : null;
    const long = onSync && counts !== null && counts.reduce((total, count) => total + count.n, 0) > this.#limits.catchUpRows;
    if (!counts || (long && countChangedRows(sql, from, version) > this.#limits.catchUpRows)) {
      for (const table of held) this.#sendList(peer, caller, table, pass, { again: this.#masksRead(caller, table) });
      // After the lists: a device that has nothing to ask for learns from it that this was all.
      peer.send({ t: "delta", from: version, to: version, tables: [], applied: [], ...last });
      return this.#keep(peer, { v: version, role: caller.role });
    }
    const written = new Set(unlogged);
    const mine = new Set<string>();
    const reconcile = new Set<string>();
    const parents = new Map<string, Parents>();
    const spans: [number, number][] = long ? [[from, version]] : ranges(counts, from, version, this.#limits.deltaRows);
    spans.forEach(([start, end], index) => {
      const changes = this.#changes(start, end, pass);
      for (const table of changes.keys()) {
        written.add(table);
        if (!mine.has(table) && this.#ownDependencies().has(table) && this.#touches(caller, table, start, end, pass)) mine.add(table);
      }
      const sent = this.#sendDelta(peer, caller, start, end, changes, held, pass, index === spans.length - 1 ? { from, last } : { at: from });
      for (const table of sent.reconcile) reconcile.add(table);
      for (const [table, rows] of changes) if (this.#parentTables().has(table)) this.#addParents(parents, caller, table, rows, sent.told.get(table), start, end, pass);
    });
    if (spans.length === 0 && (onSync || last.changed)) peer.send({ t: "delta", from: version, to: version, tables: [], applied: [], ...last });
    const dependent = new Set(tablesDependingOn(rules, written, mine));
    for (const table of held) {
      const among = !reconcile.has(table) && dependent.has(table) && peer.p >= 2 ? this.#narrowed(caller, table, written, mine, parents) : null;
      if (among) for (const part of among) this.#sendList(peer, caller, table, pass, { among: part, again: this.#masksRead(caller, table, new Set([part.of])) });
      else if (reconcile.has(table) || dependent.has(table)) this.#sendList(peer, caller, table, pass, { again: this.#masksRead(caller, table, written, mine) });
    }
    this.#keep(peer, { v: version, role: caller.role });
  }

  /**
   * One version range as deltas: written rows the caller may hold are
   * upserted. A changed row they may not hold now is named for removal only
   * when they could have held it: their role sees
   * the whole table, or is scoped and the row was theirs before or after.
   * Otherwise the table is returned, to be reconciled by `visible`, which
   * names only rows they may hold. A row that left the scopes the device
   * holds is named when their role may see it: whether the device had it
   * isn't known, and dropping one it hasn't does nothing. `told`: the changed rows of each table
   * the caller heard of. `sent`: the version the device moves on from with
   * the first part, and what comes with the last one; or, when more ranges
   * follow, the version it stays `at`.
   */
  #sendDelta(
    peer: Peer<C>,
    caller: SyncCaller,
    from: number,
    to: number,
    changes: Map<string, ChangedRows>,
    held: ReadonlySet<string>,
    pass: Pass,
    sent: { from: number; last: Last } | { at: number },
  ): { reconcile: Set<string>; told: Map<string, SyncTableChanges> } {
    const tables: SyncTableChanges[] = [];
    const reconcile = new Set<string>();
    const told = new Map<string, SyncTableChanges>();
    const span = `${caller.role}\n${from}:${to}\n${peer.scopes.text}`;
    /** Whether every table in it is the same for the whole role. */
    let shared = true;
    for (const [table, { written, deleted }] of changes) {
      // A role that holds nothing of the table gets nothing of it, not even IDs.
      if (!held.has(table)) continue;
      const rule = this.#source.rules.tables.get(table)!;
      // Nor does a device that holds no part of it, unless what was written tells it about another table's rows.
      if (rule.parts && !peer.scopes.refs.some(({ scope }) => rule.parts!.has(scope)) && !this.#parentTables().has(table)) continue;
      const role = rule.roles.get(caller.role)!;
      const whole = seesWholeTable(rule, caller.role);
      const key = `${span}\n${table}`;
      const known = whole ? pass.shared.changes.get(key) : undefined;
      if (known !== undefined) {
        if (known) tables.push(known), told.set(table, known);
        continue;
      }
      const found = this.#read(caller, table, peer.scopes.refs, written);
      const shown = new Set(found.ids);
      const gone = [...deleted, ...written.filter((id) => !shown.has(id))];
      let remove: string[] = [];
      if (role.scoped && rule.scope) {
        const me = personKey(caller[rule.scope.is]);
        const scopes = gone.length ? this.#scopes(from, to, pass).get(table) : undefined;
        remove = gone.filter((id) => scopes?.get(id)?.has(me) === true);
      } else if (role.rows === all) {
        remove = gone;
      } else if (gone.length) {
        if (rule.parts) {
          const left = written.filter((id) => !shown.has(id));
          if (left.length) remove = visibleRows(this.#source, caller, table, { ids: left, parts: "every" }).ids;
        }
        if (remove.length < gone.length) reconcile.add(table);
      }
      const change = found.ids.length || remove.length ? { table, upsert: { columns: found.columns, ids: found.ids, rows: found.rows }, remove } : null;
      if (whole) pass.shared.changes.set(key, change);
      else shared = false;
      if (change) tables.push(change), told.set(table, change);
    }
    let receipts = pass.receipts.get(`${from}:${to}`);
    if (!receipts) pass.receipts.set(`${from}:${to}`, (receipts = receiptsBetween(this.#source.sql, from, to, Date.now(), pass.only)));
    const applied = receipts.get(caller.identity) ?? [];
    const parts = (shared && pass.shared.parts.get(span)) || this.#split(tables);
    if (shared) pass.shared.parts.set(span, parts);
    const moves = "from" in sent;
    // A part that carries more rows of the version the device is at has `from` = `to`; `applied` and `last` come with the last.
    parts.forEach((part, index) => {
      const end = index === parts.length - 1;
      const at = !moves ? { from: sent.at, to: sent.at } : { from: index === 0 ? sent.from : to, to };
      peer.send({ t: "delta", ...at, tables: part, applied: end ? applied : [], ...(moves && end ? sent.last : {}) });
    });
    return { reconcile, told };
  }

  /** Adds one version range's changed rows of a table others depend on by `on()`. */
  #addParents(
    parents: Map<string, Parents>,
    caller: SyncCaller,
    table: string,
    { written, deleted }: ChangedRows,
    told: SyncTableChanges | undefined,
    from: number,
    to: number,
    pass: Pass,
  ) {
    let found = parents.get(table);
    if (!found) parents.set(table, (found = { named: new Set(), hidden: false, hiddenOwn: false }));
    const heard = new Set([...(told?.upsert.ids ?? []), ...(told?.remove ?? [])]);
    const scope = this.#source.rules.tables.get(table)!.scope;
    for (const id of [...written, ...deleted]) {
      if (heard.has(id)) found.named.add(id);
      else {
        found.hidden = true;
        if (!scope || this.#scopes(from, to, pass).get(table)?.get(id)?.has(personKey(caller[scope.is]))) found.hiddenOwn = true;
      }
    }
  }

  /**
   * The parts of a dependent table to reconcile when every dependency
   * written names single rows of it (`on()`): one for each column, with the
   * parents written. Null when the whole list must go: another dependency
   * was written, the device doesn't hold the column as it is, the parents
   * are many, or one was written that the caller wasn't told of. That one
   * they may not know of; an `own()` dependency says it can't matter unless
   * it was theirs.
   */
  #narrowed(caller: SyncCaller, table: string, written: ReadonlySet<string>, mine: ReadonlySet<string>, parents: ReadonlyMap<string, Parents>): Among[] | null {
    const rule = this.#source.rules.tables.get(table)!;
    const role = rule.roles.get(caller.role)!;
    const parts: Among[] = [];
    for (const dependency of rule.dependsOn) {
      const own = rule.ownDependsOn.has(dependency);
      if (!written.has(dependency) || (own && !mine.has(dependency))) continue;
      const columns = rule.onDependsOn.get(dependency);
      const found = parents.get(dependency);
      if (!columns || !found || (own ? found.hiddenOwn : found.hidden)) return null;
      if (columns.some((column) => !role.columns.includes(column) || role.masked.has(column))) return null;
      const ids = [...found.named];
      if (ids.length > this.#limits.deltaRows || ids.reduce((total, id) => total + sizeOf(id), 0) > this.#limits.deltaSize * PARENTS_SHARE) return null;
      if (ids.length) for (const column of columns) if (!parts.some((part) => part.column === column && part.of === dependency)) parts.push({ column, ids, of: dependency });
    }
    return parts;
  }

  #read(caller: SyncCaller, table: string, parts: Parts, ids?: readonly string[]) {
    const found = visibleRows(this.#source, caller, table, { ids, parts });
    this.counters.rowsRead += found.ids.length;
    return found;
  }

  /** Whether a mask of the caller's role reads a table the rule depends on and that was `written` (by default any may have been; `mine`: as in `tablesDependingOn`): its rows are then sent again. */
  #masksRead(caller: SyncCaller, table: string, written?: ReadonlySet<string>, mine?: ReadonlySet<string>): boolean {
    const rule = this.#source.rules.tables.get(table)!;
    const counts = rule.dependsOn.filter((dependency) => (!written || written.has(dependency)) && (!mine || !rule.ownDependsOn.has(dependency) || mine.has(dependency)));
    return masksRead(this.#source, rule, caller.role, counts);
  }

  /** Sends a table's visible rows by ID and version, all of them or those `among` some parents, in as many messages as they need. `again`: the device is to ask for each. */
  #sendList(peer: Peer<C>, caller: SyncCaller, table: string, pass: Pass, { among, again }: { among?: Among; again: boolean }) {
    const whole = !among && seesWholeTable(this.#source.rules.tables.get(table)!, caller.role);
    const key = `${caller.role}\n${table}\n${peer.scopes.text}`;
    let list: List | undefined = whole ? pass.shared.lists.get(key) : undefined;
    if (!list) {
      const { version, rows } = visibleIds(this.#source, caller, table, { among, parts: peer.scopes.refs, again });
      list = { version, rows };
      this.counters.rowsRead += rows.length;
      if (whole) pass.shared.lists.set(key, list);
    }
    const { version } = list;
    // A device of protocol 1 drops what one message doesn't list.
    const parts = peer.p >= 2 ? (list.parts ??= splitList(list.rows, this.#limits.deltaSize)) : [list.rows];
    const about = among ? { among: { column: among.column, ids: [...among.ids] } } : {};
    parts.forEach((rows, index) => {
      peer.send({ t: "visible", version, table, rows, ...(parts.length > 1 ? { part: [index + 1, parts.length] as [number, number] } : {}), ...about });
    });
  }

  #split(tables: readonly SyncTableChanges[]): SyncTableChanges[][] {
    return split(tables, this.#limits.deltaRows, this.#limits.deltaSize);
  }

  /** The tables some rule depends on with `on()`. */
  #parentTables(): ReadonlySet<string> {
    this.#parents ??= new Set([...this.#source.rules.tables.values()].flatMap((rule) => [...rule.onDependsOn.keys()]));
    return this.#parents;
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
    const me = personKey(caller[scope.is]);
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

  /** A socket as its last `sync` left it. */
  #peerOf(ws: WebSocket, { sync, unsent }: SyncAttachment<C>): Peer<C> {
    return this.#peer(ws, sync?.n, sync?.p ?? 1, unsent, sync?.s);
  }

  #peer(ws: WebSocket, n: number | undefined, p: number, failed: string | undefined, scopes?: readonly string[]): Peer<C> {
    return {
      socket: true,
      n,
      p,
      scopes: scopesOf(scopes),
      send: (message) => {
        const text = encode(n === undefined || message.t === "error" || message.t === "reload" ? message : { ...message, n });
        try {
          ws.send(text);
        } catch (cause) {
          // Closed: its close handler forgets it.
          if (ws.readyState === CLOSING || ws.readyState === CLOSED) return;
          if (message.t !== "error" && message.t !== "reload") throw new UnsentMessageError(message, text.length, keyOf(message), cause);
          // Not even that it isn't synced can be said: a new socket starts over.
          return closeUnsent(ws);
        }
        this.#count(message, text.length);
        if (failed !== undefined && keyOf(message) === failed) {
          failed = undefined;
          const { unsent: _, ...rest } = attachmentOf<C>(ws)!;
          ws.serializeAttachment(rest);
        }
      },
      attachment: () => attachmentOf<C>(ws),
      store: (attachment) => ws.serializeAttachment(attachment),
      ...(this.#host.closeTryLater ? { tryLater: () => this.#host.closeTryLater!(ws) } : {}),
    };
  }

  #count(message: SyncReply, size: number) {
    if (message.t === "delta") {
      this.counters.deltas++;
      this.counters.deltaSize += size;
    } else if (message.t === "visible") {
      if (!message.part || message.part[0] === 1) this.counters.lists++;
      this.counters.listSize += size;
    } else if (message.t === "snapshot") this.counters.snapshots++;
  }

  #callerOf(caller: C, pass?: Pass): SyncCaller | null {
    const cached = pass?.callers.get(caller.identity);
    if (cached !== undefined) return cached;
    const found = this.#host.callerOf(caller);
    pass?.callers.set(caller.identity, found);
    return found;
  }

  #replicaSchema(role: string): string {
    this.#schemaVersion ??= this.#host.schemaVersion();
    return syncReplicaSchema(this.#schemaVersion, role);
  }

  #snapshot(attachment: SyncAttachment<C>, role: string): SyncReply {
    const socketPath = attachment.path ?? `/live/${this.#host.kind}/${encodeURIComponent(this.#host.objectName())}`;
    return { t: "snapshot", path: `${socketPath}/snapshot`, schema: this.#replicaSchema(role) };
  }

  /** A replica the caller may no longer hold as it is: a snapshot for a new role, `forbidden` for none. */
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
    const { keys } = peer.scopes;
    const state: SocketSyncState = {
      v,
      role,
      ...(peer.n === undefined ? {} : { n: peer.n }),
      ...(peer.p > 1 ? { p: peer.p } : {}),
      ...(attachment.sync?.check ? { check: true } : {}),
      ...(keys.length ? { s: [...keys] } : {}),
    };
    // A request keeps nothing after its answer; only a socket gets later deltas.
    if (peer.socket) (this.#synced ??= this.#scan()).add(attachment.socketId);
    if (attachment.sync?.v === v && attachment.sync.role === role && attachment.sync.n === peer.n && (attachment.sync.p ?? 1) === peer.p) return;
    try {
      peer.store({ ...attachment, sync: state } satisfies SyncAttachment<C>);
    } catch {
      // Closed: it is no longer listed. Or the host keeps so much there that its scopes don't fit.
      if (keys.length) throw new SyncRefusal("too_large");
    }
  }

  /** Stops the socket's deltas. `unsent`: the message that failed, to know it by. */
  #unsync(peer: Peer<C>, unsent?: string) {
    const attachment = peer.attachment();
    if (!attachment) return;
    this.#synced?.delete(attachment.socketId);
    if (!attachment.sync && unsent === undefined) return;
    try {
      peer.store({ ...attachment, sync: null, ...(unsent === undefined ? {} : { unsent }) } satisfies SyncAttachment<C>);
    } catch {
      // Closed.
    }
  }

  // ---- Dependencies without a change log --------------------------------------

  /**
   * Tables rules depend on that have no rule, so no change log: a catch-up
   * can't tell whether they changed and always sends `visible` for their
   * dependents. Each comes with the tables whose writes can write it
   * (itself, its parents through cascading foreign keys, and those whose
   * triggers write it).
   */
  #unloggedDependencies(): Map<string, Set<string>> {
    if (this.#unlogged) return this.#unlogged;
    const { rules, sql } = this.#source;
    const found = new Map<string, Set<string>>();
    for (const rule of rules.tables.values()) {
      for (const dependency of rule.dependsOn) {
        if (!rules.tables.has(dependency) && !found.has(dependency)) found.set(dependency, tablesReachingRules(sql, [dependency]));
      }
    }
    // Kept once it is whole: one that failed halfway is looked up again.
    return (this.#unlogged = found);
  }

  /** The unlogged dependencies a commit with these writes may have written. */
  #unloggedWritten(writes: ReadonlyMap<string, { table: string }>): Set<string> {
    const dependencies = this.#unloggedDependencies();
    const written = new Set<string>();
    if (dependencies.size === 0) return written;
    const tables = new Set([...writes.values()].map((write) => write.table.toLowerCase()));
    for (const [dependency, reaching] of dependencies) {
      if ([...reaching].some((table) => tables.has(table.toLowerCase()))) written.add(dependency);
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

/**
 * Splits table changes into parts of at most `max` rows (upserts and
 * removals) and about `maxSize` characters; always at least one part, and a
 * larger row in a part of its own.
 */
export function split(tables: readonly SyncTableChanges[], max: number, maxSize = Number.POSITIVE_INFINITY): SyncTableChanges[][] {
  const parts: SyncTableChanges[][] = [];
  let part: SyncTableChanges[] = [];
  let count = 0;
  let size = 0;
  /** Whether a row of this size starts a new part. */
  const next = (row: number) => {
    const full = count > 0 && (count >= max || size + row > maxSize);
    count = full ? 1 : count + 1;
    size = full ? row : size + row;
    return full;
  };
  for (const change of tables) {
    const { columns, ids, rows } = change.upsert;
    let upserted = 0;
    let removed = 0;
    /** The rows of the change up to these, less those in earlier parts. */
    const close = (upsertedTo: number, removedTo: number) => {
      if (upsertedTo === upserted && removedTo === removed) return;
      const whole = upsertedTo - upserted === ids.length && removedTo - removed === change.remove.length;
      const upsert = { columns, ids: ids.slice(upserted, upsertedTo), rows: rows.slice(upserted, upsertedTo) };
      part.push(whole ? change : { table: change.table, upsert, remove: change.remove.slice(removed, removedTo) });
      upserted = upsertedTo;
      removed = removedTo;
    };
    const startPart = (upsertedTo: number, removedTo: number) => {
      close(upsertedTo, removedTo);
      parts.push(part);
      part = [];
    };
    ids.forEach((id, index) => {
      if (next(sizeOf(id) + (rows[index] ?? []).reduce<number>((total, value) => total + sizeOf(value), 0))) startPart(index, 0);
    });
    change.remove.forEach((id, index) => {
      if (next(sizeOf(id))) startPart(ids.length, index);
    });
    close(ids.length, change.remove.length);
  }
  if (part.length || parts.length === 0) parts.push(part);
  return parts;
}

/** Splits a list into parts of about `maxSize` characters; always at least one. */
export function splitList(rows: VisibleMessage["rows"], maxSize: number): [id: RowId, version: number][][] {
  const parts: [RowId, number][][] = [];
  let start = 0;
  let size = 0;
  rows.forEach(([id], index) => {
    const row = sizeOf(id) + 18;
    if (index > start && size + row > maxSize) {
      parts.push(rows.slice(start, index));
      start = index;
      size = 0;
    }
    size += row;
  });
  parts.push(start === 0 ? rows : rows.slice(start));
  return parts;
}

/** About how much text a value is in a message; escapes and other characters than ASCII make it more. */
const sizeOf = (value: Json) => (typeof value === "string" ? value.length + 3 : 12);

/** The text of a table's changes or list, for the sockets it goes to unchanged. */
const texts = new WeakMap<object, string>();

function textOf(value: object): string {
  let text = texts.get(value);
  if (text === undefined) {
    text = JSON.stringify(value);
    texts.set(value, text);
  }
  return text;
}

/** The message as `JSON.stringify` writes it, its rows written out once per pass. */
function encode(message: SyncReply): string {
  if (message.t !== "delta" && message.t !== "visible") return JSON.stringify(message);
  const rows = message.t === "delta" ? `[${message.tables.map(textOf).join(",")}]` : textOf(message.rows);
  const fields = Object.entries(message).flatMap(([key, value]) => {
    if (value === undefined) return [];
    return `${JSON.stringify(key)}:${key === "tables" || key === "rows" ? rows : JSON.stringify(value)}`;
  });
  return `{${fields.join(",")}}`;
}

const tableOf = (message: SyncReply) =>
  message.t === "visible" ? ` of ${message.table}` : "tables" in message && message.tables[0] ? ` of ${message.tables[0].table}` : "";

/** Which message it is, short enough for an attachment. */
function keyOf(message: SyncReply): string {
  const [change] = "tables" in message && message.t !== "check" ? message.tables : [];
  const id = (message.t === "visible" ? message.rows[0]?.[0] : (change?.upsert.ids[0] ?? change?.remove[0])) ?? "";
  return `${message.t}${tableOf(message)} ${id.slice(0, 200)}`;
}

/** `WebSocket.readyState`s. */
const CLOSING = 2;
const CLOSED = 3;

function closeUnsent(ws: WebSocket) {
  try {
    ws.close(1011, "send failed");
  } catch {
    // Closed after all.
  }
}

function attachmentOf<C>(ws: WebSocket): SyncAttachment<C> | null {
  try {
    return ws.deserializeAttachment() as SyncAttachment<C> | null;
  } catch {
    return null;
  }
}
