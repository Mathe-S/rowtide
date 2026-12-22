import { syncReplicaSchema, SyncRefusal, type SnapshotTable, type SyncCaller, type SyncSnapshot } from "../core/index.js";
import { syncState } from "./change-log.js";
import { visibleRows, type SyncSource } from "./visible-rows.js";

/**
 * The first snapshot of a replica: the caller's visible rows of every ruled
 * table and the version they were read at. The device applies it, then
 * sends `sync` with `version` and catches up over the socket.
 *
 * Everything is read in one synchronous turn, so no write lands between
 * two tables and `version` is exact. Throws `forbidden` for a caller with
 * no role. A table the role holds nothing of is listed empty, so the device
 * clears it.
 */
export function readSnapshot<Sql, Db extends { values<T extends unknown[]>(query: Sql): T[] }>(
  source: SyncSource<Sql, Db>,
  caller: SyncCaller | null,
  /** Computed after the rows are read, as part of the same turn. */
  schemaVersion: () => string,
): SyncSnapshot {
  if (!caller) throw new SyncRefusal("forbidden");
  const { version } = syncState(source.sql);
  const tables = [...source.rules.tables.keys()].map((table): SnapshotTable => {
    const { columns, ids, rows } = visibleRows(source, caller, table);
    return { table, columns, ids, rows };
  });
  return { schema: syncReplicaSchema(schemaVersion(), caller.role), version, tables };
}
