import { isSyncSnapshot, SNAPSHOT_PAGES, type ReplicaRunner, type ReplicaWriteResult, type SnapshotLine, type SyncErrorCode } from "../core/index.js";
import type { ReplicaStore } from "./replica-store.js";
import type { ChangedRows } from "./row-changes.js";
import { userTables, quote } from "./replica-tables.js";
import type { DeltaMessage, DeltaResult, Replica, ScopeResult, SnapshotResult, SyncMessage, VisibleMessage, VisibleResult } from "./replica.js";
import { ReplicaWrites, type ReplicaInboxItem, type ReplicaWrite, type DrainResult } from "./instant-writes.js";
import type { LateOutcome } from "./saved-writes.js";
import type { ReplicaAnswer, ReplicaMode, ReplicaQueryArgs, DeviceObjectSpec, RowsAnswer, RowsAsked } from "./messages.js";
import type { RpcHandler } from "./rpc.js";

/**
 * The holder: what the holder tab's dedicated SQLite worker does for the hub
 * It keeps the replica stores and runs
 * the replica engine (`ReplicaStore`, `Replica`) as the hub asks; it never
 * opens a socket and never decides when to sync. The hub calls it over a
 * `MessagePort` one call at a time.
 *
 * - **Stores per mode.** `saved` (the private file system, or memory where
 *   it is refused) and `memory` ("view as": never saved) open on first
 *   use. Opening `saved` runs the engine's 30-day wipe.
 * - **Replicas by ID.** `open` answers an ID the hub uses for that replica until
 *   this holder goes; a new holder hands out new IDs.
 * - **Snapshots** are fetched here, from the page's own origin with the
 *   token in `Authorization` only, so a large body never crosses the
 *   hub; the browser undoes brotli. They come in pages (`SNAPSHOT_PAGES`),
 *   each written as it arrives, or whole from a host that sends one so.
 * - **Queries** run the object's own handlers over a replica
 *   with the device code for its kind, as the person
 *   the hub names. They don't wait in the call queue (`HOLDER_IMMEDIATE_OPS`):
 *   a query is synchronous, so it never sees a message half applied, and it
 *   needn't wait behind a snapshot download. Each answer carries the
 *   version its rows show. `rows` reads whole tables the same way, or what
 *   changed in them.
 * - **Instant writes**: `open` undoes
 *   whatever the replica's undo log holds (a worker that died with writes
 *   waiting left it), then runs the hub's waiting writes in order, before
 *   the hub learns the replica's ID, so nothing reads it in between. `write`
 *   runs a new one; `drain` takes every message waiting for the replica in one
 *   rebase; a snapshot runs the waiting writes again over its rows. The
 *   replica saves the list (`saved-writes.ts`), and a link's first `open`
 *   takes up what a closed browser left there.
 * - **Other code.** A holder runs its own build's device code, so it opens no
 *   replica of another schema version than that code's (`OtherCode`, before
 *   it reads the file): its queries would run over tables they weren't written
 *   for, and a waiting write would go to the next schema as it was, past the
 *   next build's `migrateWrite`. The hub then looks for a tab that has the code.
 *   A hub that wouldn't know to gets the replica as if the code had failed to load.
 * - **Close** releases the files (the SAH pool pauses), so the next holder
 *   can open them.
 */

/** Operations served as they arrive rather than after the calls before them (`serveRpc`). */
export const HOLDER_IMMEDIATE_OPS = ["query", "rows"] as const;

export type HolderDeps<Caller> = {
  /** Opens a store; the worker's default retries the file system while a closing holder still holds it. */
  openStore(mode: ReplicaMode): Promise<ReplicaStore>;
  fetch: typeof fetch;
  /** The device code for an object kind, or null for a kind without one. */
  loadRunner(kind: string): Promise<ReplicaRunner<Caller> | null>;
};

