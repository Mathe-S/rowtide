/** The README's server code. Each region is shown in README.md; run `pnpm excerpts` after a change. */

// #region readme-visibility
import { compileVisibility, syncCallerOf, syncSchemaVersion } from "@rowtide/sync/core";
import { pruneChanges, raiseVersion, readSnapshot, reconcileTriggers, visibleIds, visibleRows, writesRuledTable } from "@rowtide/sync/cloudflare";
// #endregion

// #region readme-receipts
import { readReceipt, recordReceipt, SocketSync, writeTooOld } from "@rowtide/sync/cloudflare";
// #endregion
