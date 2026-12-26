import {
  syncReplicaSchema,
  SyncRefusal,
  type Json,
  type SnapshotLine,
  type SnapshotTable,
  type SyncCaller,
  type SyncSnapshot,
  type WireError,
} from "../core/index.js";
import { syncState } from "./change-log.js";
import { objectLife } from "./sync-tables.js";
import { visiblePage, visibleRows, type SyncSource } from "./visible-rows.js";

/**
 * The first snapshot of a replica: the caller's visible rows of every ruled
 * table. The device applies it, then sends `sync` with its version and
 * catches up over the socket.
 *
 * - **In pages** (`snapshotStream`), for a device that asks for them
 *   (`acceptsPages`). The object reads one page by key in each turn and
 *   goes on with its other work in between, so it never holds more than a
 *   page. Rows may change between two pages. The version is therefore taken
 *   before the first: the deltas from there bring what changed meanwhile,
 *   and the device shows the rows once it has reached the version of the
 *   last page.
 * - **Whole** (`readSnapshot`), for any other device: everything is read in
 *   one synchronous turn, so no write lands between two tables and `version`
 *   is exact.
 *
 * A table the role holds nothing of is listed empty, so the device clears it.
 * So is one sent in parts: the device asks for its parts on its socket
 * (`follow`), so an object of many rows opens with those alone.
 */
type Db<Sql> = { values<T extends unknown[]>(query: Sql): T[] };

export function readSnapshot<Sql, D extends Db<Sql>>(
  source: SyncSource<Sql, D>,
  caller: SyncCaller | null,
  /** Computed after the rows are read, as part of the same turn. */
  schemaVersion: () => string,
): SyncSnapshot {
  if (!caller) throw new SyncRefusal("forbidden");
  const { version } = syncState(source.sql);
  const tables = [...source.rules.tables.keys()].map((table): SnapshotTable => {
    const { columns, ids, rows } = visibleRows(source, caller, table);
    return { table, columns, ids, rows };
  });
  return { schema: syncReplicaSchema(schemaVersion(), caller.role), version, life: objectLife(source.sql), tables };
}

/** Rows in a page at most, and about how much text it is read for. */
export const MAX_PAGE_ROWS = 500;
export const PAGE_SIZE = 256 * 1024;
/** Rows of a table's first page, before the size of its rows is known. */
const FIRST_PAGE_ROWS = 50;

export type SnapshotPages = {
  /** The caller's role now, or null for none: asked again before each page. */
  caller: () => SyncCaller | null;
  schemaVersion: () => string;
  /** Other limits than `MAX_PAGE_ROWS` and `PAGE_SIZE`. */
  limits?: Partial<{ rows: number; size: number }>;
};

/**
 * A snapshot's lines, each read as it is asked for: in one synchronous turn,
 * with anything between two. Throws `forbidden` for a caller with no role;
 * one who loses it, or gets another, between two pages is told in the last
 * line, as is the reader of an object that started over.
 */
export function* snapshotLines<Sql, D extends Db<Sql>>(source: SyncSource<Sql, D>, pages: SnapshotPages): Generator<SnapshotLine, void> {
  const { rows: most, size } = { rows: MAX_PAGE_ROWS, size: PAGE_SIZE, ...pages.limits };
  const first = pages.caller();
  if (!first) throw new SyncRefusal("forbidden");
  const schema = syncReplicaSchema(pages.schemaVersion(), first.role);
  const { version } = syncState(source.sql);
  const life = objectLife(source.sql);
  /** Why it can't go on. */
  const over = (): WireError | null => {
    const now = pages.caller();
    if (!now) return { code: "forbidden" };
    return now.role !== first.role || objectLife(source.sql) !== life || syncState(source.sql).version < version ? { code: "conflict" } : null;
  };
  yield { t: "start", schema, version, life };
  for (const table of source.rules.tables.keys()) {
    let after: unknown[] | null = null;
    let limit = Math.min(FIRST_PAGE_ROWS, most);
    do {
      const error = over();
      if (error) return yield { t: "error", error };
      const { next, ...rows }: ReturnType<typeof visiblePage> = visiblePage(source, first, table, after, limit);
      if (after === null || rows.ids.length) yield { t: "rows", ...rows };
      after = next;
      const read = rows.rows.reduce((total, row) => total + sizeOfRow(row), 0);
      limit = Math.max(1, Math.min(most, limit * 4, Math.floor((limit * size) / Math.max(1, read))));
    } while (after);
  }
  const error = over();
  yield error ? { t: "error", error } : { t: "end", version: syncState(source.sql).version };
}

const sizeOfRow = (row: readonly Json[]) => row.reduce<number>((total, value) => total + (typeof value === "string" ? value.length + 3 : 12), 0);

/**
 * The lines as a response body, a page read whenever the reader has taken the
 * one before: the body of an `application/json` answer to a request that
 * `acceptsPages`, and to no other. A page that
 * fails ends the stream with an error, and the device starts again; `report`
 * hears of it.
 */
export function snapshotStream<Sql, D extends Db<Sql>>(
  source: SyncSource<Sql, D>,
  pages: SnapshotPages & { report?: (error: unknown) => void },
): ReadableStream<Uint8Array> {
  const lines = snapshotLines(source, pages);
  const encoder = new TextEncoder();
  let opened = false;
  /** One element of the array, on its own line. */
  const line = (value: SnapshotLine) => {
    const start = opened ? "," : "[";
    opened = true;
    return encoder.encode(`${start}${JSON.stringify(value)}\n`);
  };
  let closed = false;
  // Read before the answer starts, so that a refusal is the answer.
  let ahead = lines.next();
  return new ReadableStream({
    type: "bytes",
    pull(controller) {
      try {
        if (ahead.done && !closed) {
          closed = true;
          return controller.enqueue(encoder.encode("]"));
        }
        if (ahead.done) {
          controller.close();
          // A reader with a buffer of its own hears of the end by it.
          return void (controller as ReadableByteStreamController).byobRequest?.respond(0);
        }
        controller.enqueue(line(ahead.value));
        ahead = lines.next();
      } catch (error) {
        pages.report?.(error);
        controller.enqueue(line({ t: "error", error: { code: "internal" } }));
        ahead = { done: true, value: undefined };
      }
    },
    cancel: () => void lines.return(),
  });
}
