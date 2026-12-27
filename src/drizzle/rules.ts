import { and, getTableColumns, getTableName, is, sql, type SQL } from "drizzle-orm";
import { getTableConfig, SQLiteTable, type BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import {
  all,
  CATCH_UP_WINDOW_MS,
  compileVisibility,
  on as onRows,
  syncCallerOf,
  type CompiledScope,
  type Json,
  type NotSent,
  type OnDependency,
  type OwnDependency,
  type SchemaReader,
  type ScopeInput,
  type ScopeOf,
  type SyncCaller,
  type SyncIdentity,
  type TableRule,
} from "../core/index.js";
import type { Caller } from "./caller.js";

/**
 * Visibility rules over Drizzle tables. Rowtide's other entries import no
 * schema library; this file tells them how to read a Drizzle table and how
 * to build SQL. A host that owns its Durable Object can use these alone.
 */

export type Schema = Record<string, unknown>;

/** The object's database, or a replica's, in a method, a rule or `roleOf`: Drizzle's synchronous SQLite. */
export type Db<S extends Schema = Schema> = BaseSQLiteDatabase<"sync", unknown, S>;

/** A dependency on the single rows of `table` that this table's `column` names: a change there reconciles only the rows that name it. */
export const on = (table: SQLiteTable | OwnDependency<SQLiteTable>, column: string): OnDependency<SQLiteTable> => onRows(table, column);

/** A row condition for one role: the caller it is evaluated for, and the database for subqueries. Only build SQL in it; never run a query, and never read the clock. */
export type RowCondition<S extends Schema> = (caller: SyncCaller, db: Db<S>) => SQL | undefined;

export type RoleRule<S extends Schema, T extends SQLiteTable> = {
  rows: typeof all | RowCondition<S>;
  /** The columns sent, by their key in the table. Without it, every column. */
  columns?: readonly (keyof T["_"]["columns"] & string)[];
  /** The role holds only the rows whose scope column is the caller's. */
  scoped?: boolean;
  /** Columns sent as this expression instead of their value, by their key in the table. */
  masked?: { readonly [K in keyof T["_"]["columns"] & string]?: SQL };
};

export type Rule<S extends Schema, T extends SQLiteTable = SQLiteTable> = {
  readonly kind: "rule";
  readonly table: T;
  readonly roles: { readonly [role: string]: RoleRule<S, T> | undefined };
  readonly scope: { column: unknown; is: ScopeOf } | null;
  readonly dependsOn: readonly (SQLiteTable | OwnDependency<SQLiteTable> | OnDependency<SQLiteTable>)[] | null;
  readonly history: RowCondition<S> | null;
};

/** One table's rule. `dependsOn` names the tables whose writes can change which of this table's rows a caller sees. */
export function visibility<S extends Schema, T extends SQLiteTable>(
  table: T,
  rule: { roles: Rule<S, T>["roles"]; scope?: { column: unknown; is: ScopeOf }; dependsOn?: NonNullable<Rule<S, T>["dependsOn"]>; history?: RowCondition<S> | null },
): Rule<S, T> {
  return { kind: "rule", table, roles: rule.roles, scope: rule.scope ?? null, dependsOn: rule.dependsOn ?? null, history: rule.history ?? null };
}

/** The rows of a table in one part of an object, for the part's arguments. */
export type PartCondition<S extends Schema> = (args: Json, db: Db<S>) => SQL | undefined;

/** The object's rules, compiled: what the engine's server side and device code read. `C` is the host's caller, when its tokens say more. */
export type SyncRules<S extends Schema, C extends SyncIdentity = Caller> = {
  readonly roles: readonly string[];
  /** The caller's role, from the object's own rows; null for no access. */
  readonly roleOf: (ctx: { db: Db<S>; caller: C; objectName: string }) => string | null;
  readonly tables: ReadonlyMap<string, TableRule<SQL, RowCondition<S>, SQLiteTable, PartCondition<S>>>;
  readonly scopes: ReadonlyMap<string, CompiledScope>;
  /** The tables never sent, by SQL name, with why. */
  readonly notSent?: ReadonlyMap<string, string>;
  readonly catchUpWindowMs: number;
  /** Named anew with every change to what the rules let through (`rulesRevision`). */
  readonly revision?: string;
};

/** How Rowtide reads a Drizzle table. */
export const drizzleTables: SchemaReader<SQLiteTable> = {
  isTable: (value): value is SQLiteTable => is(value, SQLiteTable),
  name: getTableName,
  primaryKey(table) {
    const config = getTableConfig(table);
    const single = config.columns.filter((column) => column.primary).map((column) => column.name);
    const composite = config.primaryKeys.map((key) => key.columns.map((column) => column.name));
    if (single.length + composite.length !== 1) throw new Error(`Table ${config.name} needs exactly one primary key`);
    return composite[0] ?? single;
  },
  columns: getTableColumns,
};

/** What Rowtide builds its row queries with (`SyncSource.build`). */
export const drizzleSql: { sql: typeof sql; raw: typeof sql.raw; join: typeof sql.join; and: typeof and } = { sql, raw: sql.raw, join: sql.join, and };

/** Named parts of an object too large to hold whole: a device holds a table named here only in the parts it asked for. */
export type Scopes<S extends Schema> = { readonly [name: string]: ScopeInput<PartCondition<S>> & { tables: { [K in keyof S]?: PartCondition<S> } } };

export type TableKeys<S> = { [K in keyof S]: S[K] extends SQLiteTable ? K : never }[keyof S];

/** Compiles the rules. Every table of the schema needs an entry: a rule, or `notSent(reason)`. */
export function defineSync<S extends Schema, C extends SyncIdentity = Caller>(
  schema: S,
  definition: {
    roles: readonly string[];
    roleOf(ctx: { db: Db<S>; caller: C; objectName: string }): string | null;
    tables: { [K in TableKeys<S>]: Rule<S, never> | Rule<S> | NotSent };
    scopes?: Scopes<S>;
    /** Change it with every change to a row condition, `scoped`, `scope` or `history`, so devices drop the rows they may no longer hold. */
    rulesRevision?: string;
  },
): SyncRules<S, C> {
  const { tables, scopes, notSent } = compileVisibility<SQL, RowCondition<S>, SQLiteTable, PartCondition<S>>(
    schema,
    definition.roles,
    definition.tables as never,
    drizzleTables,
    definition.scopes,
  );
  return { roles: [...new Set(definition.roles)], roleOf: (ctx) => definition.roleOf(ctx), tables, scopes, notSent, catchUpWindowMs: CATCH_UP_WINDOW_MS, revision: definition.rulesRevision };
}

/** The verified caller with the role the object derives for them, or null. */
export function syncCallerFor<S extends Schema, C extends SyncIdentity = Caller>(rules: Pick<SyncRules<S, C>, "roles" | "roleOf">, ctx: { db: Db<S>; caller: C | null; objectName: string }): SyncCaller | null {
  return syncCallerOf(rules.roles, ctx.caller, () => rules.roleOf({ db: ctx.db, caller: ctx.caller!, objectName: ctx.objectName }));
}

/** The SQL names of the schema's tables. */
export const tableNames = (schema: Schema): string[] =>
  Object.values(schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => getTableName(table as SQLiteTable));
