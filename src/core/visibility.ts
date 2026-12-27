import type { VerifiedCaller } from "./replica-runner.js";
import type { SyncErrorCode } from "./protocol.js";
import type { CompiledScope, ScopeInput } from "./scopes.js";

/**
 * Visibility rules decide which rows and columns leave the server for a
 * replica. The application describes each table with its schema library.
 * This module validates and compiles those descriptions into plain data
 * that both the server and the device code read.
 *
 * `Sql` is the application's SQL fragment type, `Condition` its row filter
 * and `Table` its table object. Nothing here builds or runs SQL.
 */

/** Every row of the table, for a role's `rows`. */
export const all = "all";

/** Which of the caller's IDs a scope column holds. */
export type ScopeOf = "userId" | "identity";

/** The two IDs a scope column can hold. The server verifies both. */
export type SyncIdentity = { userId: string; identity: string };

/** The caller a rule sees: the verified person and the role the server derived for them. */
export type SyncCaller = VerifiedCaller<SyncIdentity>;

/** A dependency whose writes change a rule's rows only for the people the written rows belong to. */
export type OwnDependency<Table> = { readonly kind: "own"; readonly table: Table };

/** Marks a dependency as one whose writes change only the visibility of the people its written rows belong to. */
export function own<Table>(table: Table): OwnDependency<Table> {
  return { kind: "own", table };
}

/** A dependency on one row of a table: the one whose ID the rule's own table holds in `column`. */
export type OnDependency<Table> = { readonly kind: "on"; readonly table: Table | OwnDependency<Table>; readonly column: string };

/**
 * Narrows a dependency to the rows that name the row written: a card's tag
 * depends on that card alone, so `on(cards, "cardId")` in the rule for tags
 * has a written card reconcile its own tags instead of every tag. `column` is
 * the key in the rule's table of the column with the other row's ID; that
 * table needs a rule and a key of one column. `on(own(cards), "cardId")`
 * is both: a card changes only its owner's tags.
 *
 * It narrows what is sent only for a role that is sent `column`, unmasked,
 * and may hold the written rows; for any other the whole list goes, since a
 * shorter one would name a row to someone who may not know of it.
 */
export function on<Table>(table: Table | OwnDependency<Table>, column: string): OnDependency<Table> {
  return { kind: "on", table, column };
}

/** A table that never leaves the server, with the reason, for review. */
export type NotSent = { readonly kind: "notSent"; readonly reason: string };

export function notSent(reason: string): NotSent {
  if (!reason.trim()) throw new Error("A table that is never sent says why");
  return { kind: "notSent", reason };
}

/** One role's part of a rule, as the application wrote it. Columns are named by their key in the table. */
export type RoleInput<Sql, Condition> = {
  rows: typeof all | Condition;
  columns?: readonly string[];
  scoped?: boolean;
  masked?: { readonly [column: string]: Sql | undefined };
};

/** One table's rule, as the application wrote it. */
export type RuleInput<Sql, Condition, Table> = {
  readonly kind: "rule";
  readonly table: Table;
  readonly roles: { readonly [role: string]: RoleInput<Sql, Condition> | undefined };
  /** `column` is the schema library's column object, compared by identity with the table's own. */
  readonly scope: { column: unknown; is: ScopeOf } | null;
  /** Null when the application says nothing of it. */
  readonly dependsOn: readonly (Table | OwnDependency<Table> | OnDependency<Table>)[] | null;
  readonly history: Condition | null;
};

/** How to read the application's schema library. */
export type SchemaReader<Table> = {
  isTable(value: unknown): value is Table;
  /** The table's SQL name. */
  name(table: Table): string;
  /** The primary key's SQL column names, in key order. Throws unless the table has exactly one key. */
  primaryKey(table: Table): string[];
  /** The table's columns by their key, in table order, each with its SQL name. */
  columns(table: Table): Readonly<Record<string, { name: string }>>;
};

