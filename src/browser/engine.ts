import type { Sqlite3Static } from "@sqlite.org/sqlite-wasm";

/** Share one lazy initialization per worker. A failed download can be retried. */
export function createSqliteLoader(initialize: () => Promise<Sqlite3Static>): () => Promise<Sqlite3Static> {
  let engine: Promise<Sqlite3Static> | null = null;
  return () => {
    engine ??= initialize().catch((error: unknown) => {
      engine = null;
      throw error;
    });
    return engine;
  };
}
