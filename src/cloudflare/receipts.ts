import { MAX_MUTATION_ID_LENGTH, SyncRefusal, type Json } from "../core/index.js";

/**
 * Mutation receipts: `_mutations` keeps each client-chosen mutation ID with
 * its result and the version it committed at, per caller. A retry is
 * answered from its receipt, so a write whose reply was lost runs once.
 * The host records the receipt in the transaction of the write itself.
 *
 * `caller` is the verified caller's identity, or `""` for none. Another
 * caller sending the same ID gets no answer from this one's receipt.
 */

/**
 * How far back a delta looks for the caller's mutations it contains
 * (`applied`). A device that comes back later sends the writes it still
 * holds again, and their recorded answers confirm them.
 */
export const APPLIED_WINDOW_MS = 60 * 60_000;

/**
 * How long a host keeps receipts unless it has a reason not to: as long as
 * a device may send a write it saved (the client's `savedWrites.maxAgeMs`,
 * 7 days by default). A host that sets one sets the other.
 */
export const RECEIPT_KEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether a write made at `madeAt` (the device's `now`) is too old to run:
 * its receipt, had it run before, may be gone, so running it could run it
 * twice. A write that ran was recorded no earlier than it was made, so
 * while `madeAt` is within `keepMs` its receipt is still there to answer a
 * repeat. Check once no receipt was found, and refuse the write: one with a
 * receipt is answered from it, however old.
 */
export function writeTooOld(madeAt: number | undefined, now: number, keepMs: number = RECEIPT_KEEP_MS): boolean {
  return madeAt !== undefined && Number.isFinite(madeAt) && now - madeAt > keepMs;
}

/** Receipts past their keep time removed with each new one. */
const PRUNE_PER_RECEIPT = 20;

/** The recorded result of the caller's mutation, or undefined when it hasn't run. */
export function readReceipt(sql: SqlStorage, caller: string, id: string): { value: Json } | undefined {
  const recorded = sql.exec<{ value: string }>("SELECT value FROM _mutations WHERE caller = ? AND id = ?", caller, id).toArray()[0];
  return recorded ? { value: JSON.parse(recorded.value) as Json } : undefined;
}

/**
 * Keeps a mutation's result for retries, with the version it committed at
 * (null when it wrote no ruled table), and drops a few receipts older than
 * `keepMs`. Call it inside the write's transaction. An ID that no device
 * could ask about (`outcome`) refuses the write.
 */
export function recordReceipt(sql: SqlStorage, caller: string, id: string, value: Json, version: number | null, now: number, keepMs: number) {
  if (id.length === 0 || id.length > MAX_MUTATION_ID_LENGTH) throw new SyncRefusal("invalid_args");
  sql.exec("INSERT INTO _mutations (caller, id, value, at, version) VALUES (?, ?, ?, ?, ?)", caller, id, JSON.stringify(value), now, version);
  sql.exec(`DELETE FROM _mutations WHERE rowid IN (SELECT rowid FROM _mutations WHERE at < ? LIMIT ${PRUNE_PER_RECEIPT})`, now - keepMs);
}

/** How far the clock may have been set back between two commits. */
const CLOCK_MARGIN_MS = 60_000;

/**
 * Every caller's mutations committed after `from` up to `to`, or those of
 * `caller` alone, in commit order, among those recorded in the applied
 * window. The IDs are per caller: another's must not reach a device.
 */
export function receiptsBetween(sql: SqlStorage, from: number, to: number, now: number, caller?: string): Map<string, string[]> {
  const [last] = sql.exec<{ at: number }>("SELECT at FROM _changes WHERE version <= ? ORDER BY version DESC LIMIT 1", from).toArray();
  const since = now - APPLIED_WINDOW_MS;
  // Recorded in the order of their commits, so read from the newest back to the first the device has: after a commit, that is one or two.
  // Those without a version say nothing of that, so also no further back than the time of the last logged commit the device has.
  const [before] = sql
    .exec<{ rowid: number }>("SELECT rowid FROM _mutations NOT INDEXED WHERE version <= ? OR at < ? ORDER BY rowid DESC LIMIT 1", from, Math.max(since, last?.at ?? 0) - CLOCK_MARGIN_MS)
    .toArray();
  const found = new Map<string, string[]>();
  const receipts = sql.exec<{ caller: string; id: string }>(
    `SELECT caller, id FROM _mutations NOT INDEXED WHERE rowid > ? AND at >= ? AND version > ? AND version <= ?${caller === undefined ? "" : " AND caller = ?"} ORDER BY version, rowid`,
    before?.rowid ?? 0,
    since,
    from,
    to,
    ...(caller === undefined ? [] : [caller]),
  );
  for (const { caller, id } of receipts.toArray()) {
    const ids = found.get(caller);
    if (ids) ids.push(id);
    else found.set(caller, [id]);
  }
  return found;
}

/** The caller's among `receiptsBetween`. */
export function appliedReceipts(sql: SqlStorage, caller: string, from: number, to: number, now: number): string[] {
  return receiptsBetween(sql, from, to, now, caller).get(caller) ?? [];
}
