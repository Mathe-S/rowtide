// #region version
import { syncSchemaVersion } from "@rowtide/sync/core";
// #endregion version
import { workspaceDefinition as definition } from "../../workspace/definition";

/** Compiled for docs/schema-and-migrations.md. */

// #region version
const version = syncSchemaVersion(
  definition.migrations.journal.entries.map((entry) => entry.tag),
  definition.sync.tables.values(),
);
// #endregion version

export { version };
