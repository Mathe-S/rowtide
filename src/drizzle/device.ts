import { drizzle } from "drizzle-orm/durable-sqlite";
import { createReplicaRunner, type Json, type ReplicaRunner, type ReplicaStorage, type ReplicaVerdict } from "../core/index.js";
import type { Caller } from "./caller.js";
import { methodOf, type MethodContext, type ObjectDefinition } from "./object.js";
import { Refusal, refusalOf } from "./refusal.js";
import { tableNames, type Db, type Schema } from "./rules.js";
import { instantOf, schemaVersionOf } from "./spec.js";
import { rowsRead, trackedStorage, type Tracked } from "./tracking.js";

const ASYNC = "A method runs in one synchronous turn: it can't be async";

/** Whether a role may take an answer over these tables from its replica: null when it may, else why not. */
export function replicaVerdict(tables: ReadonlyMap<string, { roles: ReadonlyMap<string, unknown>; history: unknown }>, role: string, read: readonly string[]): ReplicaVerdict {
  for (const table of read) if (!tables.get(table)?.roles.has(role)) return "unruled";
  for (const table of read) if (tables.get(table)!.history) return "history";
  return null;
}

/**
 * An object's device code: its queries and instant mutations, run over a
 * replica in the browser's SQLite worker. The handlers are the server's own.
 * Drizzle's Durable Object driver needs only `sql.exec` and
 * `transactionSync`, which a replica has.
 *
 * Rowtide decides whether an answer may stand for the server's: only when
 * every table the handler read has a rule for the replica's role.
 */
export function deviceRunner<S extends Schema>(definition: ObjectDefinition<S>): ReplicaRunner<Caller> {
  const rules = definition.sync;
  const tables = tableNames(definition.schema);
  const run = (
    storage: ReplicaStorage,
    input: { objectName: string; role: string; caller: Caller | null; args: Json },
    now: number,
    handler: (ctx: MethodContext<S>, args: Json) => Json,
  ) => {
    const tracked: Tracked = { read: new Set(), written: new Set(), rows: {}, whole: new Set() };
    let over = false;
    // What is left of an async method would write into the replica later, where nothing undoes it.
    const inTime = () => {
      if (over) throw new Error(ASYNC);
    };
    const db = drizzle(trackedStorage(storage, tables, () => tracked, inTime) as never, { schema: definition.schema }) as unknown as Db<S>;
    let outcome: { value: Json } | { error: unknown };
    try {
      if (!input.caller) throw new Refusal("unauthenticated");
      const value = handler({ db, caller: input.caller, role: input.role, now, objectName: input.objectName, onServer: false }, input.args);
      if (value instanceof Promise) {
        value.catch(() => undefined);
        throw new Error(ASYNC);
      }
      outcome = { value };
    } catch (error) {
      outcome = { error };
    }
    over = true;
    return { outcome, read: [...tracked.read].sort(), written: [...tracked.written].sort(), rows: rowsRead(tracked) };
  };
  return createReplicaRunner<Caller>({
    kind: definition.kind,
    schemaVersion: schemaVersionOf(definition),
    migrations: definition.migrations,
    scopes: rules.scopes,
    needs: (name, args) => methodOf(definition, name)?.needs?.(args),
    verdict: (role, read) => replicaVerdict(rules.tables, role, read),
    columns: (role, table) => rules.tables.get(table)?.roles.get(role)?.columns,
    query(name) {
      const method = methodOf(definition, name);
      if (method?.type !== "query" || method.server) return undefined;
      return (storage, input) => {
        const { outcome, read, rows } = run(storage, input, Date.now(), method.run);
        return { outcome, tables: read, rows };
      };
    },
    instant: instantOf(definition.methods),
    mutation(name) {
      const method = methodOf(definition, name);
      if (method?.type !== "mutation" || !method.instant) return undefined;
      return (storage, input) => run(storage, input, input.now, method.run);
    },
    ...(definition.migrateWrite ? { migrateWrite: definition.migrateWrite } : {}),
    refusal: refusalOf,
  });
}
