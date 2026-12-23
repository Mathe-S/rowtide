import type { TableChecksum } from "./checksum.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Single-column keys travel as text. Composite keys use a JSON array in key order. */
export type RowId = string;

/** The sync messages this build speaks; an object answers an older device with `reload`. */
export const SYNC_PROTOCOL = 1;

export type SyncClientMessage =
  /**
   * Start or resume syncing: the copy's label (`schema`, the schema version
   * and role the `snapshot` message named) and object version, or null for
   * no copy. The object answers with `snapshot`, a catch-up, `reload`, or an
   * error without `id` (`forbidden`: no access, drop the copy). A catch-up
   * is deltas from the copy's version to the object's (one empty delta when
   * nothing changed), then `visible` for tables whose dependencies changed;
   * or, when the log can't serve it, `visible` for every table the role
   * holds. Deltas of every later commit follow until the socket closes.
   *
   * `n` numbers the `sync`s of one device: the object puts the last one's
   * on every `snapshot`, `delta` and `visible` it sends the socket, so the
   * device can tell what was sent before it asked again and drop it. A
   * device of an older build sends none and gets none back; an object of an
   * older build ignores it.
   */
  | { t: "sync"; protocol: number; schema: string; version: number | null; n?: number }
  /** The rows of `table` the device lacks after `visible`. */
  | { t: "rows"; table: string; ids: RowId[] }
  /** The checksums the object offered (`checks`), once no row is on its way. */
  | { t: "check" };

/** One table's rows: SQL column names, then each row's ID and values in that order. */
export type SyncRows = { columns: string[]; ids: RowId[]; rows: Json[][] };

/** One table's changes in a delta: rows to upsert as they are now, and IDs to remove from the copy. */
export type SyncTableChanges = { table: string; upsert: SyncRows; remove: RowId[] };

export type SyncServerMessage =
  /**
   * No copy, or one with another label (schema or role, which also comes
   * after a role change mid-session): fetch the snapshot over HTTP at `path`
   * (beside the socket), label the copy with `schema`, then `sync` again.
   */
  | { t: "snapshot"; path: string; schema: string; n?: number }
  /**
   * The changes from `from` to `to`, filtered for this person. `applied`
   * lists the person's mutation IDs committed in that range, so the device
   * knows which of its pending writes the delta contains; a commit's deltas
   * arrive before its `mutResult`. A delta with `from` equal to `to` carries
   * more rows at that version: the rest of a large change, or a `rows`
   * answer, where asked IDs the person may not hold come back in `remove`.
   * `changed`: the table names of what the commit that sent it
   * changed, including tables the copy doesn't hold, on the last delta of
   * every commit (an empty delta at the copy's version when the commit
   * raised no version or held nothing for this person), and alone on an
   * empty delta when who is present or a relay source changed. Absent on a
   * `sync`'s catch-up and on `rows` answers: a device asks its `once`
   * queries again after a reconnect anyway.
   */
  | { t: "delta"; from: number; to: number; tables: SyncTableChanges[]; applied: string[]; changed?: string[]; n?: number }
  /**
   * `table`'s visible row IDs at `version`, each with the version of its last
   * write (or the version through which the log was pruned). The device
   * fetches rows it lacks or holds older (`rows`) and drops IDs not listed.
   */
  | { t: "visible"; version: number; table: string; rows: [id: RowId, version: number][]; n?: number }
  /**
   * The object would compare this replica with its own rows: the device may
   * ask once with `check`. Sent after some catch-ups when the host turned
   * it on (`checks`). A device of an older build ignores it.
   */
  | { t: "checks"; n?: number }
  /** The rows this person may hold at `version`: per table of their role, the columns, the count and a hash (`Checksum`). */
  | ({ t: "check" } & ReplicaCheck & { n?: number })
  /** The device's code is older than this object accepts: reload the app. */
  | { t: "reload" };

export type ReplicaCheck = { version: number; tables: ({ table: string; columns: string[] } & TableChecksum)[] };

/** Row IDs a single `rows` message may ask for. */
export const MAX_SYNC_ROW_IDS = 5_000;
const SCHEMA_VERSION = /^[\w.:-]{1,200}$/;

const isVersion = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Validates a parsed `sync`, `rows` or `check` message from a device; throws on
 * anything else. Unknown fields are dropped.
 */
export function parseSyncClientMessage(message: Record<string, unknown>): SyncClientMessage {
  switch (message.t) {
    case "sync": {
      const { protocol, schema, version, n } = message;
      // Any version: the object answers one it no longer speaks with `reload`.
      if (typeof protocol !== "number" || !Number.isSafeInteger(protocol) || protocol < 0) throw new Error("bad protocol");
      if (typeof schema !== "string" || !SCHEMA_VERSION.test(schema)) throw new Error("bad schema");
      if (version !== null && !isVersion(version)) throw new Error("bad version");
      if (n !== undefined && !isVersion(n)) throw new Error("bad sync number");
      return { t: "sync", protocol, schema, version, ...(n === undefined ? {} : { n }) };
    }
    case "rows": {
      const { table, ids } = message;
      // Any name: a table without a rule is refused when it is looked up.
      if (typeof table !== "string") throw new Error("bad table");
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SYNC_ROW_IDS) throw new Error("bad ids");
      // However long: an ID the object lists and won't be asked for would keep its device asking for ever.
      if (!ids.every((id) => typeof id === "string")) throw new Error("bad ids");
      return { t: "rows", table, ids: [...new Set(ids as string[])] };
    }
    case "check":
      return { t: "check" };
    default:
      throw new Error("not a sync message");
  }
}

export type SyncErrorCode =
  | "unauthenticated"
  | "token_expired"
  | "forbidden"
  | "read_only"
  | "not_found"
  | "invalid_args"
  | "unknown_method"
  | "conflict"
  | "unavailable"
  | "bad_message"
  /** A message to the device couldn't be sent, twice: its replica stops rather than ask for ever. */
  | "too_large"
  | "internal";

/** Optional data is safe to show the caller. */
export type WireError = { code: SyncErrorCode; data?: Json };

export type SyncMessage = Extract<SyncClientMessage, { t: "sync" }>;
export type RowsMessage = Extract<SyncClientMessage, { t: "rows" }>;
export type DeltaMessage = Extract<SyncServerMessage, { t: "delta" }>;
export type CheckMessage = Extract<SyncServerMessage, { t: "check" }>;
export type VisibleMessage = Extract<SyncServerMessage, { t: "visible" }>;

export type SnapshotTable = SyncRows & { table: string };
export type SyncSnapshot = { schema: string; version: number; tables: SnapshotTable[] };

/** The v1 envelope check. The replica checks individual rows when applying them. */
export function isSyncSnapshot(body: unknown): body is SyncSnapshot {
  const value = body as SyncSnapshot | null;
  return typeof value?.schema === "string" && typeof value.version === "number" && Array.isArray(value.tables);
}

/** A retry or older server can answer without a version. */
export type MutationResult = { t: "mutResult"; id: string; value: Json; version?: number };
export type ErrorMessage = { t: "error"; id?: string; error: WireError };
