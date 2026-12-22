import type { CheckMessage, DeltaMessage, Json, VisibleMessage, WireError } from "./protocol.js";

/** A role and scope the server derives after authenticating the caller. */
export type VerifiedCaller<Scope extends object> = Scope & { role: string };

/** Milliseconds since the Unix epoch. */
export type Clock = () => number;

export type CopyObject = { kind: string; name: string };
export type CopyMigrations = { journal: { entries: readonly { idx: number; tag: string }[] }; migrations: Record<string, string> };

/** Why a query's answer can't come from the copy: the tab asks the object instead. */
export type NotLocalReason =
  /** The copy has no snapshot yet, rows it asked for are still out, or no holder has it open. */
  | "not-ready"
  /** It read a table without a rule for the copy's role, or one the copy doesn't have (platform tables, presence). */
  | "unruled"
  /** The object's device code has no such client query (a mutation, or a query whose module can't load in a browser). */
  | "no-method"
  /** It read a table whose rule keeps history rows out of copies. */
  | "history"
  /** The copy failed in a way the object wouldn't (a bug, a broken file), or the tab can't reach a holder. */
  | "unavailable";

/** One query's answer from a copy, before the holder adds the copy's version. */
export type CopyRunResult =
  /** `tables`: the SQL names of the tables it read, its access rule's reads included; rerun it when one changes. */
  | { local: true; value: Json; tables: string[] }
  /** Refused or bad arguments, as the object would answer. */
  | { local: true; error: WireError; tables: string[] }
  | { local: false; reason: Exclude<NotLocalReason, "not-ready"> };

/** A copy's database with the shape of the object's storage. */
export type CopyStorage = {
  sql: { exec(query: string, ...bindings: unknown[]): unknown };
  transactionSync<T>(closure: () => T): T;
};

export type CopyRunInput<Caller> = {
  /** The object's name, as supplied by the application. */
  objectName: string;
  /** The role the copy's rows were sent for (its label's last part). */
  role: string;
  method: string;
  args: Json;
  /** The person, from their token's claims: the copy holds only their rows, and the object checks everything again. */
  caller: Caller | null;
};

/**
 * An instant write as a copy runs it: the input of a query plus
 * the write's client-chosen ID and the device's `now` (its clock corrected by
 * the offset the socket taught it), both kept with the pending write so a
 * rebase runs it again unchanged.
 */
export type CopyWriteInput<Caller> = CopyRunInput<Caller> & { id: string; now: number };

/** One instant write's outcome in a copy. The caller (the holder) owns the savepoint and the undo log around it. */
export type CopyWriteResult =
  /** It ran: `tables`, the SQL names of the tables it wrote (for the watchers); `value`, what the object would answer. */
  | { local: true; value: Json; tables: string[] }
  /** Refused before or while writing: the holder rolls back its savepoint, and the object would refuse the same way. */
  | { local: true; error: WireError }
  /**
   * Not run here: `no-method` for a method that isn't an instant mutation of
   * this object, `unruled` when it read or wrote a table the copy's role has
   * no rule for, `unavailable` for any other throw. The holder rolls back and
   * the tab sends the write to the object as a confirmed write.
   */
  | { local: false; reason: Exclude<NotLocalReason, "not-ready" | "history"> };

/** One object's device code provided to a copy by the application. */
export type CopyRunner<Caller> = {
  kind: string;
  /** `syncSchemaVersion` of its migrations and rules, or null while it has no rules (nothing is sent to copies). */
  schemaVersion: string | null;
  /** Drizzle-kit's migrations, which build a copy's tables. */
  migrations: CopyMigrations;
  /** Whether any table has a rule: without one no copy holds rows, so no answer is local. */
  synced: boolean;
  /** Runs a client query over the copy; local only when every table it read has a rule for the role and no history. */
  run(storage: CopyStorage, input: CopyRunInput<Caller>): CopyRunResult;
  /** The methods marked `instant`: a tab runs these in the copy first. */
  instant: readonly string[];
  /** Runs an instant mutation over the copy, in whatever transaction the caller opened; it never commits or rolls back itself. */
  write(storage: CopyStorage, input: CopyWriteInput<Caller>): CopyWriteResult;
};

/** A write as the copy runs it: the hub's pending write without the tab's bookkeeping. */
export type CopyWrite<Caller> = {
  /** The client-chosen mutation ID, the same on every run and every send. */
  id: string;
  method: string;
  args: Json;
  /** The device's clock (corrected by the socket's offset) when the person made it. */
  now: number;
  /** The offset `now` was corrected by: `now - clockOffset` is the device's own time. Left out before the socket's clock is known. */
  clockOffset?: number;
  caller: Caller | null;
  /** The object answered it (`mutResult`) at this version: confirmed once the copy reaches it. */
  answeredAt?: number;
};

/** What waits for a copy, in socket order. */
export type CopyInboxItem =
  | DeltaMessage
  | VisibleMessage
  /** What the object says the copy should hold: compared, never applied. */
  | CheckMessage
  /** The object refused a write (`error` with its ID). */
  | { t: "refused"; id: string; error: WireError }
  /** The object answered a write (`mutResult`); `version` absent from older builds. */
  | { t: "answered"; id: string; version: number | null };

export type WriteSettled = { id: string; ok: true } | { id: string; ok: false; error: WireError };
