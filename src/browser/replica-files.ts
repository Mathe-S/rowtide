import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

/** The databases a replica store opens, closes and deletes. */
export type ReplicaFiles = {
  /** `opfs`: saved between visits; `memory`: gone with the worker. */
  readonly kind: "opfs" | "memory";
  /** Opens the database at `path`, creating an empty one, with the backend's settings applied. */
  open(path: string): Promise<Database>;
  /** Closes a database `open` returned. A memory database stays until removed or released. */
  close(path: string, db: Database): void;
  /** The databases held (not their journals). */
  list(): string[];
  /** Deletes a closed database and its journals. */
  remove(path: string): void;
  /** Closes everything and lets the next worker open the files (the holder tab's hand-over). */
  release(): void;
};

/** Keep these settings stable across upgrades to reopen the same files. */
export type ReplicaLocation = {
  readonly poolName: string;
  readonly root: string;
  readonly suffix: string;
};

const KIND = /^[a-z][a-z0-9-]{0,31}$/;

/** A name's SHA-256, its first 16 bytes in hex: what a file name holds instead of a person's or site's ID. */
export async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The folder holding every replica of one person. */
export async function personFolder(location: ReplicaLocation, person: string): Promise<string> {
  if (!person) throw new Error("A replica belongs to a person");
  return `${location.root}${await digest(person)}/`;
}

/** The database path of one person's replica of one object. */
export async function replicaPath(location: ReplicaLocation, person: string, object: { kind: string; name: string }): Promise<string> {
  if (!KIND.test(object.kind)) throw new Error(`"${object.kind}" can't name a replica`);
  return `${await personFolder(location, person)}${object.kind}-${await digest(object.name)}${location.suffix}`;
}

/**
 * Replicas in the private file system, through the SAH pool: opened
 * with `locking_mode = EXCLUSIVE`, which keeps WAL's index in memory so the
 * pool needs no shared memory, and `journal_mode = WAL`, which made writes a
 * third faster. Works only in a dedicated worker.
 */
export async function opfsFiles(sqlite3: Sqlite3Static, location: ReplicaLocation): Promise<ReplicaFiles> {
  // A holder tab that just closed may still hold the files: the
  // install then fails, and the next holder's worker tries again
  // on handover. By default a failed install
  // deletes the pool's files and is cached for good; these keep the files
  // and let the next try run.
  const pool = await sqlite3.installOpfsSAHPoolVfs({
    name: location.poolName,
    initialCapacity: 8,
    preserveOnInitFailure: true,
    ...{ forceReinitIfPreviouslyFailed: true }, // Not in the package's types (3.54.1), but read by its install.
  });
  // A worker that released the pool before (`release`) takes it back.
  if (pool.isPaused()) await pool.unpauseVfs();
  const filesOf = (path: string) => pool.getFileNames().filter((name) => name === path || name.startsWith(`${path}-`));
  return {
    kind: "opfs",
    async open(path) {
      // Room for one more database, its WAL and the rollback journal used while WAL is turned on.
      await pool.reserveMinimumCapacity(Number(pool.getFileCount()) + 3);
      const db = new pool.OpfsSAHPoolDb(path);
      try {
        db.exec("PRAGMA locking_mode = EXCLUSIVE");
        db.exec("PRAGMA journal_mode = WAL");
      } catch (error) {
        db.close();
        throw error;
      }
      return db;
    },
    close(_path, db) {
      db.close();
    },
    list: () => pool.getFileNames().filter((path) => path.startsWith(location.root) && path.endsWith(location.suffix)),
    remove(path) {
      for (const name of filesOf(path)) pool.unlink(name);
    },
    release() {
      pool.pauseVfs();
    },
  };
}

/** Replicas in memory: nothing reaches the file system. A database lives until removed or released. */
export function memoryFiles(sqlite3: Sqlite3Static): ReplicaFiles {
  const databases = new Map<string, Database>();
  return {
    kind: "memory",
    async open(path) {
      let db = databases.get(path);
      if (!db) {
        db = new sqlite3.oo1.DB(":memory:", "c");
        databases.set(path, db);
      }
      return db;
    },
    close() {
      // Kept, so the replica outlives a closed screen as long as the store does.
    },
    list: () => [...databases.keys()],
    remove(path) {
      databases.get(path)?.close();
      databases.delete(path);
    },
    release() {
      for (const db of databases.values()) db.close();
      databases.clear();
    },
  };
}

/**
 * The private file system when the browser allows it, else memory with the
 * reason: `getDirectory()` throws in Safari private browsing, and
 * there is no SAH pool outside a browser.
 */
export async function savedOrMemoryFiles(sqlite3: Sqlite3Static, location: ReplicaLocation): Promise<{ files: ReplicaFiles; fallback: string | null }> {
  if (typeof sqlite3.installOpfsSAHPoolVfs !== "function") return { files: memoryFiles(sqlite3), fallback: "no SAH pool in this build" };
  const storage = (globalThis.navigator as Navigator | undefined)?.storage;
  if (typeof storage?.getDirectory !== "function") return { files: memoryFiles(sqlite3), fallback: "no private file system" };
  try {
    await storage.getDirectory();
  } catch (error) {
    return { files: memoryFiles(sqlite3), fallback: `private file system refused: ${error instanceof Error ? error.name : String(error)}` };
  }
  return { files: await opfsFiles(sqlite3, location), fallback: null };
}
