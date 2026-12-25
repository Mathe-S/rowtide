import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { replicaPath, memoryFiles, personFolder, savedOrMemoryFiles, type ReplicaFiles, type ReplicaLocation } from "./replica-files.js";
import { createReplica, isLater, rebuildReplica, Replica, objectKey, readHeader, upgradeReplica, type ReplicaHeader, type ReplicaMigrations, type ReplicaObject } from "./replica.js";
import { readEndedWrites, readSavedWrites, SavedWrites, type LateOutcome } from "./saved-writes.js";
import { setHostRules } from "./undo-log.js";
import type { ReplicaWrite } from "../core/index.js";
import type { Clock } from "../core/index.js";

/** The host supplies its SQLite entry, storage namespace and retention policy. */
export type ReplicaStoreConfig = {
  readonly loadSqlite: () => Promise<Sqlite3Static>;
  readonly location: ReplicaLocation;
  readonly unusedMs: number;
};

export type ReplicaStoreOptions = {
  /** `saved`: the private file system where the browser allows it, else memory. `memory`: never saved ("view as"). */
  mode: "saved" | "memory";
  now?: Clock;
  /** Tests: the engine and the files to use instead of loading them. */
  sqlite3?: Sqlite3Static;
  files?: ReplicaFiles;
};

export type OpenReplicaInput = {
  /** The signed-in person's ID, from the session; never shown in a file name. */
  person: string;
  object: ReplicaObject;
  /** The device code's `syncSchemaVersion` for this object. */
  schemaVersion: string;
  migrations: ReplicaMigrations;
  /** Runs once the replica is open, before anything reads it. */
  afterOpen?: (replica: Replica, opened: { created: boolean }) => void;
};

/** How often the disk may fail to read a file before that is deleted and built again. */
const READS_BEFORE_REBUILD = 3;

/** SQLite's code for what went wrong, or 0. */
const codeOf = (error: unknown) => ((error as { resultCode?: number } | null)?.resultCode ?? 0) & 0xff;
/** SQLite's own word that a file isn't a database, is damaged, or isn't laid out as a replica (`SQLITE_ERROR`: no such table or column). A failed read of the disk says nothing about the file. */
const notAReplica = (error: unknown) => [1, 11, 26].includes(codeOf(error));
/** The disk failed (`SQLITE_IOERR`). A full one, or one that gives no more files, says other things. Opening a replica and reading it writes nothing, so it failed to read. */
const unreadable = (error: unknown) => codeOf(error) === 10;

export class ReplicaStore {
  readonly #sqlite3: Sqlite3Static;
  readonly #files: ReplicaFiles;
  readonly #now: Clock;
  /** Why a `saved` store holds its replicas in memory, or null. */
  readonly fallback: string | null;
  readonly #open = new Map<string, Replica>();
  readonly #opening = new Map<string, Promise<Replica>>();
  /** Files read without being opened as a replica (`writesSaved`). */
  readonly #reading = new Map<string, Promise<string[]>>();
  /** How often the disk failed to read each file, since it last could. */
  readonly #unread = new Map<string, number>();
  #closed = false;

  readonly #config: ReplicaStoreConfig;

  protected constructor(config: ReplicaStoreConfig, sqlite3: Sqlite3Static, files: ReplicaFiles, now: Clock, fallback: string | null) {
    this.#config = config;
    this.#sqlite3 = sqlite3;
    this.#files = files;
    this.#now = now;
    this.fallback = fallback;
  }

