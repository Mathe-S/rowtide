/**
 * The schema version of a server's replicas. A replica built under another
 * version is replaced by a snapshot, since no migrations run on a device.
 * It changes when the migrations change, when a rule changes which tables,
 * keys or columns a role is sent, which of those columns it masks or which
 * scopes send a table in parts, or when devices build replicas another way (`SYNC_REPLICA_FORMAT`).
 *
 * Pure string hashing, so the device code can compute it too.
 */

/**
 * How devices build replicas from snapshots and deltas. Raise it when a
 * replica built the old way holds wrong rows, so every device takes a fresh
 * snapshot once.
 *
 * 2: a withheld NOT NULL column in a UNIQUE index gets the row's ID, not a
 * shared filler.
 */
export const SYNC_REPLICA_FORMAT = 2;

/** What of a compiled rule the version covers. */
export type VersionedTable = {
  readonly name: string;
  readonly key: readonly string[];
  readonly roles: ReadonlyMap<string, { readonly columns: readonly string[]; readonly masked: ReadonlyMap<string, unknown> }>;
  readonly parts?: ReadonlyMap<string, unknown> | null;
};

/** `tags`: every migration's tag in the order they run, the platform's own included. */
export function syncSchemaVersion(tags: readonly string[], rules: Iterable<VersionedTable>): string {
  const tables = [...rules]
    .map((rule) => ({
      name: rule.name,
      key: rule.key,
      // Masked columns only when a role has some, so rules without masks keep their version.
      roles: [...rule.roles.entries()]
        .map(([role, { columns, masked }]) => (masked.size ? ([role, columns, [...masked.keys()].sort()] as const) : ([role, columns] as const)))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      // Likewise: a table no scope names keeps its version.
      ...(rule.parts?.size ? { parts: [...rule.parts.keys()].sort() } : {}),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return `${tags.length}.${fnv1a(JSON.stringify({ tags, tables, format: SYNC_REPLICA_FORMAT }))}`;
}

/** How many migrations a schema version covers, or null when it doesn't say. */
export function migrationsIn(schemaVersion: string): number | null {
  const count = /^(\d+)\./.exec(schemaVersion)?.[1];
  return count === undefined ? null : Number(count);
}

const ROLE_NAME = /^[\w-]{1,50}$/;

/**
 * The label of one replica: the schema version and the role it was built
 * for (`<schema version>:<role>`), since a role decides which tables and
 * columns it holds. A device sends it back in `sync`. A label that differs
 * from the caller's now gets a fresh snapshot. It only chooses what to
 * send: the role itself always comes from the server's own rows.
 */
export function syncReplicaSchema(schemaVersion: string, role: string): string {
  if (!ROLE_NAME.test(role)) throw new Error(`Role "${role}" can't label a replica`);
  return `${schemaVersion}:${role}`;
}

/** 64-bit FNV-1a over UTF-16 code units, as hex: stable, fast and dependency-free. */
function fnv1a(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}
