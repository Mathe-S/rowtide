import type { Json, RowId } from "./protocol.js";

/**
 * A table's rows as a count and a hash, for a replica to compare with the
 * server's at the same version. The hash doesn't depend on the rows' order:
 * each row is hashed with its ID and values, and the hashes are added up. A
 * value counts as its text, as a column's affinity may turn a number into
 * one. It finds mistakes; it isn't made to withstand someone looking for two
 * tables with the same hash.
 */
export type TableChecksum = { count: number; hash: string };

export class Checksum {
  #count = 0;
  #high = 0;
  #low = 0;

  add(id: RowId, values: readonly unknown[]) {
    let high = 0xdeadbeef;
    let low = 0x41c6ce57;
    const mix = (code: number) => {
      high = Math.imul(high ^ code, 2654435761);
      low = Math.imul(low ^ code, 1597334677);
    };
    for (const value of [id, ...values]) {
      // A kind first, so null, "" and "null" differ, and a value never runs into the next.
      mix(value === null || value === undefined ? 0x10000 : 0x10001);
      const text = plain(value);
      for (let at = 0; at < text.length; at++) mix(text.charCodeAt(at));
    }
    high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
    low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
    this.#count++;
    this.#high = (this.#high + (high >>> 0)) >>> 0;
    this.#low = (this.#low + (low >>> 0)) >>> 0;
  }

  get value(): TableChecksum {
    return { count: this.#count, hash: this.#high.toString(16).padStart(8, "0") + this.#low.toString(16).padStart(8, "0") };
  }
}

/** What a value is once it went over the wire and into a column. */
function plain(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "bigint") return String(Number(value));
  // Lone surrogates (all the `u` flag leaves of them) become U+FFFD on their way into SQLite.
  return typeof value === "string" ? value.replace(/[\ud800-\udfff]/gu, "\ufffd") : String(value);
}

export function checksumOf(ids: readonly RowId[], rows: readonly (readonly Json[])[]): TableChecksum {
  const sum = new Checksum();
  ids.forEach((id, index) => sum.add(id, rows[index] ?? []));
  return sum.value;
}
