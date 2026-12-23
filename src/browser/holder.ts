import { isSyncSnapshot, type CopyRunner, type CopyWriteResult, type SyncErrorCode } from "../core/index.js";
import type { CopyStore } from "./copy-store.js";
import { userTables, quote } from "./copy-tables.js";
import type { DeltaMessage, DeltaResult, DeviceCopy, SnapshotResult, SyncMessage, VisibleMessage, VisibleResult } from "./device-copy.js";
import { CopyWrites, type CopyInboxItem, type CopyWrite, type DrainResult } from "./instant-writes.js";
import type { LateOutcome } from "./saved-writes.js";
import type { CopyAnswer, CopyMode, CopyQueryArgs, DeviceObjectSpec } from "./messages.js";
import type { RpcHandler } from "./rpc.js";

/**
 * The holder: what the holder tab's dedicated SQLite worker does for the hub
 * It keeps the copy stores and runs
 * the copy engine (`CopyStore`, `DeviceCopy`) as the hub asks; it never
 * opens a socket and never decides when to sync. The hub calls it over a
 * `MessagePort` one call at a time.
 *
 * - **Stores per mode.** `saved` (the private file system, or memory where
 *   it is refused) and `memory` ("view as": never saved) open on first
 *   use. Opening `saved` runs the engine's 30-day wipe.
 * - **Copies by ID.** `open` answers an ID the hub uses for that copy until
 *   this holder goes; a new holder hands out new IDs.
 * - **Snapshots** are fetched here, from the page's own origin with the
 *   token in `Authorization` only, so a large body never crosses the
 *   hub; the browser undoes brotli.
 * - **Queries** run the object's own handlers over a copy
 *   with the device code for its kind, as the person
 *   the hub names. They don't wait in the call queue (`HOLDER_IMMEDIATE_OPS`):
 *   a query is synchronous, so it never sees a message half applied, and it
 *   needn't wait behind a snapshot download. Each answer carries the
 *   version its rows show.
 * - **Instant writes**: `open` undoes
 *   whatever the copy's undo log holds (a worker that died with writes
 *   waiting left it), then runs the hub's waiting writes in order, before
 *   the hub learns the copy's ID, so nothing reads it in between. `write`
 *   runs a new one; `drain` takes every message waiting for the copy in one
 *   rebase; a snapshot runs the waiting writes again over its rows. The
 *   copy saves the list (`saved-writes.ts`), and a link's first `open`
 *   takes up what a closed browser left there.
 * - **Close** releases the files (the SAH pool pauses), so the next holder
 *   can open them.
 */

/** Operations served as they arrive rather than after the calls before them (`serveRpc`). */
export const HOLDER_IMMEDIATE_OPS = ["query"] as const;

export type HolderDeps<Caller> = {
  /** Opens a store; the worker's default retries the file system while a closing holder still holds it. */
  openStore(mode: CopyMode): Promise<CopyStore>;
  fetch: typeof fetch;
  /** The device code for an object kind, or null for a kind without one. */
  loadRunner(kind: string): Promise<CopyRunner<Caller> | null>;
};

export type CopyState = { label: string | null; version: number | null; savedVersion: number | null };
/** `writes`: the waiting writes as the copy lists them now, the ones it saved included; `ended`: writes that ended and no tab has heard of. */
export type OpenedCopy<Caller = unknown> = CopyState & {
  id: number;
  created: boolean;
  /** Whether the copy is kept on the device: false in memory, where nothing a closed browser left can be seen. */
  saved: boolean;
  writes: CopyWrite<Caller>[];
  ended: LateOutcome[];
};

export type SnapshotOutcome =
  | SnapshotResult
  /** The snapshot route refused: `code` is the live error code it sent, `http` for an answer without one. */
  | { status: "refused"; code: SyncErrorCode | "http"; httpStatus: number };

/**
 * `writes`: the hub's writes waiting for the object, run again in the copy
 * once it opens. `adopt`: the link's first opening, so the writes the copy
 * saved are taken up too, as `caller`, but for those made before `oldest`
 * or larger than `maxBytes`.
 */