export type CompiledRole<Sql, Condition> = {
  rows: typeof all | Condition;
  columns: readonly string[];
  scoped: boolean;
  /** Sent columns (SQL names) sent as an expression instead of their value. */
  masked: ReadonlyMap<string, Sql>;
};

/**
 * A ruled table, compiled: SQL names, its key and each role's columns.
 * `Part` is the application's condition for a part of the table (`ScopeInput`).
 */
export type TableRule<Sql, Condition, Table, Part = never> = {
  /** The table's SQL name, as the change log holds it. */
  readonly name: string;
  readonly table: Table;
  /** The primary key's SQL column names, in key order: the row ID's parts. */
  readonly key: readonly string[];
  /** Per role: the row condition, the SQL names of the columns sent (key first) and whether it holds only its scope's rows. */
  readonly roles: ReadonlyMap<string, CompiledRole<Sql, Condition>>;
  /** The scope column's SQL name and the caller ID it holds, or null. */
  readonly scope: { readonly column: string; readonly is: ScopeOf } | null;
  /** SQL names of the tables whose writes can change which rows are visible. */
  readonly dependsOn: readonly string[];
  /** Whether the application wrote `dependsOn`, if only to say that there is none. */
  readonly named?: boolean;
  /** Those of `dependsOn` marked `own()`. */
  readonly ownDependsOn: ReadonlySet<string>;
  /** Those marked `on()`, each with the SQL names of this table's columns that hold the ID of a row it depends on. */
  readonly onDependsOn: ReadonlyMap<string, readonly string[]>;
  readonly history: Condition | null;
  /** For a table sent in parts, the condition of each scope that has rows of it, by the scope's name; null for one held whole. */
  readonly parts?: ReadonlyMap<string, Part> | null;
};

/** The ruled tables by SQL name, the tables never sent with their reasons, and the scopes by name. */
export type CompiledTables<Sql, Condition, Table, Part = never> = {
  readonly tables: ReadonlyMap<string, TableRule<Sql, Condition, Table, Part>>;
  readonly notSent: ReadonlyMap<string, string>;
  readonly scopes: ReadonlyMap<string, CompiledScope>;
};

/** Seven days: a device unused for longer reconciles by visible IDs instead of deltas. */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60_000;

