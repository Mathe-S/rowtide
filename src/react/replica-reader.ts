import type { Json, ScopeRef } from "../core/index.js";
import type { ReplicaAnswer, ReplicaStatus, ReplicaHandle, InstantWrite, ScopeHandle } from "../browser/index.js";

/**
 * One object's replica as components and hooks read it: the tab's handle
 * (`ReplicaHandle`) with what a read needs to stay in step with answers
 * that came from the server.
 */
export type ReplicaReader = {
  /** The replica's instant mutations: a write of one runs in the replica first. */
  instant: readonly string[];
  /** Runs an instant mutation in the replica and sends it to the server; never rejects. */
  write(method: string, args: Json): Promise<InstantWrite>;
  /** Uses a part of the object's rows, of the tables it sends in parts, until released. */
  holdScope(ref: ScopeRef): ScopeHandle;
  /** Runs the query over the replica once; never rejects (trouble answers not local). */
  query(method: string, args: Json): Promise<ReplicaAnswer>;
  /** Runs the query, then again whenever a table it read changes, until stopped. */
  watch(method: string, args: Json, listener: (answer: ReplicaAnswer) => void): () => void;
  /**
   * Calls `listener` after each change the replica applies, with the tables
   * the server's commits wrote, or undefined when anything may have changed,
   * and the version the replica shows after it when it knows one.
   */
  onChange(listener: (changed: readonly string[] | undefined, version?: number) => void): () => void;
  /** Resolves once the replica shows `version` or later, stops syncing, or `timeoutMs` passed. */
  reached(version: number, timeoutMs?: number): Promise<void>;
  /**
   * What the replica has heard of so far: the newest version it showed or a
   * change named, and when (`performance.now()`) the last change without a
   * version came.
   */
  heard(): { version: number | null; unversionedAt: number | null };
  status(): ReplicaStatus;
  subscribe(listener: (status: ReplicaStatus) => void): () => void;
};

/** How long `reached` waits for a version before resolving anyway. */
export const REACHED_TIMEOUT_MS = 10_000;

/** What `useLateOutcomes` reads: a `ReplicaHandle` has it. */
export type LateOutcomeSource = Pick<ReplicaHandle, "lateOutcomes" | "onLateOutcomes" | "clearLateOutcomes">;

/** The replica behind `handle`, as components read it. */
export function replicaReader(handle: ReplicaHandle, options: { reachedTimeoutMs?: number } = {}): ReplicaReader {
  const reachedTimeoutMs = options.reachedTimeoutMs ?? REACHED_TIMEOUT_MS;
  // What the replica has heard of, kept from the start: a change comes before the status it moves.
  let heardVersion: number | null = null;
  let unversionedAt: number | null = null;
  handle.onChange((change) => {
    if (change.version === null || change.version === undefined) unversionedAt = performance.now();
    else heardVersion = Math.max(heardVersion ?? change.version, change.version);
  });
  return {
    instant: handle.instant,
    status: () => handle.status,
    subscribe: (listener) => handle.subscribe(listener),
    write: (method, args) => handle.write(method, args),
    holdScope: (ref) => handle.holdScope(ref),
    query: (method, args) => handle.query(method, args),
    watch: (method, args, listener) => handle.watch(method, args, listener),
    onChange: (listener) => handle.onChange((change) => listener(change.notice, change.version ?? undefined)),
    heard: () => {
      const shown = handle.status.version;
      const version = shown === null ? heardVersion : heardVersion === null ? shown : Math.max(shown, heardVersion);
      return { version, unversionedAt };
    },
    reached: (version, timeoutMs = reachedTimeoutMs) =>
      new Promise<void>((resolve) => {
        let done = false;
        let unsubscribe = () => {};
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubscribe();
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        const check = (status: ReplicaStatus) => {
          const syncing = status.phase === "current" || status.phase === "catching-up" || status.phase === "connecting" || status.phase === "retrying";
          if (!syncing || (status.version !== null && status.version >= version)) finish();
        };
        unsubscribe = handle.subscribe(check);
        check(handle.status);
      }),
  };
}
