import type { Database, PreparedStatement, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { rowIdSql as rowIdExpression, type Json, type SyncRows } from "../core/index.js";

/**
 * Writing the object's rows into a copy's tables, as the sync messages carry
 * them: column names, then each row's
 * ID and values with the key first. A row ID is a single-column key as text
 * (an integer key `1` arrives as `"1"`), or a composite key as
 * `json_array(...)` of its parts in key order, as the object's change log
 * makes it (`rowIdSql` in core). Each
 * table's key comes from its own schema (`pragma_table_info`).
 */

/** `unique`: the column is in a UNIQUE index other than the key. */
type Column = { name: string; type: string; notNull: boolean; hasDefault: boolean; unique: boolean };

export type TableShape = {
  name: string;
  columns: Map<string, Column>;
  /** Columns SQLite works out from others (`GENERATED ALWAYS AS`): read like any, never written. */
  generated: ReadonlySet<string>;
  key: string[];
  /** SQL for a row's ID as the object writes it. */
  rowId: string;
  /** SQL to compare with an ID given as text: the key column itself where SQLite's affinity converts `"1"`, so its index is used. */
  match: string;
};

export class CopyTableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopyTableError";
  }
}

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** A column type's affinity (SQLite's rules, §3.1 of "Datatypes In SQLite"). */
function affinity(type: string): "integer" | "text" | "blob" | "real" | "numeric" {
  const upper = type.toUpperCase();
  if (upper.includes("INT")) return "integer";
  if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) return "text";
  if (upper === "" || upper.includes("BLOB")) return "blob";
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) return "real";
  return "numeric";
}

/**
 * The value written to a NOT NULL column without a default that the
 * person's role isn't sent (a rule's `columns`): a copy's tables come from
 * the object's full migrations, its rows from one role's columns. Nothing on
 * the device reads a column its role isn't sent. A column in a UNIQUE index
 * gets the row's own ID instead (`TableWriter`): one shared filler there
 * would make two rows clash, and `OR REPLACE` would keep only the last
 * (two rows that are unique by a withheld column). So does every one where a
 * UNIQUE index is on something worked out: it may be from this column.
 */
function filler(column: Column): string {
  switch (affinity(column.type)) {
    case "text":
      return "''";
    case "blob":
      return "x''";
    default:
      return "0";
  }
}

/** The tables a copy holds rows in: everything but SQLite's own and the platform's (`_copy`, `_undo`, `_undo_state`). */
export function userTables(db: Database): string[] {
  return db.selectValues(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name",
  ) as string[];
}

/**
 * SQL for a row's ID from its key columns, as the object's change log writes
 * it; `ref` qualifies the columns (`NEW`, `OLD` in a trigger).
 */
export function rowIdSql(key: readonly string[], ref?: string): string {
  // The browser helper historically accepts an empty key, unlike change tracking.
  return key.length ? rowIdExpression(key, ref ? `${ref}.` : "") : "json_array()";
}

export function readShape(db: Database, table: string): TableShape {
  const all = db.selectArrays(`SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)`, [table]) as [
    string,
    string,
    number,
    string | null,
    number,
    number,
  ][];
  // 2 and 3: generated, virtual or stored. 1: a virtual table's own.
  const generated = new Set(all.filter(([, , , , , hidden]) => hidden > 1).map(([name]) => name));
  const info = all.filter(([, , , , , hidden]) => hidden === 0);
  if (info.length === 0 || table.startsWith("_")) throw new CopyTableError(`The copy has no table "${table}"`);
  const key = info
    .filter(([, , , , pk]) => pk > 0)
    .sort((a, b) => a[4] - b[4])
    .map(([name]) => name);
  if (key.length === 0) throw new CopyTableError(`Table "${table}" has no primary key to name its rows by`);
  const unique = uniqueColumns(db, table, key, generated) ?? new Set(info.map(([name]) => name));
  const columns = new Map(
    info.map(([name, type, notNull, defaultValue]) => [
      name,
      { name, type, notNull: notNull === 1, hasDefault: defaultValue !== null, unique: unique.has(name) },
    ]),
  );
  const rowId = rowIdSql(key);
  const [only] = key;
  const converts = key.length === 1 && only !== undefined && ["integer", "text", "real", "numeric"].includes(affinity(columns.get(only)!.type));
  return { name: table, columns, generated, key, rowId, match: converts ? quote(only) : rowId };
}

/** The columns of the table's UNIQUE indexes, the key's own index left out. Null when one is on an expression or a generated column, which any column may be part of. */
function uniqueColumns(db: Database, table: string, key: readonly string[], generated: ReadonlySet<string>): Set<string> | null {
  const indexes = db.selectArrays(`SELECT name, origin FROM pragma_index_list(?) WHERE "unique" = 1`, [table]) as [string, string][];
  const columns = new Set<string>();
  for (const [index, origin] of indexes) {
    if (origin === "pk") continue;
    const names = db.selectValues(`SELECT name FROM pragma_index_info(?)`, [index]) as (string | null)[];
    // The key's own (a WITHOUT ROWID table's) adds nothing.
    if (names.length === key.length && names.every((name, at) => name === key[at])) continue;
    for (const name of names) {
      if (name === null || generated.has(name)) return null;
      columns.add(name);
    }
  }
  return columns;
}

/**
 * Empties every table a copy holds rows in, also one without a key, which no
 * message names. Virtual tables and those they keep their data in are left
 * alone: emptying these breaks them, and no rule can name one. Returns the
 * tables that had rows.
 */
export function clearTables(db: Database): string[] {
  const plain = new Set(db.selectValues("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'"));
  return userTables(db).filter((table) => {
    if (!plain.has(table)) return false;
    db.exec(`DELETE FROM ${quote(table)}`);
    return db.changes() > 0;
  });
}

