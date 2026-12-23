import { all, isScope, type Json, type ScopeRef, type SyncCaller } from "../core/index.js";
import { syncState } from "./change-log.js";
import { asks, meets, visibleRows, type SyncSource } from "./visible-rows.js";

/**
 * "Why does this person see this row?" It asks the row each part of its
 * table's rule on its own, the same conditions a device's rows are read
 * with, and names those that let it through and the first that doesn't.
 *
 * It answers about any row, also one the person may not know of: whoever
 * calls it decides who may ask. It gives no value of the row, only the names
 * of columns.
 */

/** What is asked of a row, in this order. */
export type RowCheck =
  /** The table is one that is sent at all: it has a rule, not `notSent()`. */
  | "sent"
  /** The object gives the person a role. */
  | "role"
  /** The table's rule has an entry for that role. */
  | "entry"
  /** There is such a row. */
  | "exists"
  /** Its scope column holds the person's ID, for a `scoped` role. */
  | "scoped"
  /** The role's own condition (`rows`) admits it. */
  | "rows"
  /** It isn't among the rows the rule calls `history`. */
  | "history"
  /** One of the parts asked about has it, of a table sent in parts. */
  | "part";

export type RowExplanation = {
  table: string;
  id: string;
  /** The object's version it was answered at. */
  version: number;
  role: string | null;
  sees: boolean;
  /** The first check that keeps the row from them, or null when they see it. */
  stoppedBy: RowCheck | null;
  /** Each check made, in order, up to the one that stopped it. One the rule doesn't have isn't listed. */
  checks: { check: RowCheck; passed: boolean; says: string }[];
  /** The table's columns, and how the person's role is sent each. Empty when it has no entry. */
  columns: { name: string; sent: "value" | "masked" | "no" }[];
  /** For a table sent in parts: the scopes that may hold its rows, and whether each part asked about has this one. */
  scopes: { names: string[]; asked: { scope: string; args: Json; has: boolean }[] } | null;
  /** All of it as sentences. */
  text: string;
};

type AnyDb<Sql> = { values<T extends unknown[]>(query: Sql): T[] };

/**
 * `id`: the row's ID as a change log holds it, the key as text, or for a key
 * of several columns their JSON array. `scopes`: the parts to look in, of a
 * table sent in parts; without them it says what the role may see, whichever
 * part has it. `caller` is the person with the role the server derived, or
 * null for one without a role (`syncCallerOf`).
 */
export function explainRow<Sql, Db extends AnyDb<Sql>>(
  source: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  table: string,
  id: string,
  { scopes }: { scopes?: readonly ScopeRef[] } = {},
): RowExplanation {
  const { db, sql: storage, rules, build } = source;
  const rule = rules.tables.get(table);
  const checks: RowExplanation["checks"] = [];
  /** Notes a check; whether to go on. */
  const check = (name: RowCheck, passed: boolean, yes: string, no: string): boolean => {
    checks.push({ check: name, passed, says: passed ? yes : no });
    return passed;
  };
  const columns: RowExplanation["columns"] = [];
  const asked: { scope: string; args: Json; has: boolean }[] = [];

  // A part the object doesn't give holds no row, as when a device asks for it.
  const parts = scopes?.filter((ref) => isScope(rules.scopes, ref));

  const why = rules.notSent?.get(table);
  const run = (): boolean => {
    if (!check("sent", rule !== undefined, "", why === undefined ? `${table} has no visibility rule` : `${table} is never sent: ${why}`) || !rule) return false;
    if (!check("role", caller !== null, `Their role is ${caller?.role}`, "The object gives them no role") || !caller) return false;
    const role = rule.roles.get(caller.role);
    if (!check("entry", role !== undefined, `The rule for ${table} has an entry for ${caller.role}`, `The rule for ${table} has no entry for ${caller.role}`) || !role) return false;
    const sent = new Set(role.columns);
    for (const { name } of storage.exec<{ name: string }>("SELECT name FROM pragma_table_xinfo(?)", table).toArray())
      columns.push({ name, sent: !sent.has(name) ? "no" : role.masked.has(name) ? "masked" : "value" });
    const admits = asks(build, rule, caller, db)!;
    if (!check("exists", meets(source, rule, id), "The row is there", `${table} has no row ${id}`)) return false;
    if (admits.scoped !== null && !check("scoped", meets(source, rule, id, admits.scoped), `Its ${rule.scope!.column} is their ${rule.scope!.is}`, `Its ${rule.scope!.column} isn't their ${rule.scope!.is}, and ${caller.role} is sent only their own`)) return false;
    if (role.rows === all) check("rows", true, `${caller.role} is sent all rows`, "");
    else if (admits.rows === "none" || admits.rows === null) return check("rows", false, "", `The condition for ${caller.role} admits no row of theirs`);
    else if (!check("rows", meets(source, rule, id, admits.rows), `The condition for ${caller.role} admits it`, `The condition for ${caller.role} doesn't admit it`)) return false;
    if (admits.history !== null && !check("history", meets(source, rule, id, admits.history), "It isn't history", "It is history, which stays on the server")) return false;
    if (!rule.parts || !scopes) return true;
    for (const { scope, args } of scopes) {
      const part = isScope(rules.scopes, { scope, args }) ? rule.parts.get(scope)?.(args, db) : undefined;
      asked.push({ scope, args, has: part !== undefined && meets(source, rule, id, part) });
    }
    const having = asked.filter(({ has }) => has).map(({ scope }) => scope);
    return check("part", having.length > 0, `It is in ${having.join(" and ")}`, "None of the parts asked about has it");
  };
  run();

  // What is sent decides; the checks say why.
  const sees = rule !== undefined && visibleRows(source, caller, table, { ids: [id], parts: parts ?? "every" }).ids.length > 0;
  const stoppedBy = checks.find(({ passed }) => !passed)?.check ?? null;
  if (sees !== (stoppedBy === null)) throw new Error(`The checks of ${table} say otherwise than what is sent`);
  const masked = columns.filter(({ sent }) => sent === "masked").map(({ name }) => name);
  const kept = columns.filter(({ sent }) => sent === "no").map(({ name }) => name);
  const names = rule?.parts ? [...rule.parts.keys()] : null;
  const lines = [
    `${caller?.role ?? "No role"} ${sees ? "sees" : "doesn't see"} ${table} ${id}.`,
    ...checks.filter(({ says }) => says).map(({ says }) => `${says}.`),
    ...(sees && masked.length ? [`Sent masked: ${masked.join(", ")}.`] : []),
    ...(sees && kept.length ? [`Not sent: ${kept.join(", ")}.`] : []),
    ...(sees && names && !scopes ? [`A device holds it only with a part that has it: ${names.join(", ")}.`] : []),
  ];
  return { table, id, version: syncState(storage).version, role: caller?.role ?? null, sees, stoppedBy, checks, columns, scopes: names && { names, asked }, text: lines.join(" ") };
}
