import type { ReplicaHandle, HubApp } from "@rowtide/sync/browser";
import type { MigrateWrite } from "@rowtide/sync/core";
// #region writes-late
import { useLateOutcomes } from "@rowtide/sync/react";
// #endregion
import type { Caller } from "@rowtide/sync/drizzle";

/** docs/writes.md: the host's limits for saved writes, in what it gives `SyncHub`. */
export function limits(rest: Omit<HubApp<Caller>, "savedWrites">): HubApp<Caller> {
  // #region writes-limits
  const app: HubApp<Caller> = {
    // #hide
    ...rest,
    // #endhide
    savedWrites: { maxAgeMs: 7 * 24 * 60 * 60_000, maxWaiting: 1_000 },
    maxWriteBytes: 512 * 1024,
    offlineMs: 7 * 24 * 60 * 60_000,
  };
  // #endregion
  return app;
}

// #region writes-late
export function LateWrites({ handle }: { handle: ReplicaHandle | null }) {
  const { outcomes, clear } = useLateOutcomes(handle);
  if (outcomes.length === 0) return null;
  return (
    <section>
      {outcomes.map(({ id, method, madeAt, outcome, error }) => (
        <p key={id}>
          {method} from {new Date(madeAt).toLocaleString()}{" "}
          {outcome === "refused" ? `was refused: ${error?.code}.` : outcome === "expired" ? "was too old to send." : "may not have been saved."}
        </p>
      ))}
      <button type="button" onClick={() => clear()}>
        OK
      </button>
    </section>
  );
}
// #endregion

/** docs/schema-and-migrations.md: what a write made with older code becomes. Part of the device code (`createReplicaRunner`). */
// #region migrate-write
export const migrateWrite: MigrateWrite = ({ method, args }, from) => {
  // The fourth migration came with `items.rename` taking `name` instead of `title`.
  if (method === "items.rename" && (from.migrations ?? 0) < 4) {
    const { id, title } = args as { id: string; title: string };
    return { method, args: { id, name: title } };
  }
  // Pins are gone: there is nothing to do any more.
  if (method === "items.pin") return null;
  return { method, args };
};
// #endregion

/** docs/writes.md: the list of what waits, and taking one back. */
// #region writes-pending
export async function undoLast(handle: ReplicaHandle): Promise<boolean> {
  const waiting = await handle.pendingWrites();
  const last = waiting.at(-1);
  // One that was sent may have run: undo that with a write of its own.
  return last !== undefined && !last.sent && (await handle.cancelWrite(last.id));
}
// #endregion
