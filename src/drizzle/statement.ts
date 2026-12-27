/**
 * Which tables a SQL statement reads and writes, from its text. A name
 * counts only where SQL takes a table (after FROM, JOIN, INTO, UPDATE, IN,
 * and the commas of a FROM), so a column named like a table is none. Quoted
 * and bare names both count. Names come back in lower case, as SQLite
 * compares them, and may be of anything: a table, a `WITH` name, a table
 * function. A written table counts as read too. `qualified`: one is named
 * with its schema (`main.card`), which no `WITH` name can stand in for.
 * `several`: the text holds more than one statement.
 */
export type StatementTables = { read: ReadonlySet<string>; written: ReadonlySet<string>; qualified: boolean; several: boolean };

/** Quoted names and texts, comments, bare names (to SQLite, all that isn't ASCII belongs to one), and the signs that matter here. */
const TOKEN = /"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\/|[A-Za-z_\u{80}-\u{10FFFF}][\w$\u{80}-\u{10FFFF}]*|[(),.;]/gu;
const BARE = /^[A-Za-z_\u{80}-\u{10FFFF}]/u;
/** Words after which a FROM's list of tables is over. Not `window`, which may also be a table's or a column's name. */
const ENDS_LIST = new Set(["select", "where", "group", "order", "having", "limit", "union", "intersect", "except", "set", "returning", "values"]);
const VERBS = new Set(["select", "values", "insert", "replace", "update", "delete"]);

export function tablesIn(statement: string): StatementTables {
  const read = new Set<string>();
  const written = new Set<string>();
  /** Per bracket: whether a table's name comes next, and whether a comma brings another. */
  let at = { next: false, list: false };
  const outer: (typeof at)[] = [];
  /** What the statement does, by its first verb outside brackets: a `WITH` comes before it. */
  let verb: string | null = null;
  let target = false;
  let qualified = false;
  let ended = false;
  let several = false;
  let before = "";
  for (const [token] of statement.matchAll(TOKEN)) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    const last = before;
    before = token.toLowerCase();
    if (token === ";") ended = true;
    else if (ended) several = true;
    if (token === "(") {
      outer.push({ next: false, list: at.list });
      // `FROM (…)` holds a query, or more tables; `IN (…)` a query or values.
      at = { next: at.next && at.list, list: at.next && at.list };
    } else if (token === ")") at = outer.pop() ?? { next: false, list: false };
    else if (token === ",") at.next = at.list;
    else if (token === ";") {
      at = { next: false, list: false };
      outer.length = 0;
      verb = null;
    } else if (token === ".") {
      // `main.card`: the name was the schema's.
      if (last === "a table") at.next = qualified = true;
    } else if (BARE.test(token) || /^["`[']/.test(token)) {
      const word = BARE.test(token) ? before : null;
      if (word && !outer.length && !verb && VERBS.has(word)) {
        verb = word;
        target = word !== "select" && word !== "values";
      }
      if (word === "not" && last === "is") before = "is not";
      if (word === "distinct" && (last === "is" || last === "is not")) before = "is distinct";
      // `IS DISTINCT FROM` compares two values.
      if (word === "from" && last === "is distinct") continue;
      if (word === "from" || word === "join") at = { next: true, list: true };
      else if (word === "into" || word === "in" || (word === "update" && last !== "do")) at.next = true;
      else if (word && ENDS_LIST.has(word)) at = { next: false, list: false };
      else if (at.next && word !== "or" && last !== "or") {
        const name = (word ?? token.slice(1, -1).replaceAll(token[0]! + token[0]!, token[0]!)).toLowerCase();
        read.add(name);
        if (target) written.add(name);
        target = false;
        at.next = false;
        before = "a table";
      }
    }
  }
  return { read, written, qualified, several };
}