/** `version`: what the rows show (`Replica.shown`). `scopes`: the parts it holds (`Replica.scopes`). */
export type ReplicaState = { label: string | null; version: number | null; savedVersion: number | null; scopes: string[] };
/** `writes`: the waiting writes as the replica lists them now, the ones it saved included; `ended`: writes that ended unconfirmed and no tab has heard of. */
export type OpenedReplica<Caller = unknown> = ReplicaState & {
  id: number;
  created: boolean;
  /** Whether the replica is kept on the device: false in memory, where nothing a closed browser left can be seen. */
  saved: boolean;
  writes: ReplicaWrite<Caller>[];
  ended: LateOutcome[];
  /** Who a token last named here, and when (`Replica.rememberCaller`). */
  lastCaller: { caller: Caller; at: number } | null;
  /** The tables it holds rows in. Older holders don't say. */
  tables?: string[];
  /** The schema version the holder's device code for the kind is of, if it has some that says so. Older holders don't, and open a replica of any version. */
  code?: string;
};

export type SnapshotOutcome =
  /** `version`: null when the replica has yet to catch up before its rows show one state. */
  | { status: "applied"; version: number | null; tables: string[] }
  | Exclude<SnapshotResult, { status: "applied" }>
  /** The snapshot route refused: `code` is the live error code it sent, `http` for an answer without one. */
  | { status: "refused"; code: SyncErrorCode | "http"; httpStatus: number; emptied?: boolean }
  /** It broke off between two pages: the replica is empty until the next one. */
  | { status: "cut"; reason: string };

/** What the hub keeps of a write that ran: what it was made for. */
export type HolderWriteResult = ReplicaWriteResult & { life?: string; schemaVersion?: string; changedRows?: ChangedRows };

/** `readable`: the rows it still waited for are here, so queries are answered again. Older holders don't say. */
export type HolderDrainResult = DrainResult & { whole: boolean; scopes: string[]; readable?: boolean };

/** In place of an opened replica: the holder's device code is of this schema version, not the replica's. */
export type OtherCode = { otherCode: string };

/**
 * `writes`: the hub's writes waiting for the object, run again in the replica
 * once it opens. `adopt`: the link's first opening, so the writes the replica
 * saved are taken up too, as `caller`, but for those made before `oldest`,
 * larger than `maxBytes`, or that this code can't take over.
 * `ownCode`: the hub finds another tab when told that this one hasn't the
 * replica's code (`OtherCode`). A hub that doesn't say so (0.3.0-beta.1 and
 * before) gets the replica opened with none.
 */
export type OpenArgs<Caller = unknown> = {
  person: string;
  object: DeviceObjectSpec;
  mode: ReplicaMode;
  writes?: ReplicaWrite<Caller>[];
  adopt?: boolean;
  oldest?: number;
  maxBytes?: number;
  sent?: readonly string[];
  caller?: Caller | null;
  ownCode?: boolean;
};
export type RememberArgs<Caller = unknown> = ReplicaArgs & { caller: Caller; at: number };
export type ForgetArgs = ReplicaArgs & { ids: string[] };
export type ReplicaArgs = { id: number };
export type RowsArgs = ReplicaArgs & { tables: RowsAsked };
/** `keep`: list the write even if it doesn't run here (one the hub already sent). */
export type WriteArgs<Caller = unknown> = ReplicaArgs & { write: ReplicaWrite<Caller>; keep?: boolean };
/** `used`: the parts in use now, or until now. Of the others, those last used at `before` or earlier go, and the `room` last used longest ago. */
export type UseScopesArgs = ReplicaArgs & { used: readonly string[]; before: number; room?: number };
export type DrainArgs = ReplicaArgs & { items: ReplicaInboxItem[] };
export type WipeReplicaArgs = { person: string; object: { kind: string; name: string }; modes: readonly ReplicaMode[] };
export type WritesSavedArgs = { person: string; object: { kind: string; name: string }; mode: ReplicaMode };
export type WipePersonArgs = { person: string; modes: readonly ReplicaMode[] };

const stateOf = (replica: Replica): ReplicaState => ({ label: replica.label, version: replica.shown, savedVersion: replica.savedVersion, scopes: [...replica.scopes] });

