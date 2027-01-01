import type { Database } from "@sqlite.org/sqlite-wasm";
import type { ReplicaWrite, Json, WireError } from "../core/index.js";

/**
 * The instant writes waiting for the object, saved in the replica itself, so
 * they outlive the browser. The undo log (`undo-log.ts`) keeps how to take a
 * write back; this keeps the write, to run and send it again.
 *
 * - `_pending (seq, id, method, args, made_at, caller, clock_offset,
 *   schema_version, life, sent)`: one
 *   row per waiting write, in the order they were made. `made_at` is the
 *   write's `now`, and `clock_offset` what the device's clock was corrected
 *   by to get it (null before the object's clock was known). `schema_version` and `life` are
 *   those of the replica the write was made in: it keeps them in a replica
 *   built again for other code, and is sent with its life, so that an object
 *   that started over since refuses it. `sent` is 0 while the write surely
 *   hasn't gone out: it is raised before the first send, so a write that may
 *   have run is never taken for one that hasn't. A row is written in the transaction
 *   that runs the write and deleted in the one that settles it, so the rows
 *   a write changed, its undo entries and the write itself commit together.
 * - `_pending_ended (id, method, made_at, ended_at, outcome, error)`: writes
 *   that ended without being confirmed (`LateOutcome`). A tab that hears of its write's end clears its row;
 *   what is left is shown to the person on a later visit (`LateOutcome`).
 *
 * Both names start with `_`: they are never synced, never part of a
 * snapshot and never emptied by a reset.
 */

/** A write that ended without being confirmed while no tab waited for it. */
export type LateOutcome = {
  id: string;
  method: string;
  /** When the person made it. */
  madeAt: number;
  endedAt: number;
  /** As in `WriteOutcome`. `unknown`: given up when the replica opened, though an earlier visit had sent it. */
  outcome: "refused" | "expired" | "unknown";
  error?: WireError;
};

/** The bytes of a write's message to the object, less its `life`, which a write has only once it was made. */
export function sizeOfWrite({ id, method, args, now }: Pick<ReplicaWrite<unknown>, "id" | "method" | "args" | "now">): number {
  return new TextEncoder().encode(JSON.stringify({ t: "mut", id, method, args, now })).byteLength;
}

/** How many ended writes a replica keeps; the oldest go first. */
export const MAX_ENDED_WRITES = 200;

export function installSavedWrites(db: Database) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS _pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, method TEXT NOT NULL, args TEXT NOT NULL, made_at INTEGER NOT NULL, caller TEXT NOT NULL, clock_offset INTEGER, schema_version TEXT, life TEXT, sent INTEGER)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS _pending_ended (id TEXT PRIMARY KEY NOT NULL, method TEXT NOT NULL, made_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, outcome TEXT NOT NULL, error TEXT)",
  );
}

/** Adds to a `_pending` of an earlier layout the columns it lacks; the writes in it were made for `schemaVersion`. */
export function addWriteColumns(db: Database, schemaVersion: string) {
  const held = new Set(db.selectValues("SELECT name FROM pragma_table_info('_pending')"));
  for (const [name, type] of [
    ["clock_offset", "INTEGER"],
    ["schema_version", "TEXT"],
    ["life", "TEXT"],
    ["sent", "INTEGER"],
  ] as const)
    if (!held.has(name)) db.exec(`ALTER TABLE _pending ADD COLUMN ${name} ${type}`);
  db.exec({ sql: "UPDATE _pending SET schema_version = ? WHERE schema_version IS NULL", bind: [schemaVersion] });
}

type PendingRow = [
  id: string,
  method: string,
  args: string,
  madeAt: number | bigint,
  caller: string,
  clockOffset: number | bigint | null,
  schemaVersion: string | null,
  life: string | null,
  sent: number | null,
];
type EndedRow = [id: string, method: string, madeAt: number | bigint, endedAt: number | bigint, outcome: string, error: string | null];