/** Rows to write: column names, then each row's values in that order. */
export type IncomingRows = SyncRows;

/** Writes one message's rows into one table; `finish()` releases its statements. */
export class TableWriter {
  readonly #sqlite3: Pick<Sqlite3Static, "capi">;
  readonly #db: Database;
  readonly #shape: TableShape;
  readonly #inserts = new Map<string, { statement: PreparedStatement; idFilled: number }>();

  constructor(sqlite3: Pick<Sqlite3Static, "capi">, db: Database, shape: TableShape) {
    this.#sqlite3 = sqlite3;
    this.#db = db;
    this.#shape = shape;
  }

  /** Every row, gone. Returns whether there were any. */
  clear(): boolean {
    this.#db.exec(`DELETE FROM ${quote(this.#shape.name)}`);
    return this.#db.changes() > 0;
  }

  /**
   * Inserts or replaces rows by key. `OR REPLACE` also drops a held row that
   * clashes on another unique index: the object's rows are the truth, so a
   * clashing row is one the copy hasn't heard leave yet. A generated
   * column's value is left out: SQLite works it out here too.
   */
  upsert({ columns: sent, ids, rows }: IncomingRows): number {
    if (ids.length !== rows.length) throw new CopyTableError(`Table "${this.#shape.name}": ${ids.length} IDs for ${rows.length} rows`);
    if (rows.length === 0) return 0;
    const { generated } = this.#shape;
    const columns = sent.filter((column) => !generated.has(column));
    const { statement, idFilled } = this.#insert(columns);
    rows.forEach((row, at) => {
      if (row.length !== sent.length) throw new CopyTableError(`Table "${this.#shape.name}": a row of ${row.length} values for ${sent.length} columns`);
      const values = columns.length === sent.length ? row : row.filter((_, column) => !generated.has(sent[column]!));
      bindAll(this.#sqlite3, statement, [...values.map(bindable), ...Array.from({ length: idFilled }, () => ids[at]!)]);
      statement.stepReset();
    });
    return rows.length;
  }

  /** Deletes the rows with these IDs; IDs the copy doesn't hold are ignored. Returns how many went. */
  remove(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    this.#db.exec({
      sql: `DELETE FROM ${quote(this.#shape.name)} WHERE ${this.#shape.match} IN (SELECT value FROM json_each(?))`,
      bind: [JSON.stringify(ids)],
    });
    return this.#db.changes();
  }

  /** Deletes every row whose ID isn't listed. Returns how many went. */
  keepOnly(ids: readonly string[]): number {
    this.#db.exec({
      sql: `DELETE FROM ${quote(this.#shape.name)} WHERE ${this.#shape.match} NOT IN (SELECT value FROM json_each(?))`,
      bind: [JSON.stringify(ids)],
    });
    return this.#db.changes();
  }

  /** The IDs of every row held. */
  heldIds(): Set<string> {
    return new Set(this.#db.selectValues(`SELECT ${this.#shape.rowId} FROM ${quote(this.#shape.name)}`) as string[]);
  }

  finish() {
    for (const { statement } of this.#inserts.values()) statement.finalize();
    this.#inserts.clear();
  }

  /** The statement for rows of these columns; `idFilled` columns at its end take the row's ID. */
  #insert(columns: string[]): { statement: PreparedStatement; idFilled: number } {
    const cacheKey = columns.join("\n");
    const cached = this.#inserts.get(cacheKey);
    if (cached) return cached;
    const { name, columns: known, key } = this.#shape;
    for (const column of columns) {
      if (!known.has(column)) throw new CopyTableError(`Table "${name}" has no column "${column}"`);
    }
    for (const column of key) {
      if (!columns.includes(column)) throw new CopyTableError(`Rows of "${name}" lack key column "${column}"`);
    }
    const sent = new Set(columns);
    const filled = [...known.values()].filter((column) => !sent.has(column.name) && column.notNull && !column.hasDefault);
    // Unique ones last, each bound to the row's ID.
    const ordered = [...filled.filter((column) => !column.unique), ...filled.filter((column) => column.unique)];
    const names = [...columns, ...ordered.map((column) => column.name)].map(quote).join(", ");
    const values = [...columns.map(() => "?"), ...ordered.map((column) => (column.unique ? "?" : filler(column)))].join(", ");
    const insert = {
      statement: this.#db.prepare(`INSERT OR REPLACE INTO ${quote(name)} (${names}) VALUES (${values})`),
      idFilled: ordered.filter((column) => column.unique).length,
    };
    this.#inserts.set(cacheKey, insert);
    return insert;
  }
}

/** Past SQLite's integers: a whole number from here on is a REAL to it, as in a Durable Object. */
const BEYOND_INTEGERS = 2 ** 63;

/**
 * Binds a statement's values. sqlite-wasm binds every whole number as a
 * 64-bit integer and lets one past 2^63 wrap around into another number, so
 * those are bound as the doubles they are.
 */
export function bindAll({ capi }: Pick<Sqlite3Static, "capi">, statement: PreparedStatement, values: readonly unknown[]) {
  const wide = values.flatMap((value, at) => (typeof value === "number" && Number.isInteger(value) && Math.abs(value) >= BEYOND_INTEGERS ? [at] : []));
  statement.bind((wide.length ? values.map((value, at) => (wide.includes(at) ? null : value)) : values) as never);
  for (const at of wide) capi.sqlite3_bind_double(statement.pointer!, at + 1, values[at] as number);
}

/** JSON from the wire as SQLite values; an array or object (which a row never holds today) as its JSON text. */
export function bindable(value: Json): string | number | null {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return JSON.stringify(value);
}
