import { CATCH_UP_WINDOW_MS } from "@rowtide/sync/core";
import { nextPruneDelay, PRUNE_INTERVAL_MS, pruneChanges } from "@rowtide/sync/cloudflare";
import { DurableObject } from "cloudflare:workers";

/** docs/setup.md: the pruning of an object that a host writes itself. The kit's object has its own. */
export class OwnObject extends DurableObject {
  // #region setup-alarm
  async alarm() {
    // A run that fails is tried again tomorrow: thrown, it would be retried a few times and then never.
    let delay: number | null = PRUNE_INTERVAL_MS;
    try {
      const { more } = pruneChanges(this.ctx.storage, Date.now(), CATCH_UP_WINDOW_MS);
      delay = nextPruneDelay(this.ctx.storage.sql, Date.now(), CATCH_UP_WINDOW_MS, more);
    } catch (error) {
      console.error("Pruning the change log failed", error instanceof Error ? error.message : "unknown error");
    }
    if (delay !== null) await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  // #endregion setup-alarm
}
