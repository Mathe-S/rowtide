import type { DeviceCopyHandle, HubApp } from "@rowtide/sync/browser";
// #region writes-late
import { useLateOutcomes } from "@rowtide/sync/react";
// #endregion
import type { Caller } from "../../shared/tokens";

/** docs/writes.md: the host's limits for saved writes, in what it gives `SyncHub`. */
export function limits(rest: Omit<HubApp<Caller>, "savedWrites">): HubApp<Caller> {
  // #region writes-limits
  const app: HubApp<Caller> = {
    // #hide
    ...rest,
    // #endhide
    savedWrites: { maxAgeMs: 7 * 24 * 60 * 60_000, maxWaiting: 1_000 },
  maxWriteBytes: 512 * 1024,
  };
  // #endregion
  return app;
}

// #region writes-late
export function LateWrites({ handle }: { handle: DeviceCopyHandle | null }) {
  const { outcomes, clear } = useLateOutcomes(handle);
  if (outcomes.length === 0) return null;
  return (
    <section>
      {outcomes.map(({ id, method, madeAt, outcome, error }) => (
        <p key={id}>
          {method} from {new Date(madeAt).toLocaleString()} {outcome === "refused" ? `was refused: ${error?.code}.` : `was ${outcome === "expired" ? "too old" : "too large"} to send.`}
        </p>
      ))}
      <button type="button" onClick={() => clear()}>
        OK
      </button>
    </section>
  );
}
// #endregion
