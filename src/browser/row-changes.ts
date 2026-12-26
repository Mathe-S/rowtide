import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { RowsRead } from "../core/index.js";
import { bindAll, quote } from "./replica-tables.js";

/**
 * Which rows a replica's transaction changed, so that a watched query runs
 * again only for a change that can matter to it.
 *
 * SQLite tells of every row it is about to write, whatever writes it
 * (`sqlite3_preupdate_hook`): a delta, an undone write, one run again, a row
 * that `OR REPLACE` drops. The first time it names a row, that row is still as it was before the transaction. How it ended is
 * read once the transaction is over, so what a savepoint took back doesn't
 * count, nor a row that was undone and written again as it was.
 *
 * Of the rows that differ, a change says the values before and after in the
 * columns that queries here filter by (`RowsRead`). It says less rather than
 * something untrue: a table with too many rows, or a column no query named
 * yet, is left out, and who reads it runs again.
 *
 * Changes are numbered, and an answer says after which one it was read
 * (`ReplicaPoint`). So a change that nobody told of (the holder went, a write
 * its tab had given up on) shows as a gap at the next one, and whoever sees a
 * gap runs again.
 */

/** Where a replica's rows stand: how many changes they have had since it was opened. `opening` tells one opening from another. */
export type ReplicaPoint = { opening: number; changes: number };

/**
 * One change's rows. Per table, and per column that queries filter by: every
 * value a changed row had there before or has now. Null: the table was
 * written, and its rows are as they were. A table left out: any row of it.
 */
export type ChangedRows = { point: ReplicaPoint; tables: { [table: string]: { [column: string]: unknown[] } | null } };

/**
 * A table's rows as they are. `whole`: all there are, so a row it doesn't have
 * is gone. Otherwise what differs from the rows at the point that was asked
 * about: `remove` holds the key values, in `key`'s order, of those that aren't
 * there now.
 */
export type TableRows = { whole: boolean; key: string[]; columns: string[]; rows: unknown[][]; remove: unknown[][] };

/** Past this many changes, a reader that comes back reads whole tables again. */
const REMEMBERED = 200;
/** Past this many rows of one table, or this much text in them, any of its rows may have changed. */
const MAX_ROWS = 200;
const MAX_TEXT = 200_000;
/** A column with a longer text than this isn't told of. */
const MAX_VALUE = 1_000;

type Row = unknown[] | null;
/** `key`: null for a table whose rows can't be told apart (it has none, or it has generated columns, which SQLite counts another way). */
type TableColumns = { key: string[] | null; columns: string[]; virtual: boolean };
/** `whole`: any of its rows may have changed. */
type Touched = { key: string[]; columns: string[]; rows: Map<string, { key: unknown[]; before: Row }>; text: number; whole: boolean };
type Differing = { key: unknown[]; before: Row; now: Row };
type Sqlite = Pick<Sqlite3Static, "capi" | "wasm">;

/** What SQLite calls, made once: each is a small module to compile. It runs one transaction at a time, so one replica listens at a time. */
const hooks = new WeakMap<object, { pointer: number; listener: RowChanges | null }>();

export class RowChanges {
  readonly #sqlite3: Sqlite;
  readonly #db: Database;
  readonly #opening = Math.random();
  #changes = 0;
  /** The columns that queries filter by, per table. */
  readonly #followed = new Map<string, Set<string>>();
  #known: Map<string, TableColumns> | null = null;
  /** The tables written while it listens, or null. */
  #touched: Map<string, Touched> | null = null;
  #emptied = false;
  /** The keys of the rows that each of the last changes changed, per table; null: any row of it. A change that isn't here may have changed anything. */
  readonly #changed = new Map<number, Map<string, unknown[][] | null>>();

  constructor(sqlite3: Sqlite, db: Database) {
    this.#sqlite3 = sqlite3;
    this.#db = db;
  }

