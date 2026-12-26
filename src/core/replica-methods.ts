import type { MigrateWrite, ReplicaMigrations, ReplicaRunInput, ReplicaRunner, ReplicaStorage, ReplicaWriteInput, RowsRead } from "./replica-runner.js";
import { scopeKey, type Json, type ScopeRef, type WireError } from "./protocol.js";
import { scopeOf } from "./scopes.js";

/** Why a set of tables keeps an answer off a replica, or null when it can stand. */
export type ReplicaVerdict = "unruled" | "history" | null;

/** What a method did over a replica: its value, or whatever it threw. */
export type ReplicaOutcome = { value: Json } | { error: unknown };

/** One query's run. `tables` are the tables it read, also when it threw. */
export type ReplicaQueryAttempt = {
  outcome: ReplicaOutcome;
  tables: string[];
  /** Which rows of them it looked for, where that is known: the query isn't run again for a change to others. */
  rows?: RowsRead;
  /** Whether the value is whole although the replica lacks rows, and the tables the check read. */
  complete?: (value: Json) => { complete: boolean; tables: string[] };
};

/** One mutation's run, in the transaction the caller opened. */
export type ReplicaWriteAttempt = { outcome: ReplicaOutcome; read: string[]; written: string[] };

/**
 * The application's methods as a replica runs them. The application keeps its
 * registry, argument parsing, access checks and read tracking. The runner
 * decides whether each result can stand for the server's.
 */
export type ReplicaMethods<Caller> = {
  kind: string;
  schemaVersion: string | null;
  migrations: ReplicaMigrations;
  /** Judges the tables a method touched for a role. Null when no table is sent to replicas. */
  verdict: ((role: string, tables: readonly string[]) => ReplicaVerdict) | null;
  /** The compiled scopes (`CompiledTables.scopes`), when some tables are sent in parts. */
  scopes?: ReadonlyMap<string, { readonly tables: ReadonlySet<string> }>;
  /**
   * The parts a query or instant write reads and writes, from its arguments:
   * the method's `needs`. A method that touches a table sent in parts is local
   * only when it names them and the replica holds each. Name every part it
   * touches: one left out would be answered from half the rows.
   */
  needs?(method: string, args: Json): ScopeRef | readonly ScopeRef[] | null | undefined;
  /** The columns the role is sent of a table, by their SQL names. Left out, a page that reads whole tables is given every column the replica has. */
  columns?(role: string, table: string): readonly string[] | undefined;
  /** The query a client may run on a replica, or undefined. */
  query(method: string): ((storage: ReplicaStorage, input: ReplicaRunInput<Caller>) => ReplicaQueryAttempt) | undefined;
  /** The names of the instant mutations. */
  instant: readonly string[];
  /** The instant mutation, or undefined for a write only the server runs. */
  mutation(method: string): ((storage: ReplicaStorage, input: ReplicaWriteInput<Caller>) => ReplicaWriteAttempt) | undefined;
  /**
   * Called once for each write that waited in a replica of another schema
   * version. Left out, such writes keep their method and arguments.
   */
  migrateWrite?: MigrateWrite;
  /** The refusal the server would send for this throw, or null for any other failure. */
  refusal(error: unknown): WireError | null;
};

/**
 * Runs an application's queries and instant mutations over a replica. A result
 * is local only when every table it touched is sent to the replica's role,
 * and the replica holds the parts it needs of those sent in parts.
 * Anything else goes to the server, as a query or as a confirmed write.
 */
