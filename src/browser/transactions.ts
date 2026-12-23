import type { Database } from "@sqlite.org/sqlite-wasm";

/**
 * Transactions over SQLite WebAssembly. When a disk fails or is full, SQLite
 * often ends the transaction by itself. sqlite-wasm's own `transaction` and
 * `savepoint` (before 3.55) then send a `ROLLBACK` of nothing, and throw its
 * failure, "SQL logic error", in place of the disk's. A copy that waits for
 * the disk and one that isn't a database call for different things, so these
 * throw what went wrong first.
 */

function within<T>(db: Database, { begin, end, undo }: { begin: string; end: string; undo: string }, run: () => T): T {
  db.exec(begin);
  try {
    const result = run();
    db.exec(end);
    return result;
  } catch (error) {
    try {
      db.exec(undo);
    } catch {
      // Nothing is open any more. The first error says why.
    }
    throw error;
  }
}

/** Runs `run` in one transaction: all of it, or nothing when it throws. */
export const transaction = <T>(db: Database, run: () => T): T => within(db, { begin: "BEGIN", end: "COMMIT", undo: "ROLLBACK" }, run);

/** The same in a savepoint, so it nests, also in a transaction. */
export const savepoint = <T>(db: Database, run: () => T): T =>
  within(db, { begin: "SAVEPOINT part", end: "RELEASE part", undo: "ROLLBACK TO part; RELEASE part" }, run);
