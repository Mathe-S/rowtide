import { drizzle } from "drizzle-orm/durable-sqlite";
import { createReplicaRunner, type ReplicaRunner, type ReplicaStorage, type Json } from "@rowtide/sync/core";
import { Refusal, schemaVersionOf, tableNames, type Db, type MethodContext, type ObjectDefinition, type Schema } from "./define";
import type { Caller } from "./tokens";
import { rowsRead, trackedStorage, type Tracked } from "./tracking";

/**
 * An object's device code: its queries and instant mutations, run over a
 * replica in the browser's SQLite worker. The handlers are the server's own
 * (`definition.methods`). Drizzle's Durable Object driver needs only
 * `sql.exec` and `transactionSync`, which a replica has.
 *
 * Rowtide decides whether an answer may stand for the server's: only when
 * every table the handler read has a rule for the replica's role.
 */
export function deviceRunner<S extends Schema>(definition: ObjectDefinition<S>): ReplicaRunner<Caller> {
  const rules = definition.sync;
  const tables = tableNames(definition.schema);
  const run = (
    storage: ReplicaStorage,
    input: { objectName: string; caller: Caller | null; args: Json },
    now: number,
    handler: (ctx: MethodContext<S>, args: Json) => Json,
  ) => {
    const tracked: Tracked = { read: new Set(), written: new Set(), rows: {}, whole: new Set() };
    const db = drizzle(trackedStorage(storage, tables, () => tracked) as never, { schema: definition.schema }) as Db<S>;
    let outcome: { value: Json } | { error: unknown };
    try {
      if (!input.caller) throw new Refusal("unauthenticated");
      outcome = { value: handler({ db, caller: input.caller, now, objectName: input.objectName, onServer: false }, input.args) };
    } catch (error) {
      outcome = { error };
    }
    return { outcome, read: [...tracked.read].sort(), written: [...tracked.written].sort(), rows: rowsRead(tracked) };
  };
  const methods = Object.entries(definition.methods);
  // #region quickstart-replica-runner
  return createReplicaRunner<Caller>({
    kind: definition.kind,
    schemaVersion: schemaVersionOf(definition),
    migrations: definition.migrations,
    scopes: rules.scopes,
    needs: (name, args) => definition.methods[name]?.needs?.(args),
    verdict: (role, read) => {
      for (const table of read) if (!rules.tables.get(table)?.roles.has(role)) return "unruled";
      for (const table of read) if (rules.tables.get(table)!.history) return "history";
      return null;
    },
    query(name) {
      const method = Object.hasOwn(definition.methods, name) ? definition.methods[name] : undefined;
      if (method?.type !== "query") return undefined;
      return (storage, input) => {
        const { outcome, read, rows } = run(storage, input, Date.now(), method.run);
        return { outcome, tables: read, rows };
      };
    },
    instant: methods
      .filter(([, method]) => method.type === "mutation" && method.instant)
      .map(([name]) => name)
      .sort(),
    mutation(name) {
      const method = Object.hasOwn(definition.methods, name) ? definition.methods[name] : undefined;
      if (method?.type !== "mutation" || !method.instant) return undefined;
      return (storage, input) => run(storage, input, input.now, method.run);
    },
    refusal: (error) => (error instanceof Refusal ? { code: error.code, ...(error.message !== error.code ? { data: error.message } : {}) } : null),
  });
  // #endregion quickstart-replica-runner
}
