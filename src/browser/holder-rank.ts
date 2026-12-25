import { isNewer } from "./object-link.js";

/** The schema version a tab's device code has of each kind, as far as it is known. */
export type DeviceCode = ReadonlyMap<string, string>;
/** The replica of an object that is in use: its kind, and the schema version it is of. */
export type ReplicaInUse = { kind: string; schemaVersion: string };

/**
 * How much there is for the replicas to gain from a device code among `codes`,
 * those of every tab that could hold them; only one can, and it opens the
 * replicas it has the version of. More first, then more:
 *
 * 1. How many versions of its kind are behind the newest replica it opens. So
 *    a deploy isn't held up by a tab of the build before that has more objects open.
 * 2. How many of the replicas it opens.
 *
 * It depends on nothing of who holds them now. So when they go only to a tab
 * that ranks above the holder, they can't go round in a circle.
 */
export function rankOf(code: DeviceCode, codes: readonly DeviceCode[], replicas: readonly ReplicaInUse[]): readonly [ahead: number, opens: number] {
  const opens = replicas.filter(({ kind, schemaVersion }) => code.get(kind) === schemaVersion);
  const behind = ({ kind, schemaVersion }: ReplicaInUse) => new Set(codes.map((other) => other.get(kind)).filter((version) => version !== undefined && isNewer(schemaVersion, version))).size;
  return [Math.max(0, ...opens.map(behind)), opens.length];
}

/** The tabs among `waiting` that the replicas should go to: those that rank highest, if that is above the holder. */
export function betterHolders<Tab extends { code: DeviceCode }>(holder: DeviceCode, waiting: readonly Tab[], replicas: readonly ReplicaInUse[]): Tab[] {
  const codes = [holder, ...waiting.map(({ code }) => code)];
  let best: Tab[] = [];
  let highest = rankOf(holder, codes, replicas);
  for (const tab of waiting) {
    const rank = rankOf(tab.code, codes, replicas);
    const above = rank[0] - highest[0] || rank[1] - highest[1];
    if (above > 0) [best, highest] = [[tab], rank];
    else if (above === 0 && best.length) best.push(tab);
  }
  return best;
}
