/** SQLite expression shared by change tracking and the replica. The prefix is trusted SQL supplied by the adapter. */
export function rowIdSql(key: readonly string[], prefix = ""): string {
  if (key.length === 0) throw new Error("A row ID needs a key");
  const parts = key.map((column) => prefix + '"' + column.replaceAll('"', '""') + '"');
  return key.length === 1 ? `CAST(${parts[0]} AS TEXT)` : `json_array(${parts.join(", ")})`;
}
