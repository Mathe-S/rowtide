import { syncSchemaVersion, type ReplicaMigrations } from "../core/index.js";
import type { AnyObject, ObjectDefinition } from "./object.js";

/** What a tab needs of a definition. A page loads this file at once, so it imports no Drizzle. */

/** Changes when the migrations or the rules change: a replica built for another version is replaced. */
export const schemaVersionOf = (definition: Pick<AnyObject, "migrations" | "sync">): string =>
  syncSchemaVersion(
    definition.migrations.journal.entries.map((entry) => entry.tag),
    (definition.sync as ObjectDefinition["sync"]).tables.values(),
  );

/** The names of the instant mutations. */
export const instantOf = (methods: AnyObject["methods"]): string[] =>
  Object.entries(methods as ObjectDefinition["methods"])
    .filter(([, method]) => method.type === "mutation" && method.instant)
    .map(([name]) => name)
    .sort();

/** What a tab opens a replica of an object with (`DeviceSync.open`). */
export type ObjectSpec = { kind: string; name: string; schemaVersion: string; migrations: ReplicaMigrations; instant: readonly string[] };

export const objectSpec = (definition: AnyObject, name: string): ObjectSpec => ({
  kind: definition.kind,
  name,
  schemaVersion: schemaVersionOf(definition),
  migrations: definition.migrations,
  instant: instantOf(definition.methods),
});