function compileRule<Sql, Condition, Table>(
  key: string,
  rule: RuleInput<Sql, Condition, Table>,
  roleNames: ReadonlySet<string>,
  reader: SchemaReader<Table>,
): TableRule<Sql, Condition, Table> {
  const name = reader.name(rule.table);
  if (name.startsWith("_")) throw new Error(`Platform table ${name} can't have a visibility rule`);
  const primaryKey = reader.primaryKey(rule.table);
  const columns = reader.columns(rule.table);
  const dependencies = (rule.dependsOn ?? []).map((dependency) => {
    let column: string | null = null;
    let table: Table | OwnDependency<Table>;
    if (!reader.isTable(dependency) && dependency.kind === "on") {
      column = columns[dependency.column]?.name ?? null;
      if (!column) throw new Error(`The rule for ${key} depends on rows named by its column "${dependency.column}", which the table doesn't have`);
      table = dependency.table;
    } else table = dependency as Table | OwnDependency<Table>;
    const own = !reader.isTable(table);
    return { name: reader.name(reader.isTable(table) ? table : table.table), own, column };
  });
  let scope: TableRule<Sql, Condition, Table>["scope"] = null;
  if (rule.scope) {
    const column = Object.values(columns).find((candidate) => candidate === rule.scope!.column);
    if (!column) throw new Error(`The rule for ${key} scopes by a column of another table`);
    if (rule.scope.is !== "userId" && rule.scope.is !== "identity") throw new Error(`The rule for ${key} scopes by an unknown caller ID`);
    scope = { column: column.name, is: rule.scope.is };
  }
  const roles = new Map<string, CompiledRole<Sql, Condition>>();
  for (const [role, entry] of Object.entries(rule.roles)) {
    if (!entry) continue;
    if (!roleNames.has(role)) throw new Error(`The rule for ${key} names role "${role}", which the object doesn't have`);
    let chosen: string[];
    if (entry.columns) {
      chosen = entry.columns.map((columnKey) => {
        const column = columns[columnKey];
        if (!column) throw new Error(`The rule for ${key} names column "${columnKey}", which the table doesn't have`);
        return column.name;
      });
    } else {
      chosen = Object.values(columns).map((column) => column.name);
    }
    const rest = Object.values(columns)
      .map((column) => column.name)
      .filter((column) => chosen.includes(column) && !primaryKey.includes(column));
    if (entry.scoped && !scope) throw new Error(`The rule for ${key} scopes role "${role}" but names no scope column`);
    const masked = new Map<string, Sql>();
    for (const [columnKey, expression] of Object.entries(entry.masked ?? {})) {
      if (!expression) continue;
      const column = columns[columnKey];
      if (!column) throw new Error(`The rule for ${key} masks column "${columnKey}", which the table doesn't have`);
      if (primaryKey.includes(column.name)) throw new Error(`The rule for ${key} masks its primary key`);
      if (!rest.includes(column.name)) throw new Error(`The rule for ${key} masks column "${columnKey}", which role "${role}" isn't sent`);
      masked.set(column.name, expression);
    }
    roles.set(role, { rows: entry.rows, columns: [...primaryKey, ...rest], scoped: entry.scoped === true, masked });
  }
  const dependsOn = dependencies.map((dependency) => dependency.name);
  const ownDependsOn = new Set(dependencies.filter((dependency) => dependency.own).map((dependency) => dependency.name));
  const onDependsOn = new Map<string, string[]>();
  for (const { name: table, own, column } of dependencies) {
    if (column === null) continue;
    if (dependencies.some((other) => other.name === table && (other.column === null || other.own !== own)))
      throw new Error(`The rule for ${key} depends on ${table} both by on() and another way`);
    onDependsOn.set(table, [...(onDependsOn.get(table) ?? []), column]);
  }
  return { name, table: rule.table, key: primaryKey, roles, scope, dependsOn, named: rule.dependsOn !== null, ownDependsOn, onDependsOn, history: rule.history };
}

const SCOPE_NAME = /^[A-Za-z]\w{0,49}$/;

/** Each scope's tables and conditions, by the tables' SQL names. */
function compileScopes<Sql, Condition, Table, Part>(
  schema: Readonly<Record<string, unknown>>,
  scopes: Readonly<Record<string, ScopeInput<Part>>>,
  tables: ReadonlyMap<string, TableRule<Sql, Condition, Table>>,
  reader: SchemaReader<Table>,
): { scopes: Map<string, CompiledScope>; parts: Map<string, Map<string, Part>> } {
  const compiled = new Map<string, CompiledScope>();
  const parts = new Map<string, Map<string, Part>>();
  for (const [name, input] of Object.entries(scopes)) {
    if (!SCOPE_NAME.test(name)) throw new Error(`"${name}" can't name a scope: letters, digits and underscores, up to 50`);
    const named = new Set<string>();
    for (const [key, part] of Object.entries(input.tables)) {
      if (!part) continue;
      const table = schema[key];
      if (!reader.isTable(table)) throw new Error(`Scope ${name} names ${key}, which isn't a table of the schema`);
      const sqlName = reader.name(table);
      if (!tables.has(sqlName)) throw new Error(`Scope ${name} names ${sqlName}, which has no visibility rule: a scope only narrows what a role may see`);
      named.add(sqlName);
      const conditions = parts.get(sqlName) ?? new Map<string, Part>();
      parts.set(sqlName, conditions.set(name, part));
    }
    if (named.size === 0) throw new Error(`Scope ${name} names no table`);
    compiled.set(name, { name, args: (args) => input.args(args), tables: named });
  }
  return { scopes: compiled, parts };
}

/**
 * Compiles a schema's visibility rules. `entries` must name every table of
 * `schema`, each rule must be for the table under its key, and a rule may
 * only name roles in `roles`. A table without an entry throws: nothing is
 * sent by default. `scopes` names the parts of an object that is too large
 * to hold whole.
 */