  static async open(options: ReplicaStoreOptions, config: ReplicaStoreConfig): Promise<ReplicaStore> {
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

  /** Whether replicas outlive the worker (in the private file system). */
  get saved(): boolean {
    return this.#files.kind === "opfs";
  }

  /** The person's replica of the object, opened or built. A replica already open is returned as it is. */
  async openReplica(input: OpenReplicaInput): Promise<Replica> {
    this.#assertOpen();
    const path = await replicaPath(this.#config.location, input.person, input.object);
    const open = this.#open.get(path);
    if (open && open.schemaVersion === input.schemaVersion) return open;
    open?.close();
    let opening = this.#opening.get(path);
    if (!opening) {
      const reading = this.#reading.get(path)?.catch(() => undefined);
      opening = (reading ? reading.then(() => this.#openReplica(path, input)) : this.#openReplica(path, input)).finally(() => this.#opening.delete(path));
      this.#opening.set(path, opening);
    }
    return opening;
  }

  /** The writes that wait in the person's replica of the object, by ID and in order, whatever its schema version. The file is only read, and closed again. */
  async writesSaved(person: string, object: ReplicaObject): Promise<string[]> {
    this.#assertOpen();
    const path = await replicaPath(this.#config.location, person, object);
    await this.#settle(path);
    const open = this.#open.get(path);
    if (open) return open.savedWrites.all().map(({ id }) => id);
    if (!this.#files.list().includes(path)) return [];
    const reading = this.#readsWrites(path, person, objectKey(object)).finally(() => this.#reading.delete(path));
    this.#reading.set(path, reading);
    return reading;
  }

  /** Deletes one replica (the object answered that the person has no access). Returns whether there was one. */
  async wipeReplica(person: string, object: ReplicaObject): Promise<boolean> {
    this.#assertOpen();
    const path = await replicaPath(this.#config.location, person, object);
    await this.#settle(path);
    this.#open.get(path)?.close();
    const held = this.#files.list().includes(path);
    if (held) this.#files.remove(path);
    return held;
  }

  /** Deletes every replica of one person (sign-out). Returns how many. */
  async wipePerson(person: string): Promise<number> {
    this.#assertOpen();
    const folder = await personFolder(this.#config.location, person);
    return this.#wipeWhere((path) => path.startsWith(folder));
  }

  /** Deletes every replica on this device. Returns how many. */
  async wipeAll(): Promise<number> {
    this.#assertOpen();
    return this.#wipeWhere(() => true);
  }

  /** Deletes replicas unused past the retention period, and files that aren't readable replicas. Open replicas are in use. Returns how many. */
  async wipeUnused(): Promise<number> {
    this.#assertOpen();
    const oldest = this.#now() - this.#config.unusedMs;
    let wiped = 0;
    for (const path of this.#files.list()) {
      if (this.#open.has(path) || this.#opening.has(path)) continue;
      let header: ReplicaHeader | null = null;
      let db: Database | null = null;
      try {
        db = await this.#files.open(path);
        header = readHeader(db);
      } catch (error) {
        // One that can't be read now may hold writes no server has.
        if (!notAReplica(error)) continue;
      } finally {
        if (db) this.#closeQuietly(path, db);
      }
      if (header && header.usedAt >= oldest) continue;
      this.#files.remove(path);
      wiped++;
    }
    return wiped;
  }

  /** Closes every replica and releases the files, so the next holder tab's worker can open them. */
  close() {
    if (this.#closed) return;
    for (const replica of [...this.#open.values()]) replica.close();
    this.#closed = true;
    this.#files.release();
  }

  // ---- Internals ------------------------------------------------------------

  #assertOpen() {
    if (this.#closed) throw new Error("The replica store is closed");
  }

  #busy(path: string): Promise<unknown> | undefined {
    return this.#opening.get(path) ?? this.#reading.get(path);
  }

  /** Waits for an open or a read in progress, so nothing races it. */
  async #settle(path: string) {
    for (let busy = this.#busy(path); busy; busy = this.#busy(path)) await busy.catch(() => undefined);
  }

  async #readsWrites(path: string, person: string, object: string): Promise<string[]> {
    const db = await this.#files.open(path);
    try {
      const header = readHeader(db);
      // One of someone else, or that isn't a replica, is built again without them.
      return header?.person === person && header.object === object ? readSavedWrites(db).map(({ id }) => id) : [];
    } catch (error) {
      if (notAReplica(error)) return [];
      throw error;
    } finally {
      this.#closeQuietly(path, db);
    }
  }

  /** Closes a database that may not be one (a file that failed to read). */
  #closeQuietly(path: string, db: Database) {
    try {
      this.#files.close(path, db);
    } catch {
      // It is given up on, or deleted next.
    }
  }

  async #wipeWhere(matches: (path: string) => boolean): Promise<number> {
    await Promise.all([...this.#opening.keys(), ...this.#reading.keys()].filter(matches).map((path) => this.#settle(path)));
    for (const replica of [...this.#open.values()]) if (matches(replica.path)) replica.close();
    const paths = this.#files.list().filter(matches);
    for (const path of paths) this.#files.remove(path);
    return paths.length;
  }

  async #openReplica(path: string, input: OpenReplicaInput): Promise<Replica> {
    const object = objectKey(input.object);
    const now = this.#now();
    let db: Database | null = null;
    let header: ReplicaHeader | null = null;
    let empty = false;
    let later = false;
    // The writes a replica of this person and object saved: they go into one built in its place. Read before anything is written to the file.
    let carried: { writes: ReplicaWrite<unknown>[]; ended: LateOutcome[] } | null = null;
    try {
      db = await this.#files.open(path);
      header = readHeader(db);
      later = header !== null && isLater(db);
      empty = !header && Number(db.selectValue("SELECT count(*) FROM sqlite_schema")) === 0;
      if (header && header.person === input.person && header.object === object) carried = { writes: readSavedWrites(db, header.schemaVersion), ended: readEndedWrites(db) };
    } catch (error) {
      // Not a database, or not a replica: built again below. A read that failed may work the next time, and the file may hold writes no server has: the link opens it again later.
      const failures = (this.#unread.get(path) ?? 0) + (unreadable(error) ? 1 : 0);
      if (!notAReplica(error) && failures < READS_BEFORE_REBUILD) {
        this.#unread.set(path, failures);
        if (db) this.#closeQuietly(path, db);
        throw error;
      }
    }
    this.#unread.delete(path);
    let usable = carried !== null && !later && header?.schemaVersion === input.schemaVersion;
    if (db && usable) {
      try {
        upgradeReplica(this.#sqlite3, db);
      } catch (error) {
        // As it was, for the next opening: no room for it, say. One that SQLite can't upgrade is built again, with its writes.
        if (!notAReplica(error)) {
          this.#closeQuietly(path, db);
          throw error;
        }
        usable = false;
      }
    }
    let created = false;
    // The object already ran cascades; deltas carry every row they changed, and a replica lacks parents.
    const foreignKeysOff = "PRAGMA foreign_keys = OFF";
    const made = { person: input.person, object, schemaVersion: input.schemaVersion, createdAt: now };
    const carry = (into: Database) => {
      const saved = new SavedWrites(into);
      saved.replace(carried?.writes ?? []);
      for (const outcome of carried?.ended ?? []) saved.end(outcome);
    };
    if (db && !usable && carried && carried.writes.length + carried.ended.length > 0) {
      const old = db;
      try {
        old.exec(foreignKeysOff);
        setHostRules(this.#sqlite3, old, true);
        rebuildReplica(this.#sqlite3, old, made, input.migrations, () => carry(old));
        created = true;
      } catch (error) {
        // As it was, with its writes, for the next opening. One that is damaged, or that SQLite can't clear, makes way for a new file with its writes, below.
        if (!notAReplica(error)) {
          this.#closeQuietly(path, old);
          throw error;
        }
      }
    }
    if (!created && (!usable || !db)) {
      // Anything but a new, empty file is deleted first: no migration runs over another replica.
      if (!empty || !db) {
        if (db) this.#closeQuietly(path, db);
        this.#files.remove(path);
        db = await this.#files.open(path);
      }
      try {
        db.exec(foreignKeysOff);
        const built = db;
        createReplica(this.#sqlite3, built, made, input.migrations, () => carry(built));
      } catch (error) {
        this.#files.close(path, db);
        this.#files.remove(path);
        throw error;
      }
      created = true;
    }
    const opened = db!;
    let replica: Replica;
    try {
      if (!created) opened.exec({ sql: "UPDATE _replica SET used_at = ? WHERE id = 1", bind: [now] });
      // Drizzle's table rebuilds switch foreign keys back on; a replica keeps them off.
      opened.exec(foreignKeysOff);
      // A row an instant write replaces (`INSERT OR REPLACE`) fires its delete trigger too, so undo can put it back (undo-log.ts).
      opened.exec("PRAGMA recursive_triggers = ON");
      setHostRules(this.#sqlite3, opened, false);
      replica = new Replica(this.#sqlite3, opened, {
        path,
        header: readHeader(opened)!,
        now: this.#now,
        onClose: (closing) => {
          if (this.#open.get(path) === closing) this.#open.delete(path);
          this.#files.close(path, opened);
        },
      });
    } catch (error) {
      // Left open, the file couldn't be opened again until its tab goes.
      this.#closeQuietly(path, opened);
      throw error;
    }
    this.#open.set(path, replica);
    try {
      input.afterOpen?.(replica, { created });
    } catch (error) {
      replica.close();
      throw error;
    }
    return replica;
  }
}