export class ReplicaHolder<Caller> {
  readonly #deps: HolderDeps<Caller>;
  readonly #stores = new Map<ReplicaMode, Promise<ReplicaStore>>();
  readonly #replicas = new Map<number, Replica>();
  readonly #writes = new WeakMap<Replica, ReplicaWrites<Caller>>();
  readonly #runners = new Map<string, Promise<ReplicaRunner<Caller> | null>>();
  #next = 1;
  #closed = false;

  constructor(deps: HolderDeps<Caller>) {
    this.#deps = deps;
  }

  /** Opens the mode's store; says whether replicas are saved and, if not, why. */
  async prepare({ mode }: { mode: ReplicaMode }): Promise<{ saved: boolean; fallback: string | null }> {
    const store = await this.#store(mode);
    if (mode === "memory") return { saved: false, fallback: null };
    return { saved: store.saved, fallback: store.saved ? null : (store.fallback ?? "the private file system stayed busy") };
  }

  /** Answers `OtherCode` only to a caller that asks for it with `ownCode`. */
  open(args: OpenArgs<Caller> & { ownCode?: false }): Promise<OpenedReplica<Caller>>;
  open(args: OpenArgs<Caller>): Promise<OpenedReplica<Caller> | OtherCode>;
  async open({ person, object, mode, writes = [], adopt, oldest, maxBytes, sent, caller, ownCode }: OpenArgs<Caller>): Promise<OpenedReplica<Caller> | OtherCode> {
    const store = await this.#store(mode);
    // Without device code (it failed to load), the writes wait with no effect in the replica.
    let failed: { error: unknown } | null = null;
    let runner = await this.#runner(object.kind).catch((error: unknown) => {
      failed = { error };
      return null;
    });
    if (runner && !runs(runner, object.schemaVersion)) {
      if (ownCode) return { otherCode: runner.schemaVersion! };
      failed = { error: new Error(`This tab's code for ${object.kind} objects is of another schema version`) };
      runner = null;
    }
    let created = false;
    const replica = await store.openReplica({
      person,
      object: { kind: object.kind, name: object.name },
      schemaVersion: object.schemaVersion,
      migrations: object.migrations,
      afterOpen: (_replica, opened) => {
        created = opened.created;
      },
    });
    let listed: ReturnType<ReplicaWrites<Caller>["replace"]>;
    try {
      // Writes made for another schema mustn't go out before the code that brings them over is here: the hub opens again later.
      if (failed && adopt && [...replica.savedWrites.all(), ...writes].some((write) => write.schemaVersion !== undefined && write.schemaVersion !== replica.schemaVersion))
        throw (failed as { error: unknown }).error;
      // Leftover undo entries first, then the hub's writes, all before anything can read the replica.
      listed = this.#writesOf(replica).replace(runner, writes, { adopt, oldest, maxBytes, sent, caller });
    } catch (error) {
      // No link has it, until one opens it again.
      replica.leftAt = Date.now();
      throw error;
    }
    // A hub that went may have left it waiting for rows that come no more: nothing would tell the pages when it can be read again.
    replica.toSaved();
    // Each opening has an ID of its own: a download that a hub has left behind ends with the one before, and the hub that opened it now is told of every row.
    for (const [before, open] of this.#replicas) if (open === replica) this.#replicas.delete(before);
    const id = this.#next++;
    this.#replicas.set(id, replica);
    return { id, created, saved: mode === "saved" && store.saved, ...stateOf(replica), writes: listed.writes, ended: listed.ended, lastCaller: replica.lastCaller<Caller>(), tables: userTables(replica.db), ...(runner?.schemaVersion ? { code: runner.schemaVersion } : {}) };
  }

  /** The writes that wait in an object's replica, by ID and in order, also in one that this holder's device code can't open. */
  async writesSaved({ person, object, mode }: WritesSavedArgs): Promise<string[]> {
    return (await this.#store(mode)).writesSaved(person, object);
  }

  syncMessage({ id }: ReplicaArgs): SyncMessage {
    return this.#replica(id).syncMessage();
  }

  /** Fetches the snapshot the object pointed to and applies it. Throws when nothing of it came, so the hub retries over the rows the replica has. */
  async snapshot({ id, url, token }: ReplicaArgs & { url: string; token: string }): Promise<SnapshotOutcome> {
    this.#replica(id);
    const response = await this.#deps.fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: `${SNAPSHOT_PAGES}, application/json` },
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      const code = typeof body?.error?.code === "string" ? (body.error.code as SyncErrorCode) : "http";
      return { status: "refused", code, httpStatus: response.status };
    }
    const runner = await this.#runnerOf(this.#replica(id));
    let begun = false;
    try {
      const outcome = await this.#apply(id, runner, response, () => (begun = true));
      if (outcome) return outcome;
    } catch (error) {
      if (!begun || (error instanceof Error && error.name === "ReplicaGoneError")) throw error;
      return { status: "cut", reason: error instanceof Error ? error.message : "unknown error" };
    }
    if (!begun) throw new Error("The snapshot answer isn't a snapshot");
    return { status: "cut", reason: "The snapshot ended before its last page" };
  }

  /** Writes a snapshot as it arrives. Null when it ends without a last line; `begun` is called once it has emptied the replica. */
  async #apply(id: number, runner: ReplicaRunner<Caller> | null, response: Response, begun: () => void): Promise<SnapshotOutcome | null> {
    for await (const line of linesOf(response)) {
      // Looked up for each: the replica may close while the body downloads (a wipe).
      const replica = this.#replica(id);
      const writes = this.#writesOf(replica);
      if (line.t === "whole") {
        if (!isSyncSnapshot(line.body)) throw new Error("The snapshot answer isn't a snapshot");
        return writes.applySnapshot(runner, line.body);
      }
      if (line.t === "start") {
        begun();
        const mismatch = writes.beginSnapshot(line);
        if (mismatch) return mismatch;
      } else if (line.t === "rows") replica.addPage(line);
      else if (line.t === "error") return { status: "refused", code: line.error.code, httpStatus: response.status, emptied: true };
      else if (line.t === "end") {
        writes.endSnapshot(runner, line);
        return { status: "applied", version: replica.shown, tables: userTables(replica.db) };
      }
    }
    return null;
  }

  /** One message, without the instant writes' rebase (`drain` is what the hub sends). */
  receive({ id, message }: ReplicaArgs & { message: DeltaMessage | VisibleMessage }): DeltaResult | VisibleResult | ScopeResult {
    return this.#replica(id).receive(message);
  }

  /** Every message waiting for the replica, in one rebase with the instant writes. */
  async drain({ id, items }: DrainArgs): Promise<HolderDrainResult> {
    const runner = await this.#runnerOf(this.#replica(id));
    const replica = this.#replica(id);
    const waited = replica.pending > 0;
    const result = this.#writesOf(replica).drain(runner, items);
    return { ...result, whole: replica.whole, scopes: [...replica.scopes], ...(waited && replica.pending === 0 ? { readable: true } : {}) };
  }

  /** Notes which parts are used, and says which the replica needn't hold any longer. One that a waiting write needs stays: the write wouldn't show without it. */
  async useScopes({ id, used, before, room = 0 }: UseScopesArgs): Promise<string[]> {
    const runner = await this.#runnerOf(this.#replica(id));
    const replica = this.#replica(id);
    replica.inTransaction(() => replica.touchScopes(used));
    const kept = new Set([...used, ...this.#writesOf(replica).needs(runner)]);
    return replica
      .scopesByUse()
      .filter(({ key }) => !kept.has(key))
      .filter(({ usedAt }, index) => index < room || usedAt <= before)
      .map(({ key }) => key);
  }

  /** Runs a new instant write in the replica. The hub decides whether it is local before calling. */
  async write({ id, write, keep }: WriteArgs<Caller>): Promise<HolderWriteResult> {
    const runner = await this.#runnerOf(this.#replica(id));
    const writes = this.#writesOf(this.#replica(id));
    const result = writes.write(runner, write, { keep });
    const listed = writes.listed(write.id);
    return listed ? { ...result, life: listed.life, schemaVersion: listed.schemaVersion } : result;
  }

  /** Takes writes off the replica's list: their tabs were told they ended. Returns the tables it changed. */
  async forget({ id, ids }: ForgetArgs): Promise<string[]> {
    const runner = await this.#runnerOf(this.#replica(id));
    const replica = this.#replica(id);
    return this.#writesOf(replica).forget(runner, ids);
  }

  /** The hub sends these next (`SavedWrites.markSent`). */
  markSent({ id, ids }: ForgetArgs) {
    this.#writesOf(this.#replica(id)).markSent(ids);
  }

  /** A token named this caller at `at`: writes taken before one could be had run as it. Returns the tables that changed. */
  async remember({ id, caller, at }: RememberArgs<Caller>): Promise<string[]> {
    const runner = await this.#runnerOf(this.#replica(id));
    const replica = this.#replica(id);
    replica.rememberCaller(caller, at);
    return this.#writesOf(replica).madeBy(runner, caller);
  }

  /** A tab has heard of these ended writes (or the person dismissed them): the replica forgets them. */
  clearEnded({ id, ids }: ForgetArgs): LateOutcome[] {
    const replica = this.#replica(id);
    replica.savedWrites.clearEnded(ids);
    return replica.savedWrites.ended();
  }

  /** Empties the replica: the next `sync` asks for a snapshot. */
  reset({ id }: ReplicaArgs): ReplicaState {
    const replica = this.#replica(id);
    replica.reset();
    return stateOf(replica);
  }

  inspect({ id }: ReplicaArgs): ReplicaState & { tables: Record<string, number>; bytes: number; writes: string[] } {
    const replica = this.#replica(id);
    const tables: Record<string, number> = {};
    for (const table of userTables(replica.db)) tables[table] = Number(replica.db.selectValue(`SELECT count(*) FROM ${quote(table)}`));
    return { ...stateOf(replica), tables, bytes: replica.storage().sql.databaseSize, writes: replica.undo.writes() };
  }

  /**
   * Runs a client query over the replica. Not ready while the replica has no
   * snapshot or rows it asked for after a `visible` are still out (its rows
   * would be short); otherwise local or not as `ReplicaRunner.run` decides.
   */
  async query({ id, method, args, caller }: ReplicaQueryArgs<Caller>): Promise<ReplicaAnswer> {
    const runner = await this.#codeOf(this.#replica(id));
    if (!runner) return { local: false, reason: "no-method" };
    // Looked up again: the replica may have closed while the device code loaded.
    const replica = this.#replica(id);
    const { label, shown: version } = replica;
    if (label === null || version === null || replica.pending > 0) return { local: false, reason: "not-ready" };
    const objectName = replica.object.slice(replica.object.indexOf("/") + 1);
    const result = runner.run(replica.storage(), { objectName, role: label.slice(label.lastIndexOf(":") + 1), method, args, caller, scopes: replica.scopes });
    if (!result.local) return result;
    if (result.rows) replica.rowChanges.follow(result.rows);
    return { ...result, version, point: replica.rowChanges.point };
  }

  /** Whole tables of a replica, or what changed in each since a point: those that a query here could read, with the columns the role is sent. */
  async rows({ id, tables: asked }: RowsArgs): Promise<RowsAnswer> {
    const runner = await this.#codeOf(this.#replica(id));
    // Looked up again: the replica may have closed while the device code loaded.
    const { label, shown: version, pending, scopes, rowChanges } = this.#replica(id);
    if (label === null || version === null || pending > 0) return { local: false, reason: "not-ready" };
    const role = label.slice(label.lastIndexOf(":") + 1);
    const tables: Extract<RowsAnswer, { local: true }>["tables"] = {};
    for (const [table, { since, needs }] of Object.entries(asked)) {
      const may = runner?.table?.({ role, table, needs, scopes }) ?? { local: false as const, reason: "no-method" as const };
      tables[table] = may.local ? (rowChanges.read(table, since, may.columns) ?? { reason: "unruled" }) : { reason: may.reason };
    }
    return { local: true, version, point: rowChanges.point, tables };
  }

  /** No link uses it any more, unless it was opened again since. It stays open for the next one that does, until another replica needs the room. */
  leave({ id }: ReplicaArgs) {
    const replica = this.#replicas.get(id);
    if (replica) replica.leftAt = Date.now();
  }

  /** Deletes one person's replica of one object in the given stores (the object answered `forbidden`). Rejects while the saved files are out of reach. */
  async wipeReplica({ person, object, modes }: WipeReplicaArgs): Promise<boolean> {
    let wiped = false;
    const stores = await this.#storesToWipe(modes);
    for (const store of stores) wiped = (await store.wipeReplica(person, object)) || wiped;
    this.#reached(stores, modes);
    return wiped;
  }

  /** Deletes every replica of one person in the given stores (sign-out). Rejects while the saved files are out of reach: the wipe is still owed. */
  async wipePerson({ person, modes }: WipePersonArgs): Promise<number> {
    let wiped = 0;
    const stores = await this.#storesToWipe(modes);
    for (const store of stores) wiped += await store.wipePerson(person);
    this.#reached(stores, modes);
    return wiped;
  }

  /** Releases the files for the next holder. Calls after this fail. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const stores = await Promise.allSettled([...this.#stores.values()]);
    for (const result of stores) if (result.status === "fulfilled") result.value.close();
    this.#replicas.clear();
  }

  /** The operations the hub calls. */
  handlers(): Record<string, RpcHandler> {
    // For a hub that has just got this holder, and has opened nothing yet: what the one before it left open, no link uses.
    for (const replica of this.#replicas.values()) replica.leftAt ??= Date.now();
    return {
      prepare: (args: { mode: ReplicaMode }) => this.prepare(args),
      open: (args: OpenArgs<Caller>) => this.open(args),
      writesSaved: (args: WritesSavedArgs) => this.writesSaved(args),
      syncMessage: (args: ReplicaArgs) => this.syncMessage(args),
      snapshot: (args: ReplicaArgs & { url: string; token: string }) => this.snapshot(args),
      receive: (args: ReplicaArgs & { message: DeltaMessage | VisibleMessage }) => this.receive(args),
      drain: (args: DrainArgs) => this.drain(args),
      useScopes: (args: UseScopesArgs) => this.useScopes(args),
      write: (args: WriteArgs<Caller>) => this.write(args),
      forget: (args: ForgetArgs) => this.forget(args),
      markSent: (args: ForgetArgs) => this.markSent(args),
      remember: (args: RememberArgs<Caller>) => this.remember(args),
      clearEnded: (args: ForgetArgs) => this.clearEnded(args),
      reset: (args: ReplicaArgs) => this.reset(args),
      inspect: (args: ReplicaArgs) => this.inspect(args),
      query: (args: ReplicaQueryArgs<Caller>) => this.query(args),
      rows: (args: RowsArgs) => this.rows(args),
      leave: (args: ReplicaArgs) => this.leave(args),
      wipeReplica: (args: WipeReplicaArgs) => this.wipeReplica(args),
      wipePerson: (args: WipePersonArgs) => this.wipePerson(args),
      // Answered in turn, so once the calls before it have ended.
      settle: () => null,
    };
  }

  // ---- Internals ------------------------------------------------------------

  #writesOf(replica: Replica): ReplicaWrites<Caller> {
    let writes = this.#writes.get(replica);
    if (!writes) {
      writes = new ReplicaWrites<Caller>(replica);
      this.#writes.set(replica, writes);
    }
    return writes;
  }

  /** The replica's device code for writes; a failed download leaves writes without effect here (the next call tries again). */
  #runnerOf(replica: Replica): Promise<ReplicaRunner<Caller> | null> {
    return this.#codeOf(replica).catch(() => null);
  }

  /** The device code for the replica's kind, or null for a kind without one and for code of another schema version, which failed to load when the replica opened. */
  async #codeOf(replica: Replica): Promise<ReplicaRunner<Caller> | null> {
    const runner = await this.#runner(replica.object.slice(0, replica.object.indexOf("/")));
    return runner && runs(runner, replica.schemaVersion) ? runner : null;
  }

  #runner(kind: string): Promise<ReplicaRunner<Caller> | null> {
    let runner = this.#runners.get(kind);
    if (!runner) {
      runner = this.#deps.loadRunner(kind);
      runner.catch(() => this.#runners.delete(kind));
      this.#runners.set(kind, runner);
    }
    return runner;
  }

  #store(mode: ReplicaMode): Promise<ReplicaStore> {
    if (this.#closed) return Promise.reject(new Error("The holder is closed"));
    let store = this.#stores.get(mode);
    if (!store) {
      store = this.#deps.openStore(mode);
      store.catch(() => this.#stores.delete(mode));
      this.#stores.set(mode, store);
    }
    return store;
  }

  /**
   * The stores a wipe reaches: `saved` is opened if need be, since its files
   * outlive workers; `memory` only if open. A "view as" session wipes
   * `memory` alone, so it never touches the file system.
   */
  async #storesToWipe(modes: readonly ReplicaMode[]): Promise<ReplicaStore[]> {
    const stores: ReplicaStore[] = [];
    if (modes.includes("saved")) stores.push(await this.#store("saved"));
    const memory = this.#stores.get("memory");
    if (memory && modes.includes("memory")) stores.push(await memory);
    return stores;
  }

  /** Throws when a wipe of saved replicas went to memory because the files stayed busy (`openStoreRetrying`). With a `fallback` there is no file system to save in, and nothing was. */
  #reached([saved]: readonly ReplicaStore[], modes: readonly ReplicaMode[]) {
    if (modes.includes("saved") && saved && !saved.saved && saved.fallback === null) throw new Error("The saved replicas couldn't be opened");
  }

  #replica(id: number): Replica {
    if (this.#closed) throw new Error("The holder is closed");
    const replica = this.#replicas.get(id);
    if (!replica || replica.closed) {
      this.#replicas.delete(id);
      throw new ReplicaGoneError(id);
    }
    return replica;
  }
}