export type OpenArgs<Caller = unknown> = {
  person: string;
  object: DeviceObjectSpec;
  mode: CopyMode;
  writes?: CopyWrite<Caller>[];
  adopt?: boolean;
  oldest?: number;
  maxBytes?: number;
  caller?: Caller | null;
};
export type ForgetArgs = CopyArgs & { ids: string[] };
export type CopyArgs = { id: number };
/** `keep`: list the write even if it doesn't run here (one the hub already sent). */
export type WriteArgs<Caller = unknown> = CopyArgs & { write: CopyWrite<Caller>; keep?: boolean };
export type DrainArgs = CopyArgs & { items: CopyInboxItem[] };
export type WipeCopyArgs = { person: string; object: { kind: string; name: string }; modes: readonly CopyMode[] };
export type WipePersonArgs = { person: string; modes: readonly CopyMode[] };

const stateOf = (copy: DeviceCopy): CopyState => ({ label: copy.label, version: copy.version, savedVersion: copy.savedVersion });

export class CopyHolder<Caller> {
  readonly #deps: HolderDeps<Caller>;
  readonly #stores = new Map<CopyMode, Promise<CopyStore>>();
  readonly #copies = new Map<number, DeviceCopy>();
  readonly #ids = new WeakMap<DeviceCopy, number>();
  readonly #writes = new WeakMap<DeviceCopy, CopyWrites<Caller>>();
  readonly #runners = new Map<string, Promise<CopyRunner<Caller> | null>>();
  #next = 1;
  #closed = false;

  constructor(deps: HolderDeps<Caller>) {
    this.#deps = deps;
  }

  /** Opens the mode's store; says whether copies are saved and, if not, why. */
  async prepare({ mode }: { mode: CopyMode }): Promise<{ saved: boolean; fallback: string | null }> {
    const store = await this.#store(mode);
    if (mode === "memory") return { saved: false, fallback: null };
    return { saved: store.saved, fallback: store.saved ? null : (store.fallback ?? "the private file system stayed busy") };
  }

  async open({ person, object, mode, writes = [], adopt, oldest, maxBytes, caller }: OpenArgs<Caller>): Promise<OpenedCopy<Caller>> {
    const store = await this.#store(mode);
    // Without device code (it failed to load), the writes wait with no effect in the copy.
    const runner = await this.#runner(object.kind).catch(() => null);
    let created = false;
    const copy = await store.openCopy({
      person,
      object: { kind: object.kind, name: object.name },
      schemaVersion: object.schemaVersion,
      migrations: object.migrations,
      afterOpen: (_copy, opened) => {
        created = opened.created;
      },
    });
    // Leftover undo entries first, then the hub's writes, all before anything can read the copy.
    const listed = this.#writesOf(copy).replace(runner, writes, { adopt, oldest, maxBytes, caller });
    let id = this.#ids.get(copy);
    if (id === undefined || copy.closed) {
      id = this.#next++;
      this.#ids.set(copy, id);
      this.#copies.set(id, copy);
    }
    return { id, created, saved: mode === "saved" && store.saved, ...stateOf(copy), writes: listed.writes, ended: listed.ended };
  }

  syncMessage({ id }: CopyArgs): SyncMessage {
    return this.#copy(id).syncMessage();
  }

