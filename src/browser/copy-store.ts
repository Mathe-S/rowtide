import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { copyPath, memoryFiles, personFolder, savedOrMemoryFiles, type CopyFiles, type CopyLocation } from "./copy-files.js";
import { createCopy, DeviceCopy, objectKey, readHeader, upgradeCopy, type CopyHeader, type CopyMigrations, type CopyObject } from "./device-copy.js";
import { readEndedWrites, readSavedWrites, SavedWrites, type LateOutcome } from "./saved-writes.js";
import type { CopyWrite } from "../core/index.js";
import type { Clock } from "../core/index.js";

/** The host supplies its SQLite entry, storage namespace and retention policy. */
export type CopyStoreConfig = {
  readonly loadSqlite: () => Promise<Sqlite3Static>;
  readonly location: CopyLocation;
  readonly unusedMs: number;
};

export type CopyStoreOptions = {
  /** `saved`: the private file system where the browser allows it, else memory. `memory`: never saved ("view as"). */
  mode: "saved" | "memory";
  now?: Clock;
  /** Tests: the engine and the files to use instead of loading them. */
  sqlite3?: Sqlite3Static;
  files?: CopyFiles;
};

export type OpenCopyInput = {
  /** The signed-in person's ID, from the session; never shown in a file name. */
  person: string;
  object: CopyObject;
  /** The device code's `syncSchemaVersion` for this object. */
  schemaVersion: string;
  migrations: CopyMigrations;
  /** Runs once the copy is open, before anything reads it. */
  afterOpen?: (copy: DeviceCopy, opened: { created: boolean }) => void;
};

export class CopyStore {
  readonly #sqlite3: Sqlite3Static;
  readonly #files: CopyFiles;
  readonly #now: Clock;
  /** Why a `saved` store holds its copies in memory, or null. */
  readonly fallback: string | null;
  readonly #open = new Map<string, DeviceCopy>();
  readonly #opening = new Map<string, Promise<DeviceCopy>>();
  #closed = false;

  readonly #config: CopyStoreConfig;

  protected constructor(config: CopyStoreConfig, sqlite3: Sqlite3Static, files: CopyFiles, now: Clock, fallback: string | null) {
    this.#config = config;
    this.#sqlite3 = sqlite3;
    this.#files = files;
    this.#now = now;
    this.fallback = fallback;
  }

  static async open(options: CopyStoreOptions, config: CopyStoreConfig): Promise<CopyStore> {
    const sqlite3 = options.sqlite3 ?? (await config.loadSqlite());
    const now = options.now ?? Date.now;
    let files = options.files;
    let fallback: string | null = null;
    if (!files) {
      if (options.mode === "memory") files = memoryFiles(sqlite3);
      else ({ files, fallback } = await savedOrMemoryFiles(sqlite3, config.location));
    }
    const store = new this(config, sqlite3, files, now, fallback);
    await store.wipeUnused();
    return store;
  }

  /** Whether copies outlive the worker (in the private file system). */
  get saved(): boolean {
    return this.#files.kind === "opfs";
  }

