import type { ReplicaStorage, RowsRead } from "../core/index.js";
import { tablesIn, type StatementTables } from "./statement.js";

/**
 * Wraps a storage so each statement says which tables it read and wrote,
 * from its text (statement.ts). The same wrapper serves the Durable Object's
 * storage and a replica's, which both have `sql.exec` and `transactionSync`.
 *
 * `rows`, when it is asked for, says which rows were looked for: a watched
 * query then runs again only for a change to one of those. A table read in a
 * way that `filterIn` can't tell is in `whole`.
 */
export type Tracked = { read: Set<string>; written: Set<string>; rows?: RowsRead; whole?: Set<string> };

/**
 * `before` is told, ahead of each statement, which of `tables` it writes: a
 * host that raises the version only for a write some device may see does it there.
 */
export function trackedStorage<S extends ReplicaStorage>(
  storage: S,
  tables: readonly string[],
  tracked: () => Tracked | null,
  before?: (written: readonly string[], statement: string) => void,
): S {
  const names = new Map(tables.map((table) => [table.toLowerCase(), table]));
  /** Of each statement's text; the tables of `tables` alone. */
  const known = new Map<string, { read: string[]; written: string[] }>();
  const tablesOf = (query: string) => {
    let found = known.get(query);
    if (!found) {
      const { read, written }: StatementTables = tablesIn(query);
      const ours = (all: ReadonlySet<string>) => [...all].flatMap((name) => names.get(name) ?? []);
      found = { read: ours(read), written: ours(written) };
      if (known.size < 1_000) known.set(query, found);
    }
    return found;
  };
  const note = (query: string, bindings: readonly unknown[]) => {
    const current = tracked();
    if (!current && !before) return;
    const { read, written } = tablesOf(query);
    before?.(written, query);
    if (!current) return;
    const filter = current.rows ? filterIn(query) : null;
    for (const table of read) {
      current.read.add(table);
      if (filter?.table !== table) current.whole?.add(table);
      else (current.rows![table] ??= []).push(Object.fromEntries(filter.columns.map(({ name, first, count }) => [name, bindings.slice(first, first + count)])));
    }
    for (const table of written) current.written.add(table);
  };
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        note(query, bindings);
        return storage.sql.exec(query, ...bindings);
      },
    },
    transactionSync: <T>(closure: () => T) => storage.transactionSync(closure),
  } as S;
}

/** The rows looked for in the tables that every statement filtered. */
export function rowsRead({ rows = {}, whole }: Tracked): RowsRead {
  return Object.fromEntries(Object.entries(rows).filter(([table]) => !whole?.has(table)));
}

type Filter = { table: string; columns: { name: string; first: number; count: number }[] };
/** What each statement's text says, the same for any bindings. */
const filters = new Map<string, Filter | null>();

/**
 * The columns that one SELECT's rows must match, with the bindings each is
 * compared to: those of `"column" = ?` and `"column" in (?, …)`, alone or
 * joined by AND to anything else. Null when it reads several tables, or has
 * no such column, or is written in a way this doesn't follow.
 */
export function filterIn(query: string): Filter | null {
  let filter = filters.get(query);
  if (filter === undefined) {
    filter = read(query);
    if (filters.size < 1_000) filters.set(query, filter);
  }
  return filter;
}

function read(query: string): Filter | null {
  // The same text with every name blanked out, so that no name is taken for SQL.
  const sql = query.replace(/"(?:[^"]|"")*"/g, (name) => `"${"_".repeat(name.length - 2)}"`).toLowerCase();
  const from = /^select [^']*? from "(_+)" where /.exec(sql);
  // Text, comments, numbered bindings, and words that join, nest or hold an AND of their own.
  if (!from || /['`;[\]]|--|\/\*|\?\d|[:@$]\w|[^ -~]/.test(sql) || /\b(?:union|intersect|except|join|between|case|window|collate|match|glob|regexp)\b/.test(sql)) return null;
  if (sql.match(/\bselect\b/g)?.length !== 1 || sql.match(/\bfrom\b/g)?.length !== 1) return null;
  const start = from[0].length;
  const table = query.slice(start - " where ".length - 1 - from[1]!.length, start - " where ".length - 1);
  const columns: Filter["columns"] = [];
  /** Where a word stands outside any bracket, between `from` and `to`. */
  const outside = (word: RegExp, from: number, to: number) => {
    const found: { at: number; length: number }[] = [];
    let depth = 0;
    for (let at = from; at < to; at++) {
      if (sql[at] === "(") depth++;
      else if (sql[at] === ")") depth--;
      else if (depth === 0 && sql[at] === " ") {
        const [here] = word.exec(sql.slice(at, Math.min(to, at + 12))) ?? [];
        if (here) found.push({ at, length: here.length });
      }
    }
    return found;
  };
  const closing = (at: number) => {
    let depth = 0;
    do depth += sql[at] === "(" ? 1 : sql[at] === ")" ? -1 : 0;
    while (depth > 0 && ++at < sql.length);
    return at;
  };
  const conditions = (from: number, to: number) => {
    if (outside(/^ or /, from, to).length) return;
    const joined = outside(/^ and /, from, to);
    if (joined.length) {
      let begins = from;
      for (const { at, length } of [...joined, { at: to, length: 0 }]) {
        conditions(begins, at);
        begins = at + length;
      }
      return;
    }
    if (sql[from] === "(" && closing(from) === to - 1) return conditions(from + 1, to - 1);
    const text = query.slice(from, to);
    const match = /^(?:"([^"]+)"\.)?"([^"]+)" (?:= \?|in \((\?(?:, \?)*)\))$/i.exec(text);
    if (!match || (match[1] !== undefined && match[1] !== table)) return;
    const bindings = (part: string) => part.split("?").length - 1;
    // Twice the same column: both must match, and one says enough.
    if (columns.some(({ name }) => name === match[2])) return;
    columns.push({ name: match[2]!, first: bindings(sql.slice(0, from)), count: bindings(text.replace(/"[^"]*"/g, "")) });
  };
  const [end] = outside(/^ (?:group by|having|order by|limit) /, start, sql.length);
  conditions(start, end?.at ?? sql.length);
  return columns.length && !table.includes('"') ? { table, columns } : null;
}
