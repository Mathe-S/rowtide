import type { TableChecksum } from "./checksum.js";
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Single-column keys travel as text. Composite keys use a JSON array in key order. */
export type RowId = string;

/**
 * The sync messages this build speaks, written down in docs/protocol.md. An
 * object speaks this one and those from `MIN_SYNC_PROTOCOL` on; it answers an
 * older device with `reload` and a newer one with `unavailable`.
 *
 * 2: every `sync` is numbered and names the object's life; a `visible` may
 * come in parts and may be about some parents' rows alone; `follow` and `unfollow`.
 */
export const SYNC_PROTOCOL = 2;

/** Part of an object's rows, by a name the object knows and its argument. */
export type ScopeRef = { scope: string; args: Json };
/** Scopes one device may hold of an object, and how long the text of one may be (`scopeKey`): a sleeping socket keeps them in its attachment. */
export const MAX_SCOPES = 100;
export const MAX_SCOPE_SIZE = 100;

const sorted = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sorted(value[key]!)]),
        )
      : value;

/**
 * A scope and its arguments as one text, the same for the same part: object
 * keys in order, and only ASCII, so that its length is the room it takes.
 */
export const scopeKey = ({ scope: name, args }: ScopeRef): string =>
  JSON.stringify([name, sorted(args)]).replace(/[^\x20-\x7e]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

export type SyncClientMessage =
  /**
   * Start or resume syncing: the replica's label (`schema`, the schema version
   * and role the `snapshot` message named) and object version, or null for
   * no replica. The object answers with `snapshot`, a catch-up, `reload`, or an
   * error without `id` (`forbidden`: no access, drop the replica). A catch-up
   * is deltas from the replica's version to the object's (one empty delta when
   * nothing changed), then `visible` for tables whose dependencies changed;
   * or, when the log can't serve it, `visible` for every table the role
   * holds. Deltas of every later commit follow until the socket closes.
   *
   * `n` numbers the `sync`s of one device: the object puts the last one's
   * on every sync message it sends the socket, so the device can tell what
   * was sent before it asked again and drop it. Protocol 2 requires it.
   *
   * `life` is the object's life the replica is of (`SyncSnapshot.life`), or
   * null when it never heard: one of another life gets a `snapshot`,
   * whatever its version. `scopes`: the parts it holds of the tables the
   * object sends in parts. One the object doesn't give gets a `snapshot` too.
   */
  | { t: "sync"; protocol: number; schema: string; version: number | null; n?: number; life?: string | null; scopes?: ScopeRef[] }
  /** The rows of `table` the device lacks after `visible`. */
  | { t: "rows"; table: string; ids: RowId[] }
  /** The checksums the object offered (`checks`), once no row is on its way. */
  | { t: "check" }
  /** Whether the caller's mutation with this ID ran, for a write whose answer was lost. Answered with `outcome`. */
  | { t: "outcome"; id: string }
  /** One more part of the object's rows. Answered with `followed`. */
  | ({ t: "follow" } & ScopeRef)
  /** Parts the device holds and no longer wants. Answered with `unfollowed`. */
  | { t: "unfollow"; scopes: ScopeRef[] };

/** One table's rows: SQL column names, then each row's ID and values in that order. */
export type SyncRows = { columns: string[]; ids: RowId[]; rows: Json[][] };

/** One table's changes in a delta: rows to upsert as they are now, and IDs to remove from the replica. */
export type SyncTableChanges = { table: string; upsert: SyncRows; remove: RowId[] };

export type SyncServerMessage =
  /**
   * No replica, or one with another label (schema or role, which also comes
   * after a role change mid-session): fetch the snapshot over HTTP at `path`
   * (beside the socket), label the replica with `schema`, then `sync` again.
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
   * changed, including tables the replica doesn't hold, on the last delta of
   * every commit (an empty delta at the replica's version when the commit
   * raised no version or held nothing for this person), and alone on an
   * empty delta when who is present or a relay source changed. Absent on a
   * `sync`'s catch-up and on `rows` answers: a device asks its `once`
   * queries again after a reconnect anyway. `life`: the object's, once, for a
   * replica whose `sync` didn't know it.
   */
  | { t: "delta"; from: number; to: number; tables: SyncTableChanges[]; applied: string[]; changed?: string[]; life?: string; n?: number }
  /**
   * `table`'s visible row IDs at `version`, each with the version of its last
   * write (or the version through which the log was pruned). The device
   * fetches rows it lacks or holds older (`rows`) and drops IDs not listed.
   *
   * `part`: a long list comes as several messages, one after the other; the
   * device drops nothing before the last. `among`: the list is only of the
   * rows whose `column` is one of `ids`, and says nothing of the others. The
   * deltas before it brought what was written, so its versions are 0.
   */
  | {
      t: "visible";
      version: number;
      table: string;
      rows: [id: RowId, version: number][];
      part?: [at: number, of: number];
      among?: { column: string; ids: RowId[] };
      n?: number;
    }
  /**
   * The answer to `follow`: the part's rows at `version`, which is the
   * replica's, and from here on deltas carry the part too. Many rows come as
   * several messages, one after the other, with nothing between them; the
   * device holds the part once it has the last. Or why it isn't given:
   * `invalid_args` for a scope or arguments the object doesn't know,
   * `too_large` when there is no room for another.
   */
  | ({ t: "followed" } & ScopeRef & (ScopeRows | { refused: SyncErrorCode }) & { n?: number })
  /** The answer to `unfollow`: the rows of these parts that no other part the device holds has, under `remove`. In parts as `followed`. */
  | ({ t: "unfollowed"; scopes: ScopeRef[] } & ScopeRows & { n?: number })
  /**
   * The object would compare this replica with its own rows: the device may
   * ask once with `check`. Sent after some catch-ups when the host turned
   * it on (`checks`). A device of an older build ignores it.
   */
  | { t: "checks"; n?: number }
  /** The rows this person may hold at `version`: per table of their role, the columns, the count and a hash (`Checksum`). */
  | ({ t: "check" } & ReplicaCheck & { n?: number })
  /** The answer to `outcome`. `ran` false: there is no receipt, so it was refused, hasn't arrived, or ran longer ago than receipts are kept. */
  | { t: "outcome"; id: string; ran: boolean; n?: number }
  /** The device's code is older than this object accepts: reload the app. */
  | { t: "reload" };

/** What comes and goes with a scope, at the version the device is at. */
export type ScopeRows = { version: number; tables: SyncTableChanges[]; part?: [at: number, of: number] };

export type ReplicaCheck = { version: number; tables: ({ table: string; columns: string[] } & TableChecksum)[] };

/** Row IDs a single `rows` message may ask for. */
export const MAX_SYNC_ROW_IDS = 5_000;
const SCOPE_NAME = /^[A-Za-z][\w]{0,99}$/;
const SCHEMA_VERSION = /^[\w.:-]{1,200}$/;
const LIFE = /^[\w-]{1,64}$/;
/** How long a mutation ID may be. */
export const MAX_MUTATION_ID_LENGTH = 200;

const isVersion = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseScope(value: unknown): ScopeRef {
  const { scope, args = null } = (typeof value === "object" && value !== null ? value : {}) as { scope?: unknown; args?: Json };
  if (typeof scope !== "string" || !SCOPE_NAME.test(scope)) throw new Error("bad scope");
  if (scopeKey({ scope, args }).length > MAX_SCOPE_SIZE) throw new Error("bad scope");
  return { scope, args };
}

/**
 * Validates a parsed `sync`, `rows`, `check`, `outcome`, `follow` or `unfollow` message from a
 * device; throws on anything else. Unknown fields are dropped.
 */
export function parseSyncClientMessage(message: Record<string, unknown>): SyncClientMessage {
  switch (message.t) {
    case "sync": {
      const { protocol, schema, version, n, life, scopes } = message;
      // Any version: the object answers one it no longer speaks with `reload`.
      if (typeof protocol !== "number" || !Number.isSafeInteger(protocol) || protocol < 0) throw new Error("bad protocol");
      if (typeof schema !== "string" || !SCHEMA_VERSION.test(schema)) throw new Error("bad schema");
      if (version !== null && !isVersion(version)) throw new Error("bad version");
      // A newer protocol's own rules aren't known here; it is answered with `unavailable`.
      if (n === undefined ? protocol >= 2 && protocol <= SYNC_PROTOCOL : !isVersion(n)) throw new Error("bad sync number");
      if (life !== undefined && life !== null && !(typeof life === "string" && LIFE.test(life))) throw new Error("bad life");
      if (scopes !== undefined && !(Array.isArray(scopes) && scopes.length <= MAX_SCOPES)) throw new Error("bad scopes");
      return {
        t: "sync",
        protocol,
        schema,
        version,
        ...(n === undefined ? {} : { n: n as number }),
        ...(life === undefined ? {} : { life }),
        ...(scopes === undefined ? {} : { scopes: scopes.map(parseScope) }),
      };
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
    case "outcome": {
      const { id } = message;
      if (typeof id !== "string" || id.length === 0 || id.length > MAX_MUTATION_ID_LENGTH) throw new Error("bad id");
      return { t: "outcome", id };
    }
    case "follow":
      return { t: "follow", ...parseScope(message) };
    case "unfollow": {
      const { scopes } = message;
      if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MAX_SCOPES) throw new Error("bad scopes");
      return { t: "unfollow", scopes: scopes.map(parseScope) };
    }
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
  /** A write made for an earlier schema that `migrateWrite` couldn't bring over. */
  | "too_old_schema"
  /** The person took back a write that hadn't been sent. */
  | "cancelled"
  | "internal";

/** Optional data is safe to show the caller. */
export type WireError = { code: SyncErrorCode; data?: Json };

export type SyncMessage = Extract<SyncClientMessage, { t: "sync" }>;
export type RowsMessage = Extract<SyncClientMessage, { t: "rows" }>;
export type DeltaMessage = Extract<SyncServerMessage, { t: "delta" }>;
export type CheckMessage = Extract<SyncServerMessage, { t: "check" }>;
export type VisibleMessage = Extract<SyncServerMessage, { t: "visible" }>;
export type FollowedMessage = Extract<SyncServerMessage, { t: "followed"; version: number }>;
export type UnfollowedMessage = Extract<SyncServerMessage, { t: "unfollowed" }>;

export type SnapshotTable = SyncRows & { table: string };
/** A whole replica in one message. `life`: which life of the object it is of; a wiped object starts another. */
export type SyncSnapshot = { schema: string; version: number; life?: string; tables: SnapshotTable[] };

/**
 * What a device that takes a snapshot in pages names in `Accept`. The answer
 * is plain `application/json` either way, which proxies compress: one
 * `SyncSnapshot`, or an array of `SnapshotLine`s with each on a line of its
 * own, so that every line can be read as it arrives.
 */
export const SNAPSHOT_PAGES = "application/json; pages=1";

/** Whether a request's `Accept` header asks for a snapshot in pages (`SNAPSHOT_PAGES`). */
export const acceptsPages = (accept: string | null | undefined): boolean => (accept ?? "").split(",").some((type) => type.replaceAll(" ", "") === "application/json;pages=1");

/**
 * A snapshot in pages. The object may commit between two of them, so the
 * rows are of `start`'s version at the earliest and of `end`'s at the latest:
 * the device catches up from the first, and has one state of the rows once it
 * has reached the second. Without an `end` it isn't whole.
 */
export type SnapshotLine =
  | { t: "start"; schema: string; version: number; life: string }
  | ({ t: "rows" } & SnapshotTable)
  | { t: "end"; version: number }
  /** It can't go on: `forbidden`, or `conflict` when another snapshot is due (the role changed, the object started over). */
  | { t: "error"; error: WireError };

/** The envelope check. The replica checks individual rows when applying them. */
export function isSyncSnapshot(body: unknown): body is SyncSnapshot {
  const value = body as SyncSnapshot | null;
  return typeof value?.schema === "string" && typeof value.version === "number" && Array.isArray(value.tables);
}

/** A retry or older server can answer without a version. */
export type MutationResult = { t: "mutResult"; id: string; value: Json; version?: number };
export type ErrorMessage = { t: "error"; id?: string; error: WireError };