export function compileVisibility<Sql, Condition, Table, Part = never>(
  schema: Readonly<Record<string, unknown>>,
  roles: Iterable<string>,
  entries: Readonly<Record<string, RuleInput<Sql, Condition, Table> | NotSent | undefined>>,
  reader: SchemaReader<Table>,
  scopes: Readonly<Record<string, ScopeInput<Part>>> = {},
): CompiledTables<Sql, Condition, Table, Part> {
  const roleNames = new Set<string>(roles);
  const tables = new Map<string, TableRule<Sql, Condition, Table>>();
  const never = new Map<string, string>();
  for (const [key, value] of Object.entries(schema)) {
    if (!reader.isTable(value)) continue;
    const entry = entries[key];
    const name = reader.name(value);
    if (!entry) throw new Error(`Table ${name} has neither a visibility rule nor notSent()`);
    if (entry.kind === "notSent") {
      never.set(name, entry.reason);
      continue;
    }
    if (entry.table !== value) throw new Error(`The rule under ${key} is for another table`);
    tables.set(name, compileRule(key, entry, roleNames, reader));
  }
  for (const key of Object.keys(entries)) {
    if (!reader.isTable(schema[key])) throw new Error(`Sync names ${key}, which isn't a table of the schema`);
  }
  for (const rule of tables.values()) {
    for (const dependency of rule.dependsOn) {
      if (!tables.has(dependency) && !never.has(dependency)) throw new Error(`The rule for ${rule.name} depends on ${dependency}, which isn't in the schema`);
    }
    for (const dependency of rule.ownDependsOn) {
      if (!tables.get(dependency)?.scope)
        throw new Error(`The rule for ${rule.name} depends on its callers' own ${dependency} rows, which has no rule with a scope`);
    }
    for (const dependency of rule.onDependsOn.keys()) {
      if (tables.get(dependency)?.key.length !== 1)
        throw new Error(`The rule for ${rule.name} depends on single rows of ${dependency}, which has no rule or a key of several columns`);
    }
  }
  const compiled = compileScopes(schema, scopes, tables, reader);
  const sent = new Map([...tables].map(([name, rule]) => [name, { ...rule, parts: compiled.parts.get(name) ?? null }]));
  return { tables: sent, notSent: never, scopes: compiled.scopes };
}

/**
 * The caller as rules see them, or null when the server derives no role
 * for them (and so they may hold nothing). `role` must come from the
 * server's own rows for a verified caller, never from a device.
 */
export function syncCallerOf(roles: readonly string[], caller: SyncIdentity | null, roleOf: (caller: SyncIdentity) => string | null): SyncCaller | null {
  if (!caller) return null;
  const role = roleOf(caller);
  if (role === null || !roles.includes(role)) return null;
  return { userId: caller.userId, identity: caller.identity, role };
}

/**
 * Ruled tables whose visibility can change for a caller when any of
 * `written` (SQL names) is written. `own`: the written tables some of whose
 * written rows belong to the caller; an `own()` dependency counts only when
 * it is among them. Without `own`, every dependency counts.
 */
export function tablesDependingOn(
  rules: { readonly tables: ReadonlyMap<string, Pick<TableRule<unknown, unknown, unknown>, "name" | "dependsOn" | "ownDependsOn">> },
  written: Iterable<string>,
  own?: ReadonlySet<string>,
): string[] {
  const set = new Set(written);
  const counts = (rule: { ownDependsOn: ReadonlySet<string> }, table: string) => set.has(table) && (!own || !rule.ownDependsOn.has(table) || own.has(table));
  return [...rules.tables.values()].filter((rule) => rule.dependsOn.some((table) => counts(rule, table))).map((rule) => rule.name);
}

/** A refusal the sync runtime raises itself. The host maps `code` onto its own error type. */
export class SyncRefusal extends Error {
  constructor(
    readonly code: SyncErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "SyncRefusal";
  }
}