const parse = <T>(text: string | null, fallback: T): T => {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const columnsOf = (db: Database, table: string) => new Set(db.selectValues("SELECT name FROM pragma_table_info(?)", [table]) as string[]);

/**
 * The saved writes of a database, in order: also for a store that carries
 * them into a replica it builds again, from any layout that has them.
 * `madeFor`: the schema version of those that don't say theirs.
 */
export function readSavedWrites<Caller>(db: Database, madeFor: string | null = null): ReplicaWrite<Caller>[] {
  const held = columnsOf(db, "_pending");
  if (!held.size) return [];
  const later = ["clock_offset", "schema_version", "life", "sent"].map((name) => (held.has(name) ? name : "NULL"));
  const rows = db.selectArrays(`SELECT id, method, args, made_at, caller, ${later.join(", ")} FROM _pending ORDER BY seq`) as PendingRow[];
  return rows.map(([id, method, args, madeAt, caller, clockOffset, schemaVersion, life, sent]) => ({
    id,
    method,
    args: parse<Json>(args, null),
    now: Number(madeAt),
    ...(clockOffset === null ? {} : { clockOffset: Number(clockOffset) }),
    ...((schemaVersion ?? madeFor) === null ? {} : { schemaVersion: schemaVersion ?? madeFor! }),
    ...(life === null ? {} : { life }),
    ...(sent === null ? {} : { sent: Number(sent) !== 0 }),
    caller: parse<Caller | null>(caller, null),
  }));
}

/** Whether a replica has something that is nowhere else: a write that waits, or one whose end no one has heard of. */
export function holdsWrites(db: Database): boolean {
  return ["_pending", "_pending_ended"].some((table) => columnsOf(db, table).size > 0 && db.selectValue(`SELECT EXISTS (SELECT 1 FROM ${table})`) === 1);
}

export function readEndedWrites(db: Database): LateOutcome[] {
  if (!columnsOf(db, "_pending_ended").size) return [];
  const rows = db.selectArrays("SELECT id, method, made_at, ended_at, outcome, error FROM _pending_ended ORDER BY ended_at, rowid") as EndedRow[];
  return rows.map(([id, method, madeAt, endedAt, outcome, error]) => {
    // Earlier builds wrote `too-large`, and didn't know whether the write had been sent.
    const tooLarge = outcome === "too-large";
    const late: LateOutcome = {
      id,
      method,
      madeAt: Number(madeAt),
      endedAt: Number(endedAt),
      outcome: tooLarge ? "unknown" : outcome === "expired" || outcome === "unknown" ? outcome : "refused",
    };
    const parsed = tooLarge ? { code: "too_large" as const } : parse<WireError | null>(error, null);
    return parsed ? { ...late, error: parsed } : late;
  });
}

export class SavedWrites {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** In the order they were made. */
  all<Caller>(): ReplicaWrite<Caller>[] {
    return readSavedWrites<Caller>(this.#db);
  }

  /** Saves a write at the end of the list; one already saved keeps its place. */
  add<Caller>(write: ReplicaWrite<Caller>) {
    this.#db.exec({
      sql: "INSERT OR IGNORE INTO _pending (id, method, args, made_at, caller, clock_offset, schema_version, life, sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      bind: [
        write.id,
        write.method,
        JSON.stringify(write.args ?? null),
        write.now,
        JSON.stringify(write.caller ?? null),
        write.clockOffset ?? null,
        write.schemaVersion ?? null,
        write.life ?? null,
        write.sent === undefined ? null : Number(write.sent),
      ],
    });
  }

  remove(ids: readonly string[]) {
    if (ids.length === 0) return;
    this.#db.exec({ sql: "DELETE FROM _pending WHERE id IN (SELECT value FROM json_each(?))", bind: [JSON.stringify(ids)] });
  }

  /** These are about to go out: from here on they may have run. */
  markSent(ids: readonly string[]) {
    this.#db.exec({ sql: "UPDATE _pending SET sent = 1 WHERE id IN (SELECT value FROM json_each(?))", bind: [JSON.stringify(ids)] });
  }

  /** Makes the saved list exactly `writes`, in that order. */
  replace<Caller>(writes: readonly ReplicaWrite<Caller>[]) {
    this.#db.exec("DELETE FROM _pending");
    for (const write of writes) this.add(write);
  }

  /** Records a write that ended without being confirmed, and keeps the list short. */
  end(outcome: LateOutcome) {
    this.#db.exec({
      sql: "INSERT OR REPLACE INTO _pending_ended (id, method, made_at, ended_at, outcome, error) VALUES (?, ?, ?, ?, ?, ?)",
      bind: [outcome.id, outcome.method, outcome.madeAt, outcome.endedAt, outcome.outcome, outcome.error ? JSON.stringify(outcome.error) : null],
    });
    this.#db.exec({
      sql: "DELETE FROM _pending_ended WHERE id IN (SELECT id FROM _pending_ended ORDER BY ended_at DESC, rowid DESC LIMIT -1 OFFSET ?)",
      bind: [MAX_ENDED_WRITES],
    });
  }

  ended(): LateOutcome[] {
    return readEndedWrites(this.#db);
  }

  clearEnded(ids: readonly string[]) {
    if (ids.length === 0) return;
    this.#db.exec({ sql: "DELETE FROM _pending_ended WHERE id IN (SELECT value FROM json_each(?))", bind: [JSON.stringify(ids)] });
  }
}
