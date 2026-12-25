import type { DeviceObjectSpec, DroppedWrites, OpenedReplica, ReplicaHolder } from "@rowtide/sync/browser";

/** The low-level browser entry's types. Compiled by `pnpm check`, never run. */

type Caller = { userId: string };
declare const holder: ReplicaHolder<Caller>;
declare const object: DeviceObjectSpec;
const args = { person: "a", object, mode: "saved" as const };

// Without `ownCode` a holder always opens the replica, so its caller has nothing to tell apart.
export const opened: Promise<OpenedReplica<Caller>> = holder.open(args);

export async function own(): Promise<number | string> {
  const answer = await holder.open({ ...args, ownCode: true });
  // @ts-expect-error -- it may say whose code it has instead
  answer.id.toFixed();
  return "otherCode" in answer ? answer.otherCode : answer.id;
}

// Named without a caller, as before it had one.
export const forgotten = (dropped: DroppedWrites): readonly string[] => dropped.forget;