  /** Fetches the snapshot the object pointed to and applies it. Throws when the request fails, so the hub retries. */
  async snapshot({ id, url, token }: CopyArgs & { url: string; token: string }): Promise<SnapshotOutcome> {
    this.#copy(id);
    const response = await this.#deps.fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", credentials: "omit" });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      const code = typeof body?.error?.code === "string" ? (body.error.code as SyncErrorCode) : "http";
      return { status: "refused", code, httpStatus: response.status };
    }
    const body: unknown = await response.json();
    if (!isSyncSnapshot(body)) throw new Error("The snapshot answer isn't a snapshot");
    // The copy may have closed while the body downloaded (a wipe).
    const copy = this.#copy(id);
    return this.#writesOf(copy).applySnapshot(await this.#runnerOf(copy), body);
  }

  /** One message, without the instant writes' rebase (`drain` is what the hub sends). */
  receive({ id, message }: CopyArgs & { message: DeltaMessage | VisibleMessage }): DeltaResult | VisibleResult {
    return this.#copy(id).receive(message);
  }

  /** Every message waiting for the copy, in one rebase with the instant writes. */
  async drain({ id, items }: DrainArgs): Promise<DrainResult & { whole: boolean }> {
    const runner = await this.#runnerOf(this.#copy(id));
    const copy = this.#copy(id);
    const result = this.#writesOf(copy).drain(runner, items);
    return { ...result, whole: copy.whole };
  }

  /** Runs a new instant write in the copy. The hub decides whether it is local before calling. */
  async write({ id, write, keep }: WriteArgs<Caller>): Promise<CopyWriteResult> {
    const runner = await this.#runnerOf(this.#copy(id));
    const copy = this.#copy(id);
    return this.#writesOf(copy).write(runner, write, { keep });
  }

  /** Takes writes off the copy's list: their tabs were told they ended. Returns the tables it changed. */
  async forget({ id, ids }: ForgetArgs): Promise<string[]> {
    const runner = await this.#runnerOf(this.#copy(id));
    const copy = this.#copy(id);
    return this.#writesOf(copy).forget(runner, ids);
  }

  /** A tab has heard of these ended writes (or the person dismissed them): the copy forgets them. */
  clearEnded({ id, ids }: ForgetArgs): LateOutcome[] {
    const copy = this.#copy(id);
    copy.savedWrites.clearEnded(ids);
    return copy.savedWrites.ended();
  }

  /** Empties the copy: the next `sync` asks for a snapshot. */
  reset({ id }: CopyArgs): CopyState {
    const copy = this.#copy(id);
    copy.reset();
    return stateOf(copy);
  }

  inspect({ id }: CopyArgs): CopyState & { tables: Record<string, number>; writes: string[] } {
    const copy = this.#copy(id);
    const tables: Record<string, number> = {};
    for (const table of userTables(copy.db)) tables[table] = Number(copy.db.selectValue(`SELECT count(*) FROM ${quote(table)}`));
    return { ...stateOf(copy), tables, writes: copy.undo.writes() };
  }

  /**
   * Runs a client query over the copy. Not ready while the copy has no
   * snapshot or rows it asked for after a `visible` are still out (its rows
   * would be short); otherwise local or not as `CopyRunner.run` decides.
   */
  async query({ id, method, args, caller }: CopyQueryArgs<Caller>): Promise<CopyAnswer> {
    const kind = this.#copy(id).object.split("/")[0] ?? "";
    const runner = await this.#runner(kind);
    if (!runner) return { local: false, reason: "no-method" };
    // Looked up again: the copy may have closed while the device code loaded.
    const copy = this.#copy(id);
    const { label, version } = copy;
    if (label === null || version === null || copy.pending > 0) return { local: false, reason: "not-ready" };
    const objectName = copy.object.slice(kind.length + 1);
    const result = runner.run(copy.storage(), { objectName, role: label.slice(label.lastIndexOf(":") + 1), method, args, caller });
    return result.local ? { ...result, version } : result;
  }

  /** Deletes one person's copy of one object in the given stores (the object answered `forbidden`). Rejects while the saved files are out of reach. */
  async wipeCopy({ person, object, modes }: WipeCopyArgs): Promise<boolean> {
    let wiped = false;
    const stores = await this.#storesToWipe(modes);
    for (const store of stores) wiped = (await store.wipeCopy(person, object)) || wiped;
    this.#reached(stores, modes);
    return wiped;
  }

  /** Deletes every copy of one person in the given stores (sign-out). Rejects while the saved files are out of reach: the wipe is still owed. */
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
    this.#copies.clear();
  }

  /** The operations the hub calls. */
  handlers(): Record<string, RpcHandler> {
    return {
      prepare: (args: { mode: CopyMode }) => this.prepare(args),
      open: (args: OpenArgs<Caller>) => this.open(args),
      syncMessage: (args: CopyArgs) => this.syncMessage(args),
      snapshot: (args: CopyArgs & { url: string; token: string }) => this.snapshot(args),
      receive: (args: CopyArgs & { message: DeltaMessage | VisibleMessage }) => this.receive(args),
      drain: (args: DrainArgs) => this.drain(args),
      write: (args: WriteArgs<Caller>) => this.write(args),
      forget: (args: ForgetArgs) => this.forget(args),
      clearEnded: (args: ForgetArgs) => this.clearEnded(args),
      reset: (args: CopyArgs) => this.reset(args),
      inspect: (args: CopyArgs) => this.inspect(args),
      query: (args: CopyQueryArgs<Caller>) => this.query(args),
      wipeCopy: (args: WipeCopyArgs) => this.wipeCopy(args),
      wipePerson: (args: WipePersonArgs) => this.wipePerson(args),
      // Answered in turn, so once the calls before it have ended.
      settle: () => null,
    };
  }

  // ---- Internals ------------------------------------------------------------

  #writesOf(copy: DeviceCopy): CopyWrites<Caller> {
    let writes = this.#writes.get(copy);
    if (!writes) {
      writes = new CopyWrites<Caller>(copy);
      this.#writes.set(copy, writes);
    }
    return writes;
  }

  /** The copy's device code for writes; a failed download leaves writes without effect here (the next call tries again). */
  #runnerOf(copy: DeviceCopy): Promise<CopyRunner<Caller> | null> {
    return this.#runner(copy.object.slice(0, copy.object.indexOf("/"))).catch(() => null);
  }

  #runner(kind: string): Promise<CopyRunner<Caller> | null> {
    let runner = this.#runners.get(kind);
    if (!runner) {
      runner = this.#deps.loadRunner(kind);
      runner.catch(() => this.#runners.delete(kind));
      this.#runners.set(kind, runner);
    }
    return runner;
  }

  #store(mode: CopyMode): Promise<CopyStore> {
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
  async #storesToWipe(modes: readonly CopyMode[]): Promise<CopyStore[]> {
    const stores: CopyStore[] = [];
    if (modes.includes("saved")) stores.push(await this.#store("saved"));
    const memory = this.#stores.get("memory");
    if (memory && modes.includes("memory")) stores.push(await memory);
    return stores;
  }

  /** Throws when a wipe of saved copies went to memory because the files stayed busy (`openStoreRetrying`). With a `fallback` there is no file system to save in, and nothing was. */
  #reached([saved]: readonly CopyStore[], modes: readonly CopyMode[]) {
    if (modes.includes("saved") && saved && !saved.saved && saved.fallback === null) throw new Error("The saved copies couldn't be opened");
  }

  #copy(id: number): DeviceCopy {
    if (this.#closed) throw new Error("The holder is closed");
    const copy = this.#copies.get(id);
    if (!copy || copy.closed) {
      this.#copies.delete(id);
      throw new CopyGoneError(id);
    }
    return copy;
  }
}

/** The copy behind an ID was closed (a wipe, a holder closing): the hub opens it again. */
export class CopyGoneError extends Error {
  constructor(id: number) {
    super(`Copy ${id} is closed`);
    this.name = "CopyGoneError";
  }
}

/** Waits between tries to open the saved store; the last is followed by memory copies. */
export const SAVED_STORE_RETRIES_MS = [100, 200, 400, 800, 1_600, 2_000];

/**
 * A store as the SQLite worker opens it. A holder tab that just closed may
 * still hold the files for a moment after its worker ended, and the SAH
 * pool then refuses them: the saved store is tried again, then falls back to
 * memory for this holder's life rather than wait on a lock that may not
 * clear. `open` opens the host's store (`CopyStore.open` with its config).
 */
export async function openStoreRetrying(
  mode: CopyMode,
  open: (options: { mode: CopyMode }) => Promise<CopyStore>,
  delays: readonly number[] = SAVED_STORE_RETRIES_MS,
): Promise<CopyStore> {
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
