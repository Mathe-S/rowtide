import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

/** The databases a replica store opens, closes and deletes. */
export type ReplicaFiles = {
  /** `opfs`: saved between visits; `memory`: gone with the worker. */
  readonly kind: "opfs" | "memory";
  /**
   * Opens the database at `path`, creating an empty one, with the backend's settings applied. The store asks for
   * one at a time. It throws a `NoMoreFilesError` when the browser gives no more files: the store then makes
   * room, and asks again. `urgent`: there is no room to make, and a write waits in this one that goes out only
   * once it is open.
   */
  open(path: string, urgent?: boolean): Promise<Database>;
  /**
   * Opens an empty database where the store has just opened one that it can't use, and deleted it. At once: the
   * writes of that one are nowhere else until they are in this one. Left out, it is opened as any other.
   */
  openAnew?(path: string): Database;
  /** Opens a closed database only to read it, which takes no other file. Null, or left out, when it has to be opened as any other. */
  peek?(path: string): Database | null;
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

/** The browser gives no more files than the replicas have. */
export class NoMoreFilesError extends Error {
  constructor() {
    super("The browser gives no more files");
    this.name = "NoMoreFilesError";
  }
}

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

/** A database that is open has its WAL beside it, or for a moment, while it is made, a rollback journal. A worker that is ended leaves both. */
const FILES_WHEN_OPEN = 2;
/** Every browser gives a page this many at once. For more, the pool looks first. */
const FEW_FILES = 128;
/** The pool leaves the page as many. WebKit's page with none left can't read a font, and draws other letters from then on. */
const LEFT_TO_PAGE = 16;
/** It looks for as many more than it needs: so once for several openings. */
const FILES_AHEAD = 16;
/** A file that the browser didn't give is asked for again after this long: it may have failed for a reason that has passed. */
const ASKED_AGAIN_MS = 100;
/** A file of the pool's begins with this much about what it holds. */
const HEADER_BYTES = 4096;
/** How many files the browser has given the pool at once, and whether it gave none more. */
type Gave = { files: number; only: boolean };
/** That it gave none more holds for so long. To look again takes every file there is, for a moment. */
const ONLY_HOLDS_MS = 30 * 24 * 60 * 60_000;
/** Beside the pool's files is one whose name says it, and when that was. */
const GAVE = /^gave-(only-)?(\d+)-(\d+)$/;

async function folderOf({ poolName }: ReplicaLocation) {
  const home = await (await navigator.storage.getDirectory()).getDirectoryHandle(`.${poolName}`);
  return { home, files: await home.getDirectoryHandle(".opaque") };
}

/** Deletes the pool's files that hold nothing: those it keeps ready, and those the browser made and then gave no handle on. */
async function removeEmptyFiles(location: ReplicaLocation): Promise<void> {
  try {
    const { files } = await folderOf(location);
    const all: [name: string, file: FileSystemFileHandle][] = [];
    for await (const [name, file] of files.entries()) if (file.kind === "file") all.push([name, file as FileSystemFileHandle]);
    const sizes = await Promise.all(all.map(async ([name, file]) => ({ name, size: (await file.getFile()).size })));
    await Promise.allSettled(sizes.filter(({ size }) => size <= HEADER_BYTES).map(({ name }) => files.removeEntry(name)));
  } catch {
    // There is none yet, or the pool says what is wrong.
  }
}

/**
 * Readies the folder for the pool, which takes all of its files or none. Up to
 * 0.3.0-beta.5 it took more until the browser gave none, and no visit could
 * open it again: so when there are more than the browser is known to give
 * beside the page's own, those that hold nothing go. The store has this done
 * while SQLite loads: to list 235 files takes WebKit 18 ms.
 */
export async function readyFolder(location: ReplicaLocation): Promise<Gave> {
  let gave: Gave = { files: FEW_FILES, only: false };
  try {
    const { home, files } = await folderOf(location);
    for await (const name of home.keys()) {
      const [said, only, count, at] = GAVE.exec(name) ?? [];
      if (said) gave = { files: Number(count), only: only !== undefined && Date.now() - Number(at) < ONLY_HOLDS_MS };
    }
    const names = [];
    for await (const name of files.keys()) names.push(name);
    if (names.length > gave.files - LEFT_TO_PAGE) await removeEmptyFiles(location);
  } catch {
    // There is none yet.
  }
  return gave;
}

/** What the last store that had a pool may still do with it: another one in the same worker waits for that. */
const unfinished = new WeakMap<object, Promise<unknown>>();

/** Has later visits know it. */
async function remember(location: ReplicaLocation, { files, only }: Gave): Promise<void> {
  try {
    const { home } = await folderOf(location);
    for await (const name of home.keys()) if (GAVE.test(name)) await home.removeEntry(name);
    await home.getFileHandle(`gave-${only ? "only-" : ""}${files}-${Date.now()}`, { create: true });
  } catch {
    // The next visit finds out again.
  }
}

/**
 * Replicas in the private file system, through the SAH pool: opened
 * with `locking_mode = EXCLUSIVE`, which keeps WAL's index in memory so the
 * pool needs no shared memory, and `journal_mode = WAL`, which made writes a
 * third faster. Works only in a dedicated worker.
 *
 * The pool has a handle on every file it has, open or not, and WebKit gives a
 * page's process about 250 in all. So it stops short of those, for the page's
 * sake, and says so (`NoMoreFilesError`).
 */
export async function opfsFiles(sqlite3: Sqlite3Static, location: ReplicaLocation, ready = readyFolder(location)): Promise<ReplicaFiles> {
  let gave = await ready;
  // A holder tab that just closed may still hold the files: the
  // install then fails, and the next holder's worker tries again
  // on handover. By default a failed install
  // deletes the pool's files and is cached for good; these keep the files
  // and let the next try run.
  const pool = await sqlite3
    .installOpfsSAHPoolVfs({
      name: location.poolName,
      initialCapacity: 8,
      preserveOnInitFailure: true,
      ...{ forceReinitIfPreviouslyFailed: true }, // Not in the package's types (3.54.1), but read by its install.
    })
    .catch(async (error: unknown) => {
      // The browser may give fewer than it did. Not in this worker any more: WebKit keeps a file locked on which it gave it none.
      await removeEmptyFiles(location);
      throw error;
    });
  // A worker that released the pool before (`release`) takes it back.
  await unfinished.get(pool);
  if (pool.isPaused()) await pool.unpauseVfs();
  /** How many files the pool has, and how many of them hold something. */
  const capacity = () => Number(pool.getCapacity());
  const taken = () => Number(pool.getFileCount());
  const filesOf = (path: string) => pool.getFileNames().filter((name) => name === path || name.startsWith(`${path}-`));
  if (capacity() > gave.files) gave = { files: capacity(), only: false };
  /** As many as the pool may have without taking the page's own. */
  const mayHave = () => gave.files - LEFT_TO_PAGE;
  const learned = async (now: Gave) => {
    gave = now;
    await remember(location, now);
  };
  /** Deletes files it keeps ready, down to `kept`. The pool stops at one that won't go, which has given its handle back all the same. */
  const giveBack = async (kept: number) => {
    while (capacity() > Math.max(kept, taken())) await pool.reduceCapacity(capacity() - kept).catch(() => undefined);
  };
  // No more than its replicas take when all of them are open, and some: after a sign-out, say.
  await giveBack(FILES_WHEN_OPEN * taken() + FILES_AHEAD);
  let released = false;
  /**
   * Takes files until there are `needed`. For more than the browser is known
   * to give it looks whether it gives some more than that, and the page's own
   * on top. It may also give fewer than it did, when the page or another has
   * some. One that fails is asked for again, and only then known to be too many.
   */
  const take = async (needed: number, urgent: boolean) => {
    for (const again of [false, true]) {
      const looks = needed > mayHave();
      if (looks && gave.only) break;
      try {
        await pool.reserveMinimumCapacity(looks ? needed + FILES_AHEAD + LEFT_TO_PAGE : needed);
        if (looks && !released) await learned({ files: capacity(), only: false });
        return;
      } catch (error) {
        const files = capacity();
        // A full disk is another matter.
        if ((error as { name?: string } | null)?.name === "QuotaExceededError") {
          if (files < needed) throw error;
          return;
        }
        // And so is whatever it is when there are fewer than every browser gives.
        if (files < FEW_FILES - LEFT_TO_PAGE) throw error;
        // First of all: the page has none left now.
        await giveBack(files - LEFT_TO_PAGE);
        if (again) await learned({ files, only: true });
        else await new Promise((resolve) => setTimeout(resolve, ASKED_AGAIN_MS));
        if (released) return;
      }
    }
    // What waits in it goes before what the page may want.
    if (needed > (urgent ? gave.files : mayHave())) throw new NoMoreFilesError();
    await pool.reserveMinimumCapacity(needed);
  };
  const openNow = (path: string) => {
    const db = new pool.OpfsSAHPoolDb(path);
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      db.exec("PRAGMA journal_mode = WAL");
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  };
  return {
    kind: "opfs",
    open(path, urgent = false) {
      const opened = (async () => {
        // The store has read or written each that is open: with that SQLite has made its WAL.
        const needed = taken() + Math.max(0, FILES_WHEN_OPEN - filesOf(path).length);
        try {
          // One that a worker left open has all it needs.
          if (needed > taken()) await take(needed, urgent);
          if (!released) await giveBack(Math.max(needed, mayHave()));
        } finally {
          // Taken after the pool was paused, which gave back only what it had then.
          if (released) await giveBack(0);
        }
        if (released) throw new Error("The files were released");
        return openNow(path);
      })();
      unfinished.set(pool, opened.catch(() => undefined));
      return opened;
    },
    // There were files for the one before, and this one needs no more.
    openAnew: openNow,
    peek(path) {
      // What a worker that ended left in a WAL is only seen by opening both.
      if (filesOf(path).length !== 1) return null;
      return new sqlite3.oo1.DB({ filename: `file:${path}?immutable=1`, flags: "r", vfs: pool.vfsName });
    },
    close(_path, db) {
      db.close();
    },
    list: () => pool.getFileNames().filter((path) => path.startsWith(location.root) && path.endsWith(location.suffix)),
    remove(path) {
      for (const name of filesOf(path)) pool.unlink(name);
    },
    release() {
      released = true;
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
export async function savedOrMemoryFiles(sqlite3: Sqlite3Static, location: ReplicaLocation, ready?: Promise<Gave>): Promise<{ files: ReplicaFiles; fallback: string | null }> {
  if (typeof sqlite3.installOpfsSAHPoolVfs !== "function") return { files: memoryFiles(sqlite3), fallback: "no SAH pool in this build" };
  const storage = (globalThis.navigator as Navigator | undefined)?.storage;
  if (typeof storage?.getDirectory !== "function") return { files: memoryFiles(sqlite3), fallback: "no private file system" };
  try {
    await storage.getDirectory();
  } catch (error) {
    return { files: memoryFiles(sqlite3), fallback: `private file system refused: ${error instanceof Error ? error.name : String(error)}` };
  }
  return { files: await opfsFiles(sqlite3, location, ready), fallback: null };
}
