import type { Json, WireError, WriteOutcome } from "../core/index.js";

/**
 * What became of the writes a tab made since its page loaded, for
 * diagnostics (`DeviceSync.inspect`). It is in the tab's memory alone and
 * kept short. An object that the page closes keeps its own, for a page that
 * comes back to it.
 */

/** How a write ended. `refused-here`: by the method's run on this device, so it was never sent. `cancelled`: the person took it back. */
export type WriteEnding = Exclude<WriteOutcome["outcome"], "kept"> | "refused-here" | "cancelled";

/** A write of this tab that ended without being confirmed. */
export type UnconfirmedWrite = {
  id: string;
  method: string;
  /** What it was called with; the start of its text when that is long. */
  args: Json;
  /** By this device's clock, as `endedAt` is. */
  madeAt: number;
  endedAt: number;
  ending: Exclude<WriteEnding, "confirmed">;
  error?: WireError;
  /** Whether the replica took it back. Null: it never showed there. */
  undone: boolean | null;
};

/** What became of this tab's writes to one object: how many ended each way, and the last of those that weren't confirmed, newest first. */
export type TabWrites = { counts: { readonly [ending in WriteEnding]?: number }; unconfirmed: readonly UnconfirmedWrite[] };

/** A write as the page made it. */
export type WriteMade = { method: string; args: Json; madeAt: number };

const MAX_UNCONFIRMED = 50;
const MAX_OBJECTS = 20;
const LONGEST = 1_000;
const NONE: TabWrites = { counts: {}, unconfirmed: [] };

export class WriteHistory {
  /** By object, the one written to last at the end. */
  readonly #objects = new Map<string, TabWrites>();

  of(object: string): TabWrites {
    return this.#objects.get(object) ?? NONE;
  }

  /** `shown`: the replica showed the write before it ended. */
  note(object: string, { id = crypto.randomUUID(), method, args, madeAt }: WriteMade & { id?: string }, end: WriteOutcome | { outcome: "refused-here"; error: WireError }, shown: boolean) {
    // Not over yet.
    if (end.outcome === "kept") return;
    const error = "error" in end ? end.error : undefined;
    const ending: WriteEnding = end.outcome === "refused" && error?.code === "cancelled" ? "cancelled" : end.outcome;
    let { counts, unconfirmed } = this.of(object);
    counts = { ...counts, [ending]: (counts[ending] ?? 0) + 1 };
    if (ending !== "confirmed") {
      const said = error && { error: error.data === undefined ? error : { ...error, data: short(error.data) } };
      const write = { id, method, args: short(args), madeAt, endedAt: Date.now(), ending, ...said, undone: shown ? ending !== "unknown" : null };
      unconfirmed = [write, ...unconfirmed].slice(0, MAX_UNCONFIRMED);
    }
    this.#objects.delete(object);
    this.#objects.set(object, { counts, unconfirmed });
    for (const oldest of this.#objects.keys()) if (this.#objects.size > MAX_OBJECTS) this.#objects.delete(oldest);
  }

  clear() {
    this.#objects.clear();
  }
}

/** A long value would be kept for nobody to read. */
function short(given: Json): Json {
  try {
    const text = JSON.stringify(given) ?? "";
    return text.length > LONGEST ? `${text.slice(0, LONGEST)}…` : given;
  } catch {
    return null;
  }
}
