import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { all, type SyncCaller } from "../core/index.js";
import { ANY_ARGS } from "./rule-text.js";
import type { Db, Schema, SyncRules } from "./rules.js";
import { tablesIn } from "./statement.js";

const dialect = new SQLiteSyncDialect();
/** By rules, the same with what they depend on: every object of a definition has the same. */
const known = new WeakMap<object, unknown>();

/**
 * The rules with the tables that their SQL reads added to `dependsOn`, so
 * that a write there has the rows looked at again without anyone naming the
 * table. One that is named keeps what is said of it (`own`, `on`).
 *
 * The SQL is what a condition builds for a made-up caller of each role. A
 * table that it reads only for some callers, by a choice made in
 * JavaScript, isn't seen here and has to be named. `unread` hears, once, of a
 * condition that can't be built for that caller though its rule names nothing.
 */
export function withDependencies<S extends Schema>(db: Db<S>, rules: SyncRules<S>, tables: readonly string[], unread?: (error: Error) => void): SyncRules<S> {
  const before = known.get(rules) as SyncRules<S> | undefined;
  if (before) return before;
  const names = new Map(tables.map((table) => [table.toLowerCase(), table]));
  const readBy = (rule: { name: string; dependsOn: readonly string[] }, whose: string, build: () => SQL | undefined): string[] => {
    try {
      const condition = build();
      return condition ? [...tablesIn(dialect.sqlToQuery(condition).sql).read].flatMap((name) => names.get(name) ?? []) : [];
    } catch (cause) {
      // It reads the object while it is built, or can't do without a real caller.
      if (!rule.dependsOn.length)
        unread?.(new Error(`The rule of ${rule.name} ${whose} can't be built for a made-up caller, so what it reads isn't known, nor would a change to it be noticed. Let it take any text for an ID, or name the tables it reads in \`dependsOn\``, { cause }));
      return [];
    }
  };
  const found = {
    ...rules,
    tables: new Map(
      [...rules.tables].map(([name, rule]) => {
        const read = new Set([...(rule.parts ?? [])].flatMap(([scope, part]) => readBy(rule, `in scope ${scope}`, () => part(ANY_ARGS, db))));
        for (const [role, { rows, masked }] of rule.roles) {
          const caller: SyncCaller = { userId: "~user", identity: "~identity", role };
          for (const condition of [rows, rule.history]) if (condition && condition !== all) for (const table of readBy(rule, `for ${role}`, () => condition(caller, db))) read.add(table);
          for (const expression of masked.values()) for (const table of readBy(rule, `for ${role}`, () => expression)) read.add(table);
        }
        const more = [...read].filter((table) => !rule.dependsOn.includes(table));
        return [name, more.length ? { ...rule, dependsOn: [...rule.dependsOn, ...more] } : rule];
      }),
    ),
  };
  known.set(rules, found);
  return found;
}