  get point(): ReplicaPoint {
    return { opening: this.#opening, changes: this.#changes };
  }

  /** A query looked at these rows: from now on a change says these columns' values. */
  follow(rows: RowsRead) {
    for (const [table, filters] of Object.entries(rows)) {
      let columns = this.#followed.get(table);
      if (!columns) this.#followed.set(table, (columns = new Set()));
      for (const filter of filters) for (const column of Object.keys(filter)) columns.add(column);
    }
  }

  /** Rows may have changed without `record`: a gap for who counts. */
  moved() {
    if (!this.#touched) this.#changes++;
  }

  /** The replica was emptied, which isn't told as a change: its answers stand until the next snapshot. */
  emptied() {
    this.#emptied = true;
    this.moved();
  }

  /**
   * Runs `run`, which commits before it returns and says which tables it
   * wrote. Adds those it didn't know of (a trigger's, say), and which of
   * their rows differ.
   */
  record<T extends object>(run: () => T): T & { changedRows?: ChangedRows } {
    const hears = typeof this.#sqlite3.capi.sqlite3_preupdate_hook === "function";
    const touched = new Map<string, Touched>();
    this.#emptied = false;
    let result: T;
    try {
      if (hears) this.#listen(touched);
      result = run();
    } catch (error) {
      this.#changes++;
      throw error;
    } finally {
      if (hears) this.#listen(null);
    }
    if (this.#emptied) {
      this.#changes++;
      return result;
    }
    const tables = new Set("tables" in result && Array.isArray(result.tables) ? (result.tables as string[]) : []);
    const rows: ChangedRows["tables"] = {};
    const keys = new Map<string, unknown[][] | null>();
    for (const [name, table] of touched) {
      const changed = this.#differing(name, table);
      if (changed?.length === 0) continue;
      tables.add(name);
      if (changed) rows[name] = this.#valuesOf(name, table, changed);
      keys.set(name, changed && changed.map(({ key }) => key));
    }
    if (tables.size === 0) return result;
    this.#changes++;
    if (!hears) return result;
    this.#changed.set(this.#changes, keys);
    this.#changed.delete(this.#changes - REMEMBERED);
    for (const name of tables) {
      // Written, or so it says, and the same after it. Nothing is heard of a virtual table.
      const about = this.#tables().get(name);
      if (about && !about.virtual && !(name in rows) && !touched.get(name)?.whole) rows[name] = null;
    }
    return { ...result, tables: [...tables], changedRows: { point: this.point, tables: rows } };
  }

  /** A table's rows as they are, or what differs in them from the rows at `since`; `only` these columns when given. Null for a table that isn't there or has no key to tell its rows apart by. */
  read(name: string, since: ReplicaPoint | null, only: readonly string[] | null = null): TableRows | null {
    const about = this.#tables().get(name);
    if (!about?.key) return null;
    const { key } = about;
    const columns = only ? about.columns.filter((column) => key.includes(column) || only.includes(column)) : about.columns;
    const changed = this.#keysSince(name, since);
    const table: TableRows = { whole: changed === null, key, columns, rows: [], remove: [] };
    const select = `SELECT ${columns.map(quote).join(", ")} FROM ${quote(name)}`;
    if (!changed) table.rows = this.#db.selectArrays(select);
    else if (changed.length) this.#each(`${select} WHERE ${sameKey(key)}`, changed, (row, at) => (row ? table.rows.push(row) : table.remove.push(changed[at]!)));
    return table;
  }

  // ---- Internals ------------------------------------------------------------

  /** The rows of a table that changed after a point, or null when that isn't known. */
  #keysSince(name: string, since: ReplicaPoint | null): unknown[][] | null {
    if (since?.opening !== this.#opening || since.changes > this.#changes) return null;
    const keys = new Map<string, unknown[]>();
    for (let change = since.changes + 1; change <= this.#changes; change++) {
      const changed = this.#changed.get(change);
      const its = changed?.has(name) ? changed.get(name)! : [];
      if (!changed || !its) return null;
      for (const key of its) keys.set(key.map(exactly).join(), key);
    }
    return [...keys.values()];
  }

  /** Runs one statement for each list of values, with the row it gives or null. */
  #each(sql: string, values: readonly unknown[][], took: (row: Row, at: number) => void) {
    const statement = this.#db.prepare(sql);
    try {
      values.forEach((bound, at) => {
        bindAll(this.#sqlite3, statement, bound);
        const row = statement.step() ? (statement.get([]) as unknown[]) : null;
        statement.reset();
        took(row, at);
      });
    } finally {
      statement.finalize();
    }
  }

  /** Every table's columns, in SQLite's order: read before the first change, as nothing can be read while a row is written. */
  #tables(): Map<string, TableColumns> {
    if (this.#known) return this.#known;
    const known = new Map<string, TableColumns & { keyed: [number, string][] }>();
    const statement = this.#db.prepare(
      `SELECT t.name, t.sql LIKE 'CREATE VIRTUAL%', c.name, c.pk, c.hidden FROM sqlite_schema AS t JOIN pragma_table_xinfo(t.name) AS c
       WHERE t.type = 'table' AND substr(t.name, 1, 1) <> '_' AND t.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY t.name, c.cid`,
    );
    try {
      while (statement.step()) {
        const [name, virtual, column, pk, hidden] = statement.get([]) as [string, number, string, number, number];
        let table = known.get(name);
        if (!table) known.set(name, (table = { key: [], columns: [], virtual: virtual === 1, keyed: [] }));
        table.columns.push(column);
        if (pk > 0) table.keyed.push([pk, column]);
        if (hidden) table.key = null;
      }
    } finally {
      statement.finalize();
    }
    for (const table of known.values()) if (table.key) table.key = table.keyed.length ? table.keyed.sort(([a], [b]) => a - b).map(([, column]) => column) : null;
    return (this.#known = known);
  }

  #listen(touched: Map<string, Touched> | null) {
    const { capi, wasm } = this.#sqlite3;
    if (touched) this.#tables();
    let hook = hooks.get(wasm);
    if (!hook) {
      const made = { pointer: 0, listener: null as RowChanges | null };
      made.pointer = wasm.installFunction("v(ppippjj)", (_: number, db: number, op: number, __: number, table: number) => {
        if (made.listener) made.listener.#about(db, op, table);
      }) as number;
      hooks.set(wasm, (hook = made));
    }
    this.#touched = touched;
    hook.listener = touched ? this : null;
    // Its third argument is missing from the types.
    (capi.sqlite3_preupdate_hook as unknown as (db: unknown, hook: number, about: number) => void)(this.#db.pointer, touched ? hook.pointer : 0, 0);
  }

  /** A row is about to be written. Nothing may be thrown into SQLite. */
  #about(db: number, op: number, namePointer: number) {
    const { capi, wasm } = this.#sqlite3;
    let table: Touched | null | undefined;
    try {
      const name = wasm.cstrToJs(namePointer as never)!;
      table = this.#touched?.get(name);
      if (!table) {
        const about = this.#known?.get(name);
        // The replica's own.
        if (!about) return;
        table = { key: about.key ?? [], columns: about.columns, rows: new Map(), text: 0, whole: about.key === null };
        this.#touched?.set(name, table);
      }
      if (table.whole) return;
      const { key, columns } = table;
      const old = (column: string) => capi.sqlite3_preupdate_old_js(db as never, columns.indexOf(column)) as unknown;
      const next = (column: string) => capi.sqlite3_preupdate_new_js(db as never, columns.indexOf(column)) as unknown;
      if (op !== capi.SQLITE_INSERT) this.#first(table, key.map(old), () => columns.map(old));
      // No row had the key it comes under, or one did and is known.
      if (op !== capi.SQLITE_DELETE) this.#first(table, key.map(next), () => null);
    } catch {
      if (table) table.whole = true;
    }
  }

  #first(table: Touched, key: unknown[], before: () => Row) {
    // Several rows may have it.
    if (key.includes(null)) return void (table.whole = true);
    const id = key.map(exactly).join();
    if (table.rows.has(id)) return;
    const row = before();
    for (const value of row ?? []) if (typeof value === "string") table.text += value.length;
    table.rows.set(id, { key, before: row });
    if (table.rows.size > MAX_ROWS || table.text > MAX_TEXT) table.whole = true;
  }

