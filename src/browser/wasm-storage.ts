import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { bindAll } from "./replica-tables.js";

/**
 * A replica's database with the shape of a Durable Object's storage
 * (`ctx.storage.sql.exec` and `transactionSync`), so Drizzle's
 * `durable-sqlite` driver, and through it an object's query handlers, run
 * on the device unchanged. A statement without result columns (an UPDATE
 * or INSERT without RETURNING) has no column names to read.
 *
 * Differences from the object's storage, none of which Drizzle relies on:
 * - Each statement runs to completion when `exec` is called; the cursor
 *   then reads from memory.
 * - `rowsRead` is the number of rows returned, not rows scanned.
 * - Several statements in one string run in order without bindings, and
 *   the cursor is the last one's, as on the object; bindings with several
 *   statements are refused.
 * - `transactionSync` is a savepoint, so it nests and also works inside a
 *   transaction the replica opened (a rebase).
 *
 * The types are this module's own: the browser build has no Workers types.
 * The host hands `deviceStorage(sqlite3, db)` to `drizzle()` as the
 * object's `DurableObjectStorage`.
 */

/** A value SQLite hands back, as the object's storage gives it: BLOBs as ArrayBuffer. */
export type DeviceSqlValue = string | number | bigint | null | ArrayBuffer;
type Row = Record<string, DeviceSqlValue>;

export type DeviceSqlIterator<T> = IterableIterator<T> & { toArray(): T[] };

export type DeviceSqlCursor<T extends Row = Row> = DeviceSqlIterator<T> & {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  raw<U extends DeviceSqlValue[] = DeviceSqlValue[]>(): DeviceSqlIterator<U>;
  one(): T;
};

export type DeviceSqlStorage = {
  sql: {
    exec<T extends Row = Row>(query: string, ...bindings: unknown[]): DeviceSqlCursor<T>;
    readonly databaseSize: number;
  };
  transactionSync<T>(closure: () => T): T;
};

/** Whitespace, semicolons and comments: what may follow a statement without being another. */
const NOTHING_MORE = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/;

function iterate<T>(items: T[]): DeviceSqlIterator<T> {
  let index = 0;
  const iterator: DeviceSqlIterator<T> = {
    // index is below items.length when it is read.
    next: (): IteratorResult<T> => (index < items.length ? { done: false, value: items[index++]! } : { done: true, value: undefined }),
    toArray: () => {
      const rest = items.slice(index);
      index = items.length;
      return rest;
    },
    [Symbol.iterator]: () => iterator,
  };
  return iterator;
}

function cursor<T extends Row>(columns: string[], rows: DeviceSqlValue[][], rowsWritten: number): DeviceSqlCursor<T> {
  const objects = rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]])) as T);
  return Object.assign(iterate(objects), {
    columnNames: columns,
    rowsRead: rows.length,
    rowsWritten,
    raw: <U extends DeviceSqlValue[]>() => iterate(rows as U[]),
    one: () => {
      const [only] = objects;
      if (only === undefined) throw new Error("Expected exactly one result from SQL query, but got no results.");
      if (objects.length > 1) throw new Error("Expected exactly one result from SQL query, but got multiple results.");
      return only;
    },
  });
}

/** BLOBs come out of sqlite-wasm as Uint8Array views into a replica; the object gives ArrayBuffer. */
function value(raw: unknown): DeviceSqlValue {
  if (raw instanceof Uint8Array) return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  return raw as DeviceSqlValue;
}

function binding(raw: unknown): unknown {
  return raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
}

let savepoints = 0;

export function deviceStorage(sqlite3: Pick<Sqlite3Static, "capi">, db: Database): DeviceSqlStorage {
  /** Runs the first statement of `query`; returns its cursor and the text after it. */
  const step = (query: string, bindings: unknown[]) => {
    const statement = db.prepare(query);
    try {
      // SQLite compiles the first statement only; its text says where the next one starts.
      const rest = query.slice((sqlite3.capi.sqlite3_sql(statement.pointer!) ?? query).length);
      if (bindings.length && !NOTHING_MORE.test(rest)) throw new Error("Bindings apply to one statement; this query has several");
      if (bindings.length) bindAll(sqlite3, statement, bindings.map(binding));
      const columns = statement.columnCount ? statement.getColumnNames() : [];
      const rows: DeviceSqlValue[][] = [];
      while (statement.step()) rows.push((statement.get([]) as unknown[]).map(value));
      return { result: { columns, rows, written: columns.length ? 0 : db.changes() }, rest };
    } finally {
      statement.finalize();
    }
  };

  const exec = <T extends Row>(query: string, ...bindings: unknown[]): DeviceSqlCursor<T> => {
    let { result, rest } = step(query, bindings);
    while (!NOTHING_MORE.test(rest)) ({ result, rest } = step(rest, []));
    return cursor<T>(result.columns, result.rows, result.written);
  };

  return {
    sql: {
      exec,
      get databaseSize() {
        return Number(db.selectValue("PRAGMA page_count")) * Number(db.selectValue("PRAGMA page_size"));
      },
    },
    transactionSync<T>(closure: () => T): T {
      const name = `device_tx_${++savepoints}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const result = closure();
        db.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw error;
      }
    },
  };
}
