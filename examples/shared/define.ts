import { and, getTableColumns, getTableName, is, sql, type SQL } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  all,
  CATCH_UP_WINDOW_MS,
  compileVisibility,
  notSent,
  on as onRows,
  own,
  syncCallerOf,
  syncSchemaVersion,
  type CompiledScope,
  type ReplicaMigrations,
  type Json,
  type NotSent,
  type OnDependency,
  type OwnDependency,
  type SchemaReader,
  type ScopeInput,
  type ScopeOf,
  type ScopeRef,
  type SyncCaller,
  type SyncErrorCode,
  type TableRule,
} from "@rowtide/sync/core";
import type { Caller } from "./tokens";

/**
 * How the examples describe an object once, for the Durable Object and for
 * the browser: its Drizzle schema, migrations, visibility rules and
 * methods. Rowtide imports no schema library, so this file is the Drizzle
 * adapter: it tells Rowtide how to read a table and how to build SQL.
 */

export { all, notSent, own };

/** A dependency on the single rows of `table` that this table's `column` names: a change there reconciles only the rows that name it. */
export const on = (table: SQLiteTable | OwnDependency<SQLiteTable>, column: string): OnDependency<SQLiteTable> => onRows(table, column);

export type Schema = Record<string, unknown>;
export type Db<S extends Schema> = DrizzleSqliteDODatabase<S>;

/** A row condition for one role: the caller it is evaluated for, and the database for subqueries. */
export type RowCondition<S extends Schema> = (caller: SyncCaller, db: Db<S>) => SQL | undefined;

export type RoleRule<S extends Schema, T extends SQLiteTable> = {
  rows: typeof all | RowCondition<S>;
  /** The columns sent, by their key in the table. Without it, every column. */
  columns?: readonly (keyof T["_"]["columns"] & string)[];
  /** The role holds only the rows whose scope column is the caller's. */
  scoped?: boolean;
};

export type Rule<S extends Schema, T extends SQLiteTable = SQLiteTable> = {
  readonly kind: "rule";
  readonly table: T;
  readonly roles: { readonly [role: string]: RoleRule<S, T> | undefined };
  readonly scope: { column: unknown; is: ScopeOf } | null;
  readonly dependsOn: readonly (SQLiteTable | OwnDependency<SQLiteTable> | OnDependency<SQLiteTable>)[];
  readonly history: RowCondition<S> | null;
};

/** One table's rule. `dependsOn` names the tables whose writes can change which of this table's rows a caller sees. */
export function visibility<S extends Schema, T extends SQLiteTable>(
  table: T,
  rule: { roles: Rule<S, T>["roles"]; scope?: { column: unknown; is: ScopeOf }; dependsOn?: Rule<S, T>["dependsOn"]; history?: RowCondition<S> | null },
): Rule<S, T> {
  return { kind: "rule", table, roles: rule.roles, scope: rule.scope ?? null, dependsOn: rule.dependsOn ?? [], history: rule.history ?? null };
}

/** The rows of a table in one part of an object, for the part's arguments. */
export type PartCondition<S extends Schema> = (args: Json, db: Db<S>) => SQL | undefined;

export type SyncRules<S extends Schema> = {
  readonly roles: readonly string[];
  /** The caller's role, from the object's own rows; null for no access. */
  readonly roleOf: (ctx: { db: Db<S>; caller: Caller; objectName: string }) => string | null;
  readonly tables: ReadonlyMap<string, TableRule<SQL, RowCondition<S>, SQLiteTable, PartCondition<S>>>;
  readonly scopes: ReadonlyMap<string, CompiledScope>;
  readonly catchUpWindowMs: number;
  /** Named anew with every change to what the rules let through (`rulesRevision`). */
  readonly revision?: string;
};

