import type { SQL } from "drizzle-orm";
import { all, type Json, type SyncCaller } from "../core/index.js";
import type { Db, Schema, SyncRules } from "./rules.js";

/**
 * What the rules let through, as text: per table and role, the condition's
 * SQL as Drizzle builds it for a made-up caller, whether it is scoped and by
 * which column; per table, what it depends on and its part in each of
 * `scopes`. The Durable Object keeps it to notice a rule that changed
 * without a new `rulesRevision`, which would leave rows on devices that may
 * no longer hold them. A host may compare it in a test of its own.
 *
 * A choice made in JavaScript shows only as far as it changes the SQL for
 * this caller and these arguments. The columns sent aren't here: a change to those replaces
 * every replica by itself (`syncSchemaVersion`).
 */
export function ruleTexts<S extends Schema>(db: Db<S>, rules: { tables: SyncRules<S>["tables"] }): Record<string, string> {
  const texts: Record<string, string> = {};
  const read = (sql: SQL | undefined, table: SyncTable) => {
    const { sql: query, params } = db.select().from(table).where(sql).toSQL();
    return `${query.slice(query.indexOf(" from "))} ${JSON.stringify(params.map(settled))}`;
  };
  const built = (condition: () => SQL | undefined, table: SyncTable) => {
    try {
      return read(condition(), table);
    } catch {
      // One that reads the object while it is built can't be told apart from another.
      return "unreadable";
    }
  };
  for (const rule of rules.tables.values()) {
    const depends = [...rule.dependsOn].sort().map((name) => [name, rule.ownDependsOn.has(name), rule.onDependsOn.get(name) ?? null]);
    if (depends.length) texts[`${rule.name}, what it depends on`] = JSON.stringify(depends);
    for (const [name, part] of rule.parts ?? []) texts[`${rule.name} in scope ${name}`] = built(() => part(ANY_ARGS, db), rule.table);
    const scope = rule.scope ? `${rule.scope.column} is ${rule.scope.is}` : "";
    for (const [role, { rows, scoped, masked }] of rule.roles) {
      const caller: SyncCaller = { userId: "~user", identity: "~identity", role };
      const said = (condition: typeof all | ((caller: SyncCaller, db: Db<S>) => SQL | undefined) | null) => {
        return condition === all || condition === null ? condition : built(() => condition(caller, db), rule.table);
      };
      const masks = [...masked].sort(([a], [b]) => (a < b ? -1 : 1)).map(([column, expression]) => [column, read(expression as SQL, rule.table)]);
      texts[`${rule.name} for ${role}`] = JSON.stringify([said(rows), scoped ? scope : "", said(rule.history), ...(masks.length ? [masks] : [])]);
    }
  }
  return texts;
}

type SyncTable = Parameters<ReturnType<Db["select"]>["from"]>[0];

/** A scope's made-up arguments: whatever is read of them is its own name. */
export const ANY_ARGS = new Proxy({}, { get: (_target, key) => (typeof key === "string" ? `~${key}` : undefined) }) as Json;

/** Numbers this near to now, in seconds or milliseconds, are taken for times. */
const NEAR_MS = 3 * 366 * 24 * 60 * 60_000;
const isTime = (value: number) => [value, value * 1000].some((ms) => Math.abs(ms - Date.now()) < NEAR_MS);

/** A value that is a time differs at every start: it says nothing about the rule. */
function settled(value: unknown): unknown {
  if (value instanceof Date) return "a time";
  if (typeof value === "number" && isTime(value)) return "a time";
  if (typeof value === "string" && /^\d{4}-\d\d-\d\d([T ]|$)/.test(value)) return "a time";
  return typeof value === "bigint" ? String(value) : value;
}
