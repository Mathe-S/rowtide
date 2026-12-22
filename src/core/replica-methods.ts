import type { MigrateWrite, ReplicaMigrations, ReplicaRunInput, ReplicaRunner, ReplicaStorage, ReplicaWriteInput } from "./replica-runner.js";
import type { Json, WireError } from "./protocol.js";

/** Why a set of tables keeps an answer off a replica, or null when it can stand. */
export type ReplicaVerdict = "unruled" | "history" | null;

/** What a method did over a replica: its value, or whatever it threw. */
export type ReplicaOutcome = { value: Json } | { error: unknown };

/** One query's run. `tables` are the tables it read, also when it threw. */
export type ReplicaQueryAttempt = {
  outcome: ReplicaOutcome;
  tables: string[];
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
 * is local only when every table it touched is sent to the replica's role.
 * Anything else goes to the server, as a query or as a confirmed write.
 */
export function createReplicaRunner<Caller>(methods: ReplicaMethods<Caller>): ReplicaRunner<Caller> {
  const { verdict } = methods;
  return {
    kind: methods.kind,
    schemaVersion: methods.schemaVersion,
    migrations: methods.migrations,
    synced: verdict !== null,
    run(storage, input) {
      const query = methods.query(input.method);
      if (!query) return { local: false, reason: "no-method" };
      if (!verdict) return { local: false, reason: "unruled" };
      const { outcome, tables, complete } = query(storage, input);
      const reason = verdict(input.role, tables);
      if (reason !== "unruled" && "value" in outcome && complete) {
        const check = complete(outcome.value);
        const read = [...new Set([...tables, ...check.tables])].sort();
        if (verdict(input.role, read) === "unruled") return { local: false, reason: "unruled" };
        return check.complete ? { local: true, value: outcome.value, tables: read } : { local: false, reason: "history" };
      }
      if (reason) return { local: false, reason };
      if ("value" in outcome) return { local: true, value: outcome.value, tables };
      const error = methods.refusal(outcome.error);
      return error ? { local: true, error, tables } : { local: false, reason: "unavailable" };
    },
    instant: methods.instant,
    ...(methods.migrateWrite ? { migrateWrite: methods.migrateWrite } : {}),
    write(storage, input) {
      const mutation = methods.mutation(input.method);
      if (!mutation) return { local: false, reason: "no-method" };
      if (!verdict) return { local: false, reason: "unruled" };
      const { outcome, read, written } = mutation(storage, input);
      const reason = verdict(input.role, [...read, ...written]);
      if (reason === "unruled") return { local: false, reason: "unruled" };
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