  /** The person's copy of the object, opened or built. A copy already open is returned as it is. */
  async openCopy(input: OpenCopyInput): Promise<DeviceCopy> {
    this.#assertOpen();
    const path = await copyPath(this.#config.location, input.person, input.object);
    const open = this.#open.get(path);
    if (open && open.schemaVersion === input.schemaVersion) return open;
    open?.close();
    let opening = this.#opening.get(path);
    if (!opening) {
      opening = this.#openCopy(path, input).finally(() => this.#opening.delete(path));
      this.#opening.set(path, opening);
    }
    return opening;
  }

  /** Deletes one copy (the object answered that the person has no access). Returns whether there was one. */
  async wipeCopy(person: string, object: CopyObject): Promise<boolean> {
    this.#assertOpen();
    const path = await copyPath(this.#config.location, person, object);
    await this.#settle(path);
    this.#open.get(path)?.close();
    const held = this.#files.list().includes(path);
    if (held) this.#files.remove(path);
    return held;
  }

  /** Deletes every copy of one person (sign-out). Returns how many. */
  async wipePerson(person: string): Promise<number> {
    this.#assertOpen();
    const folder = await personFolder(this.#config.location, person);
    return this.#wipeWhere((path) => path.startsWith(folder));
  }

  /** Deletes every copy on this device. Returns how many. */
  async wipeAll(): Promise<number> {
    this.#assertOpen();
    return this.#wipeWhere(() => true);
  }

  /** Deletes copies unused past the retention period, and files that aren't readable copies. Open copies are in use. Returns how many. */
  async wipeUnused(): Promise<number> {
    this.#assertOpen();
    const oldest = this.#now() - this.#config.unusedMs;
    let wiped = 0;
    for (const path of this.#files.list()) {
      if (this.#open.has(path) || this.#opening.has(path)) continue;
      let header: CopyHeader | null = null;
      let db: Database | null = null;
      try {
        db = await this.#files.open(path);
        header = readHeader(db);
      } catch {
        header = null;
      } finally {
        if (db) this.#closeQuietly(path, db);
      }
      if (header && header.usedAt >= oldest) continue;
      this.#files.remove(path);
      wiped++;
    }
    return wiped;
  }

  /** Closes every copy and releases the files, so the next holder tab's worker can open them. */
  close() {
    if (this.#closed) return;
    for (const copy of [...this.#open.values()]) copy.close();
    this.#closed = true;
    this.#files.release();
  }

  // ---- Internals ------------------------------------------------------------

  #assertOpen() {
    if (this.#closed) throw new Error("The copy store is closed");
  }

  /** Waits for an open in progress, so a wipe never races it. */
  async #settle(path: string) {
    await this.#opening.get(path)?.catch(() => undefined);
  }

  /** Closes a database that may not be one (a file that failed to read). */
  #closeQuietly(path: string, db: Database) {
    try {
      this.#files.close(path, db);
    } catch {
      // Deleted next.
    }
  }

  async #wipeWhere(matches: (path: string) => boolean): Promise<number> {
    await Promise.all([...this.#opening.keys()].filter(matches).map((path) => this.#settle(path)));
    for (const copy of [...this.#open.values()]) if (matches(copy.path)) copy.close();
    const paths = this.#files.list().filter(matches);
    for (const path of paths) this.#files.remove(path);
    return paths.length;
  }

  async #openCopy(path: string, input: OpenCopyInput): Promise<DeviceCopy> {
    const object = objectKey(input.object);
    const now = this.#now();
    let db: Database | null = null;
    let header: CopyHeader | null = null;
    let empty = false;
    // The writes a copy of other code saved for this person and object: they go into the copy built in its place.
    let carried: { writes: CopyWrite<unknown>[]; ended: LateOutcome[] } | null = null;
    try {
      db = await this.#files.open(path);
      upgradeCopy(db);
      header = readHeader(db);
      empty = !header && Number(db.selectValue("SELECT count(*) FROM sqlite_schema")) === 0;
      if (header && header.person === input.person && header.object === object && header.schemaVersion !== input.schemaVersion)
        carried = { writes: readSavedWrites(db), ended: readEndedWrites(db) };
    } catch {
      // Not a database, or not a copy: built again below.
    }
    const usable = header && header.person === input.person && header.object === object && header.schemaVersion === input.schemaVersion;
    let created = false;
    if (!usable || !db) {
      // Anything but a new, empty file is deleted first: no migration runs over another copy.
      if (!empty || !db) {
        if (db) this.#closeQuietly(path, db);
        this.#files.remove(path);
        db = await this.#files.open(path);
      }
      try {
        // The object already ran cascades; deltas carry every row they changed, and a copy lacks parents.
        db.exec("PRAGMA foreign_keys = OFF");
        createCopy(db, { person: input.person, object, schemaVersion: input.schemaVersion, createdAt: now }, input.migrations);
        if (carried) {
          const built = db;
          const kept = carried;
          built.transaction(() => {
            const saved = new SavedWrites(built);
            saved.replace(kept.writes);
            for (const outcome of kept.ended) saved.end(outcome);
          });
        }
      } catch (error) {
        this.#files.close(path, db);
        this.#files.remove(path);
        throw error;
      }
      created = true;
    } else {
      db.exec({ sql: "UPDATE _copy SET used_at = ? WHERE id = 1", bind: [now] });
    }
    // Drizzle's table rebuilds switch foreign keys back on; a copy keeps them off.
    db.exec("PRAGMA foreign_keys = OFF");
    // A row an instant write replaces (`INSERT OR REPLACE`) fires its delete trigger too, so undo can put it back (undo-log.ts).
    db.exec("PRAGMA recursive_triggers = ON");
    const opened = db;
    const copy = new DeviceCopy(this.#sqlite3, opened, {
      path,
      header: readHeader(opened)!,
      now: this.#now,
      onClose: (closing) => {
        if (this.#open.get(path) === closing) this.#open.delete(path);
        this.#files.close(path, opened);
      },
    });
    this.#open.set(path, copy);
    try {
      input.afterOpen?.(copy, { created });
    } catch (error) {
      copy.close();
      throw error;
    }
    return copy;
  }
}