export function createReplicaRunner<Caller>(methods: ReplicaMethods<Caller>): ReplicaRunner<Caller> {
  const { verdict } = methods;
  /** The tables sent in parts. */
  const parted = new Set([...(methods.scopes?.values() ?? [])].flatMap(({ tables }) => [...tables]));
  const needs = (method: string, args: Json): string[] => {
    const named = parted.size ? methods.needs?.(method, args) : null;
    return named ? (Array.isArray(named) ? (named as readonly ScopeRef[]) : [named as ScopeRef]).map(scopeKey) : [];
  };
  /** What the method says it needs, when the replica holds all of it; otherwise why it can't run here. */
  const held = ({ method, args, scopes }: ReplicaRunInput<Caller>): { needed: string[] } | { local: false; reason: "not-held" | "unavailable" } => {
    let needed: string[];
    try {
      needed = needs(method, args);
    } catch {
      // Arguments it can't read: the server says what is wrong with them.
      return { local: false, reason: "unavailable" };
    }
    return needed.every((key) => scopes?.has(key)) ? { needed } : { local: false, reason: "not-held" };
  };
  /** Whether a table sent in parts was touched that no needed scope has rows of. */
  const unscoped = (tables: readonly string[], needed: readonly string[]) =>
    tables.some((table) => parted.has(table) && !needed.some((key) => methods.scopes?.get(scopeOf(key).scope)?.tables.has(table)));
  return {
    kind: methods.kind,
    schemaVersion: methods.schemaVersion,
    migrations: methods.migrations,
    synced: verdict !== null,
    run(storage, input) {
      const query = methods.query(input.method);
      if (!query) return { local: false, reason: "no-method" };
      if (!verdict) return { local: false, reason: "unruled" };
      const parts = held(input);
      if ("local" in parts) return parts;
      const { outcome, tables, rows, complete } = query(storage, input);
      const looked = rows ? { rows } : {};
      const reason = verdict(input.role, tables);
      if (reason !== "unruled" && unscoped(tables, parts.needed)) return { local: false, reason: "unscoped" };
      if (reason !== "unruled" && "value" in outcome && complete) {
        const check = complete(outcome.value);
        const read = [...new Set([...tables, ...check.tables])].sort();
        if (verdict(input.role, read) === "unruled") return { local: false, reason: "unruled" };
        if (unscoped(read, parts.needed)) return { local: false, reason: "unscoped" };
        // What the check looked for isn't said.
        const others = rows && { rows: Object.fromEntries(Object.entries(rows).filter(([table]) => !check.tables.includes(table))) };
        return check.complete ? { local: true, value: outcome.value, tables: read, ...others } : { local: false, reason: "history" };
      }
      if (reason) return { local: false, reason };
      if ("value" in outcome) return { local: true, value: outcome.value, tables, ...looked };
      const error = methods.refusal(outcome.error);
      return error ? { local: true, error, tables, ...looked } : { local: false, reason: "unavailable" };
    },
    table({ role, table, needs: needed, scopes }) {
      const reason = verdict ? verdict(role, [table]) : "unruled";
      if (reason) return { local: false, reason };
      if (unscoped([table], needed)) return { local: false, reason: "unscoped" };
      if (!needed.every((key) => scopes?.has(key))) return { local: false, reason: "not-held" };
      return { local: true, columns: methods.columns?.(role, table) ?? null };
    },
    instant: methods.instant,
    needs,
    ...(methods.migrateWrite ? { migrateWrite: methods.migrateWrite } : {}),
    write(storage, input) {
      const mutation = methods.mutation(input.method);
      if (!mutation) return { local: false, reason: "no-method" };
      if (!verdict) return { local: false, reason: "unruled" };
      const parts = held(input);
      if ("local" in parts) return parts;
      const { outcome, read, written } = mutation(storage, input);
      const reason = verdict(input.role, [...read, ...written]);
      if (reason === "unruled") return { local: false, reason: "unruled" };
      if (unscoped([...read, ...written], parts.needed)) return { local: false, reason: "unscoped" };
      // History may be read and written: the server runs the write again and
      // the replica rebases onto its result. Only a refusal is not trusted there,
      // since a row the replica lacks may be what the server would accept.
      if ("value" in outcome) return { local: true, value: outcome.value, tables: written };
      const error = methods.refusal(outcome.error);
      if (!error) return { local: false, reason: "unavailable" };
      return reason === "history" ? { local: false, reason: "unruled" } : { local: true, error };
    },
  };
}
