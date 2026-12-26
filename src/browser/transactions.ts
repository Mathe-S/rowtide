import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

/**
 * Transactions over SQLite WebAssembly. When a disk fails or is full, SQLite
 * often ends the transaction by itself. sqlite-wasm's own `transaction` and
 * `savepoint` (before 3.55) then send a `ROLLBACK` of nothing, and throw its
 * failure, "SQL logic error", in place of the disk's. A replica that waits for
 * the disk and one that isn't a database call for different things, so these
 * throw what went wrong first.
 */

export type SqliteCalls = Pick<Sqlite3Static, "capi">;

/** Whether no transaction is open: none was begun, or SQLite has ended it. */
export const outsideTransaction = ({ capi }: SqliteCalls, db: Database): boolean => capi.sqlite3_get_autocommit(db.pointer!) !== 0;

function within<T>(sqlite3: SqliteCalls, db: Database, { begin, end, undo }: { begin: string; end: string; undo: string }, run: () => T): T {
  db.exec(begin);
  try {
    const result = run();
    db.exec(end);
    return result;
  } catch (error) {
    if (!outsideTransaction(sqlite3, db)) {
      try {
        db.exec(undo);
      } catch {
        // The first error says more.
      }
    }
    throw error;
  }
}

/** Runs `run` in one transaction: all of it, or nothing when it throws. */
export const transaction = <T>(sqlite3: SqliteCalls, db: Database, run: () => T): T => within(sqlite3, db, { begin: "BEGIN", end: "COMMIT", undo: "ROLLBACK" }, run);

/** The same in a savepoint, so it nests, also in a transaction. */
export const savepoint = <T>(sqlite3: SqliteCalls, db: Database, run: () => T): T =>
  within(sqlite3, db, { begin: "SAVEPOINT part", end: "RELEASE part", undo: "ROLLBACK TO part; RELEASE part" }, run);