/** A snapshot's answer: its lines as they arrive when it is an array of pages (one cut off isn't a line), else all of it once it is here. */
async function* linesOf(response: Response): AsyncGenerator<SnapshotLine | { t: "whole"; body: unknown }> {
  let rest = "";
  for await (const text of textOf(response)) {
    rest += text;
    if (!rest.startsWith("[") && !rest.startsWith(",")) continue;
    const lines = rest.split("\n");
    rest = lines.pop()!;
    // Each has the array's own bracket or comma in front.
    for (const line of lines) yield JSON.parse(line.slice(1)) as SnapshotLine;
  }
  if (rest.trimStart().startsWith("{")) yield { t: "whole", body: JSON.parse(rest) };
}

async function* textOf(response: Response): AsyncGenerator<string> {
  if (!response.body) return yield await response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    // Left before its end: what is still to come isn't wanted.
    void reader.cancel().catch(() => undefined);
  }
}

/** Whether the device code is the one a replica of this schema version is read and written with. Code that names no version is taken at its word. */
const runs = (runner: { schemaVersion: string | null }, schemaVersion: string) => (runner.schemaVersion ?? schemaVersion) === schemaVersion;

/** The replica behind an ID was closed (a wipe, a holder closing): the hub opens it again. */
export class ReplicaGoneError extends Error {
  constructor(id: number) {
    super(`Replica ${id} is closed`);
    this.name = "ReplicaGoneError";
  }
}

/** Waits between tries to open the saved store; the last is followed by memory replicas. */
export const SAVED_STORE_RETRIES_MS = [100, 200, 400, 800, 1_600, 2_000];

/**
 * A store as the SQLite worker opens it. A holder tab that just closed may
 * still hold the files for a moment after its worker ended, and the SAH
 * pool then refuses them: the saved store is tried again, then falls back to
 * memory for this holder's life rather than wait on a lock that may not
 * clear. `open` opens the host's store (`ReplicaStore.open` with its config).
 */
export async function openStoreRetrying(
  mode: ReplicaMode,
  open: (options: { mode: ReplicaMode }) => Promise<ReplicaStore>,
  delays: readonly number[] = SAVED_STORE_RETRIES_MS,
): Promise<ReplicaStore> {
  if (mode === "memory") return open({ mode });
  for (const delay of delays) {
    try {
      return await open({ mode });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  try {
    return await open({ mode });
  } catch {
    return open({ mode: "memory" });
  }
}
