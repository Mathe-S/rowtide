import type { CheckMessage, DeltaMessage, FollowedMessage, Json, UnfollowedMessage, VisibleMessage, WireError } from "./protocol.js";

/** A role and scope the server derives after authenticating the caller. */
export type VerifiedCaller<Scope extends object> = Scope & { role: string };

/** Milliseconds since the Unix epoch. */
export type Clock = () => number;

export type ReplicaObject = { kind: string; name: string };
export type ReplicaMigrations = { journal: { entries: readonly { idx: number; tag: string }[] }; migrations: Record<string, string> };

/** Why a query's answer can't come from the replica: the tab asks the object instead. */
export type NotLocalReason =
  /** The replica has no snapshot yet, rows it asked for are still out, or no holder has it open. */
  | "not-ready"
  /** It read a table without a rule for the replica's role, or one the replica doesn't have (platform tables, presence). */
  | "unruled"
  /** The object's device code has no such client query (a mutation, or a query whose module can't load in a browser). */
  | "no-method"
  /** It read a table whose rule keeps history rows out of replicas. */
  | "history"
  /** It read a table the object sends in parts, without a `needs` that says which part. */
  | "unscoped"
  /** The part it needs isn't here: no one asked for it (`useScope`), or its rows are still on their way. */
  | "not-held"
  /** The replica failed in a way the object wouldn't (a bug, a broken file), or the tab can't reach a holder. */
  | "unavailable";

/**
 * The rows a query looked for, for the tables where it can say. Each entry
 * is one look at the table, and only rows with one of the values in each of
 * its columns could matter to it: `{ cards: [{ owner: ["ann"] }] }`. A table
 * that is left out was read whole. Name a table only when every look at it is
 * here: a query isn't run again for a change to other rows.
 */
export type RowsRead = { [table: string]: { [column: string]: readonly unknown[] }[] };

/** One query's answer from a replica, before the holder adds the replica's version. */
export type ReplicaRunResult =
  /** `tables`: the SQL names of the tables it read, its access rule's reads included; rerun it when one changes, or one of `rows` there. */
  | { local: true; value: Json; tables: string[]; rows?: RowsRead }
  /** Refused or bad arguments, as the object would answer. */
  | { local: true; error: WireError; tables: string[]; rows?: RowsRead }
  | { local: false; reason: Exclude<NotLocalReason, "not-ready"> };

/** A replica's database with the shape of the object's storage. */
export type ReplicaStorage = {
  sql: { exec(query: string, ...bindings: unknown[]): unknown };
  transactionSync<T>(closure: () => T): T;
};

export type ReplicaRunInput<Caller> = {
  /** The object's name, as supplied by the application. */
  objectName: string;
  /** The role the replica's rows were sent for (its label's last part). */
  role: string;
  method: string;
  args: Json;
  /** The person, from their token's claims: the replica holds only their rows, and the object checks everything again. */
  caller: Caller | null;
  /** The parts the replica holds (`scopeKey`), for tables sent in parts. */
  scopes?: ReadonlySet<string>;
};

/**
 * An instant write as a replica runs it: the input of a query plus
 * the write's client-chosen ID and the device's `now` (its clock corrected by
 * the offset the socket taught it), both kept with the pending write so a
 * rebase runs it again unchanged.
 */
export type ReplicaWriteInput<Caller> = ReplicaRunInput<Caller> & { id: string; now: number };

/** One instant write's outcome in a replica. The caller (the holder) owns the savepoint and the undo log around it. */
export type ReplicaWriteResult =
  /** It ran: `tables`, the SQL names of the tables it wrote (for the watchers); `value`, what the object would answer. */
  | { local: true; value: Json; tables: string[] }
  /** Refused before or while writing: the holder rolls back its savepoint, and the object would refuse the same way. */
  | { local: true; error: WireError }
  /**
   * Not run here: `no-method` for a method that isn't an instant mutation of
   * this object, `unruled` when it read or wrote a table the replica's role has
   * no rule for, `unscoped` or `not-held` when one of them is sent in parts
   * and the part isn't named or here, `unavailable` for any other throw. The holder rolls back and
   * the tab sends the write to the object as a confirmed write.
   */
  | { local: false; reason: Exclude<NotLocalReason, "not-ready" | "history"> };