// #region quickstart-schema-reader
const drizzleTables: SchemaReader<SQLiteTable> = {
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

/** Rowtide builds its row queries with these. */
export const drizzleSql = { sql, raw: sql.raw, join: sql.join, and };
// #endregion quickstart-schema-reader

/** Compiles the rules. Every table of the schema needs an entry: a rule, or `notSent(reason)`. */
export function defineSync<S extends Schema>(
  schema: S,
  definition: {
    roles: readonly string[];
    roleOf: SyncRules<S>["roleOf"];
    tables: { [K in keyof S]?: Rule<S, never> | Rule<S> | NotSent };
    /** Named parts of an object too large to hold whole: a device holds a table named here only in the parts it asked for. */
    scopes?: { readonly [name: string]: ScopeInput<PartCondition<S>> & { tables: { [K in keyof S]?: PartCondition<S> } } };
    /** Change it with every change to a row condition, `scoped`, `scope` or `history`, so devices drop the rows they may no longer hold. */
    rulesRevision?: string;
  },
): SyncRules<S> {
  const { tables, scopes } = compileVisibility<SQL, RowCondition<S>, SQLiteTable, PartCondition<S>>(
    schema,
    definition.roles,
    definition.tables as never,
    drizzleTables,
    definition.scopes,
  );
  return { roles: [...new Set(definition.roles)], roleOf: definition.roleOf, tables, scopes, catchUpWindowMs: CATCH_UP_WINDOW_MS, revision: definition.rulesRevision };
}

/** The verified caller with the role the object derives for them, or null. */
export function syncCallerFor<S extends Schema>(rules: SyncRules<S>, ctx: { db: Db<S>; caller: Caller | null; objectName: string }): SyncCaller | null {
  return syncCallerOf(rules.roles, ctx.caller, () => rules.roleOf({ db: ctx.db, caller: ctx.caller!, objectName: ctx.objectName }));
}

/** A refusal the caller may see. Anything else thrown is reported as `internal`. */
export class Refusal extends Error {
  constructor(
    readonly code: SyncErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** What a handler gets, on the server and in a replica alike. */
export type MethodContext<S extends Schema> = {
  db: Db<S>;
  caller: Caller;
  /** The server's clock for a confirmed write; the device's corrected clock for an instant one. */
  now: number;
  objectName: string;
  /** True in the Durable Object. A check that needs what only the server knows runs behind it. */
  onServer: boolean;
};

/** The parts a method reads and writes, from its arguments: without it, one that touches a table sent in parts isn't run in a replica. */
type Needs = { needs?(args: Json): ScopeRef | readonly ScopeRef[] };

export type Method<S extends Schema> = Needs & (
  | { type: "query"; run(ctx: MethodContext<S>, args: Json): Json }
  /** `instant`: a tab runs it in its replica first and the server confirms or refuses it. */
  | { type: "mutation"; instant?: boolean; run(ctx: MethodContext<S>, args: Json): Json }
);

export type ObjectDefinition<S extends Schema> = {
  /** The object kind: part of its URL and of its replica's file name. */
  kind: string;
  schema: S;
  /** The SQL that builds the object's tables, and a replica's. Add entries; never edit one that shipped. */
  migrations: ReplicaMigrations;
  sync: SyncRules<S>;
  methods: Readonly<Record<string, Method<S>>>;
};

/** The SQL names of the schema's tables. */
export const tableNames = (schema: Schema): string[] =>
  Object.values(schema)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => getTableName(table as SQLiteTable));

/** Changes when the migrations or the rules change: a replica built for another version is replaced. */
export const schemaVersionOf = <S extends Schema>(definition: ObjectDefinition<S>): string =>
  syncSchemaVersion(
    definition.migrations.journal.entries.map((entry) => entry.tag),
    definition.sync.tables.values(),
  );

/** Reads a string argument, or refuses. */
export function text(args: Json, key: string, max = 2_000): string {
  const value = typeof args === "object" && args !== null && !Array.isArray(args) ? args[key] : undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Refusal("invalid_args", `${key} must be text`);
  return value;
}

export function flag(args: Json, key: string): boolean {
  const value = typeof args === "object" && args !== null && !Array.isArray(args) ? args[key] : undefined;
  if (typeof value !== "boolean") throw new Refusal("invalid_args", `${key} must be true or false`);
  return value;
}

/** Builds the migrations from statements in order: one entry per shipped change. */
export function migrations(entries: readonly { tag: string; sql: string }[]): ReplicaMigrations {
  return {
    journal: { entries: entries.map((entry, idx) => ({ idx, tag: entry.tag })) },
    migrations: Object.fromEntries(entries.map((entry, idx) => [`m${String(idx).padStart(4, "0")}`, entry.sql])),
  };
}
