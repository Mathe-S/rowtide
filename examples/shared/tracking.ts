import type { ReplicaStorage } from "@rowtide/sync/core";

/**
 * Wraps a storage so each statement Drizzle runs says which tables it read
 * and wrote. The same wrapper serves the Durable Object's storage and a
 * replica's, which both have `sql.exec` and `transactionSync`.
 *
 * It reads the SQL text: Drizzle quotes every table name, so a table is
 * read when its quoted name appears, and written when the statement starts
 * with INSERT, UPDATE or DELETE on it. A production application may prefer
 * to declare each method's tables.
 */
export type Tracked = { read: Set<string>; written: Set<string> };

const WRITE = /^\s*(?:insert\s+(?:or\s+\w+\s+)?into|update|delete\s+from)\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i;

export function trackedStorage<S extends ReplicaStorage>(storage: S, tables: readonly string[], tracked: () => Tracked | null): S {
  const note = (query: string) => {
    const current = tracked();
    if (!current) return;
    for (const table of tables) if (query.includes(`"${table}"`)) current.read.add(table);
    const written = WRITE.exec(query)?.[1];
    if (written) current.written.add(written);
  };
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        note(query);
        return storage.sql.exec(query, ...bindings);
      },
    },
    transactionSync: <T>(closure: () => T) => storage.transactionSync(closure),
  } as S;
}
