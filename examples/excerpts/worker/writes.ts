import type { SQL } from "drizzle-orm";
// #region writes-receipt
import { raiseVersion, readReceipt, RECEIPT_KEEP_MS, recordReceipt, syncState, writeOfAnotherLife, writeTooOld } from "@rowtide/sync/cloudflare";
// #endregion
import type { SocketSync } from "@rowtide/sync/cloudflare";
import type { Json } from "@rowtide/sync/core";
import { Refusal, type Db, type Method, type MethodContext, type Schema } from "../../shared/define";
import type { Answer } from "../../shared/sync-object";
import type { Caller } from "../../shared/tokens";

/** docs/writes.md: the examples' `#mutate`, without its tracking of written tables and its error handling. */
export function mutate<S extends Schema>(
  ctx: DurableObjectState,
  socketSync: SocketSync<SQL, Db<S>, Caller>,
  method: Extract<Method<S>, { type: "mutation" }>,
  context: MethodContext<S>,
  write: { id: string; args: Json; deviceNow: number | undefined; life?: unknown },
  tables: { written: ReadonlyMap<string, { table: string }>; changed: string[] },
): Answer {
  const { sql } = ctx.storage;
  const { caller } = context;
  const { id, args, deviceNow, life } = write;
  // #region writes-receipt
  const recorded = readReceipt(sql, caller.identity, id);
  if (recorded) return { ok: true, value: recorded.value, version: syncState(sql).version };
  // No receipt, but old enough that one may have been dropped: it may have run.
  if (writeTooOld(deviceNow, Date.now(), RECEIPT_KEEP_MS)) throw new Refusal("conflict");
  // Made over the rows of an object that was wiped since.
  if (writeOfAnotherLife(sql, life)) throw new Refusal("conflict");
  const { version, value } = ctx.storage.transactionSync(() => {
    const version = raiseVersion(sql, Date.now());
    const value = method.run(context, args);
    // Inside the write's transaction: a failure rolls back with the write.
    recordReceipt(sql, caller.identity, id, value, version, Date.now(), RECEIPT_KEEP_MS);
    return { version, value };
  });
  // After the commit, before the answer.
  socketSync.afterCommit(tables.written, version, tables.changed);
  return { ok: true, value, version };
  // #endregion
}
