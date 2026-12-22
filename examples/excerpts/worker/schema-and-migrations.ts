// #region version
import { syncSchemaVersion } from "@rowtide/sync/core";
// #endregion version
import { reconcileTriggers } from "@rowtide/sync/cloudflare";
import { workspaceDefinition as definition } from "../../workspace/definition";

/** Compiled for docs/schema-and-migrations.md. */

// #region version
const version = syncSchemaVersion(
  definition.migrations.journal.entries.map((entry) => entry.tag),
  definition.sync.tables.values(),
);
// #endregion version

export { version };

// #region revision
/** Any text; another one after each change of what a rule lets through. */
const rules = { ...definition.sync, revision: "members see shared documents only" };

export const start = (storage: DurableObjectStorage) => reconcileTriggers(storage, rules);
// #endregion revision