/** One object's device code provided to a replica by the application. */
export type ReplicaRunner<Caller> = {
  kind: string;
  /** `syncSchemaVersion` of its migrations and rules, or null while it has no rules (nothing is sent to replicas). */
  schemaVersion: string | null;
  /** Drizzle-kit's migrations, which build a replica's tables. */
  migrations: ReplicaMigrations;
  /** Whether any table has a rule: without one no replica holds rows, so no answer is local. */
  synced: boolean;
  /** Runs a client query over the replica; local only when every table it read has a rule for the role and no history. */
  run(storage: ReplicaStorage, input: ReplicaRunInput<Caller>): ReplicaRunResult;
  /** The methods marked `instant`: a tab runs these in the replica first. */
  instant: readonly string[];
  /** Runs an instant mutation over the replica, in whatever transaction the caller opened; it never commits or rolls back itself. */
  write(storage: ReplicaStorage, input: ReplicaWriteInput<Caller>): ReplicaWriteResult;
  /**
   * Whether a page may read a whole table of the replica (`ReplicaHandle.feedRows`),
   * and the columns the role is sent, or null for all of them. `needs`: the
   * parts it was asked for, of a table sent in parts.
   */
  table?(input: { role: string; table: string; needs: readonly string[]; scopes?: ReadonlySet<string> }): { local: true; columns: readonly string[] | null } | { local: false; reason: NotLocalReason };
  /** The parts (`scopeKey`) a query or instant write says it needs. */
  needs?(method: string, args: Json): string[];
  /** `ReplicaMethods.migrateWrite`. */
  migrateWrite?: MigrateWrite;
};

/** What a waiting write was made for: a schema version, and how many migrations that had (null when it doesn't say). */
export type WriteOrigin = { schemaVersion: string; migrations: number | null };

/**
 * Brings a write that waited through a deploy over to this code's methods:
 * the method and arguments to run and send now, under the same ID, or null
 * when it no longer means anything. It must give the same answer each time.
 */
export type MigrateWrite = (write: { id: string; method: string; args: Json; madeAt: number }, from: WriteOrigin) => { method: string; args: Json } | null;

/** A write as the replica runs it: the hub's pending write without the tab's bookkeeping. */
export type ReplicaWrite<Caller> = {
  /** The client-chosen mutation ID, the same on every run and every send. */
  id: string;
  method: string;
  args: Json;
  /** The device's clock (corrected by the socket's offset) when the person made it. */
  now: number;
  /** The offset `now` was corrected by: `now - clockOffset` is the device's own time. Left out before the socket's clock is known. */
  clockOffset?: number;
  /** The schema version and the object's life of the replica it was made in; the life is left out when that replica never heard it. */
  schemaVersion?: string;
  life?: string;
  /** False only while it surely hasn't been sent; left out when that isn't known. */
  sent?: boolean;
  caller: Caller | null;
  /** The object answered it (`mutResult`) at this version: confirmed once the replica reaches it. */
  answeredAt?: number;
};

/** What waits for a replica, in socket order. */
export type ReplicaInboxItem =
  | DeltaMessage
  | VisibleMessage
  | FollowedMessage
  | UnfollowedMessage
  /** What the object says the replica should hold: compared, never applied. */
  | CheckMessage
  /** The object refused a write (`error` with its ID). */
  | { t: "refused"; id: string; error: WireError }
  /** The object answered a write (`mutResult`); `version` absent from older builds. */
  | { t: "answered"; id: string; version: number | null };

/** The server's word on a write. */
export type WriteSettled = { id: string; ok: true } | { id: string; ok: false; error: WireError };

/** How an instant write ended, for the person who made it. */
export type WriteOutcome =
  /** It ran on the server. */
  | { outcome: "confirmed" }
  /**
   * It was turned down, and the replica has undone it. `error.code` is the
   * server's, or says why it was never sent: `forbidden`, `unauthenticated`
   * (the session ended), `too_large`, `too_old_schema`, `cancelled`, or
   * `unavailable` when there was nowhere to keep it.
   */
  | { outcome: "refused"; error: WireError }
  /** It waited longer than the host lets one wait. It was never sent, and is undone. */
  | { outcome: "expired" }
  /** It isn't over: it is kept on the device and goes out later. This tab won't hear how it ends. */
  | { outcome: "kept" }
  /** It was sent, no answer came, and nothing asks again. It may have run. `error` says why it was given up, when that isn't its age. */
  | { outcome: "unknown"; error?: WireError };