  /** The rows that differ now, as they were and as they are; null when that isn't known. */
  #differing(name: string, table: Touched): Differing[] | null {
    if (table.whole) return null;
    const { key, columns } = table;
    const rows = [...table.rows.values()];
    const differ: Differing[] = [];
    try {
      this.#each(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(name)} WHERE ${sameKey(key)}`, rows.map((row) => row.key), (now, at) => {
        const { key, before } = rows[at]!;
        if (before === null ? now !== null : now === null || before.some((value, at) => exactly(value) !== exactly(now[at]))) differ.push({ key, before, now });
      });
    } catch {
      // The transaction is over all the same.
      table.whole = true;
      return null;
    }
    return differ;
  }

  #valuesOf(name: string, { columns }: Touched, changed: readonly Differing[]): { [column: string]: unknown[] } {
    const told: { [column: string]: unknown[] } = {};
    for (const column of this.#followed.get(name) ?? []) {
      const at = columns.indexOf(column);
      if (at < 0) continue;
      const values = new Map<string, unknown>();
      for (const { before, now } of changed) for (const row of [before, now]) if (row) values.set(loosely(row[at]), row[at]);
      if (![...values.keys()].some((value) => value.length > MAX_VALUE)) told[column] = [...values.values()];
    }
    return told;
  }
}

const sameKey = (key: readonly string[]) => key.map((column) => `${quote(column)} IS ?`).join(" AND ");

/** A value as SQLite holds it: the text "1" isn't the number. */
const exactly = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : value instanceof Uint8Array ? `x${value.join()}` : String(value));

/**
 * A value so that any two that SQL may call equal are the same here: `=`
 * converts between text and numbers as the column asks, and a column may
 * ignore case or spaces at the end. Two that differ in SQL may be the same
 * here too: that is a rerun too many, never one too few.
 */
function loosely(value: unknown): string {
  if (value === null || value === undefined) return "null";
  const text = String(typeof value === "boolean" ? Number(value) : value).replace(/ +$/, "");
  const number = text.trim() === "" ? Number.NaN : Number(text);
  return `=${Number.isNaN(number) ? text.toLowerCase() : number}`;
}

/** Whether a change to these tables can matter to an answer: it read one of them and, as far as both can say, one of the rows. */
export function concerns(answer: { tables: readonly string[]; rows?: RowsRead }, tables: readonly string[], changed?: ChangedRows["tables"]): boolean {
  return answer.tables.some((table) => {
    if (!tables.includes(table)) return false;
    const columns = own(changed, table);
    if (columns === null) return false;
    const filters = own(answer.rows, table);
    if (!filters || !columns) return true;
    return filters.some((filter) =>
      Object.entries(filter).every(([column, values]) => {
        const among = own(columns, column);
        if (!among) return true;
        const known = new Set(among.map(loosely));
        // Bytes come in several forms.
        return values.some((value) => (typeof value === "object" && value !== null) || known.has(loosely(value)));
      }),
    );
  });
}

const own = <T>(record: { readonly [name: string]: T } | undefined, name: string): T | undefined => (record && Object.hasOwn(record, name) ? record[name] : undefined);
