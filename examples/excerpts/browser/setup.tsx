import type { DeviceSync } from "@rowtide/sync/browser";
import { useLeaveWarning, useSyncState } from "@rowtide/sync/react";

/** docs/setup.md's React excerpt that no example has. The rest of that guide's blocks are regions of the examples. */

export function LeaveWarning({ sync }: { sync: DeviceSync | null }) {
  // #region setup-leave-warning
  const state = useSyncState(sync);
  useLeaveWarning(state !== null && state.pendingWrites > 0 && !state.saved && state.lastTab);
  // #endregion setup-leave-warning
  return null;
}
