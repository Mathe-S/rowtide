import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { scopeKey, scopeOf, type Json } from "../core/index.js";
import type { ReplicaAnswer, ReplicaStatus, DeviceSync, DeviceSyncState, InstantWrite, LateOutcome, ScopeState } from "../browser/index.js";
import type { ReplicaReader, LateOutcomeSource } from "./replica-reader.js";

/**
 * React bindings for a tab's sync client. Every hook takes `null` for "not
 * started" and answers null then, as it does while rendering on a server:
 * nothing here touches a browser global outside an effect, and every
 * subscription ends with the component.
 */

const noStore = () => () => {};
const nothing = () => null;

/** The client's state, or null before it starts and on the server. */
export function useSyncState(sync: Pick<DeviceSync, "state" | "subscribe"> | null): DeviceSyncState | null {
  return useSyncExternalStore(sync ? (listener) => sync.subscribe(listener) : noStore, sync ? () => sync.state : nothing, nothing);
}

/** Where a replica stands, or null without one and on the server. */
export function useReplicaStatus(replica: Pick<ReplicaReader, "status" | "subscribe"> | null): ReplicaStatus | null {
  return useSyncExternalStore(replica ? (listener) => replica.subscribe(listener) : noStore, replica ? () => replica.status() : nothing, nothing);
}

/** A replica's answer with the query's result typed as `R`. */
export type TypedAnswer<R> =
  | Exclude<ReplicaAnswer, { value: Json }>
  | (Extract<ReplicaAnswer, { value: Json }> extends infer Value ? Omit<Value, "value"> & { value: R } : never);

/**
 * A query kept current from a replica. `answer` is null until the first
 * one, and again when the replica, method or arguments change: an answer
 * to another question is never shown. A local answer older than the one
 * shown, of the same opening of the replica, is dropped, so a screen never
 * steps back. An answer that isn't
 * local (`local: false`) means: ask the server.
 */
export function useReplicaQuery<R = Json>(replica: Pick<ReplicaReader, "watch"> | null, method: string, args: Json): TypedAnswer<R> | null {
  const key = JSON.stringify(args);
  const [held, setHeld] = useState<{ replica: unknown; method: string; key: string; answer: TypedAnswer<R> } | null>(null);
  useEffect(() => {
    if (!replica) return;
    return replica.watch(method, JSON.parse(key) as Json, (answer) => {
      setHeld((previous) => {
        const same = previous !== null && previous.replica === replica && previous.method === method && previous.key === key;
        const shown = previous?.answer;
        if (same && shown?.local && answer.local && answer.version < shown.version && answer.point?.opening === shown.point?.opening) return previous;
        return { replica, method, key, answer: answer as TypedAnswer<R> };
      });
    });
  }, [replica, method, key]);
  return held !== null && held.replica === replica && held.method === method && held.key === key ? held.answer : null;
}

const LOADING: ScopeState = Object.freeze({ ready: false, refused: null });

/**
 * Uses a part of the object's rows while the component is there, for the
 * tables the object sends in parts: the device fetches it unless it holds it
 * already, and keeps it for a while after (`HubApp.scopeMs`). A query that
 * needs it is asked of the server until it is `ready`. `refused` says why
 * the object doesn't give it. For "the last 90 days", pass the day itself,
 * the same one all day: a part is named by its arguments.
 */
export function useScope(replica: Pick<ReplicaReader, "holdScope"> | null, name: string, args: Json = null): ScopeState {
  const key = scopeKey({ scope: name, args });
  const [held, setHeld] = useState<{ replica: unknown; key: string; state: ScopeState } | null>(null);
  useEffect(() => {
    if (!replica) return;
    const part = replica.holdScope(scopeOf(key));
    const show = (state: ScopeState) => setHeld({ replica, key, state });
    show(part.state);
    const stop = part.subscribe(show);
    return () => {
      stop();
      part.release();
    };
  }, [replica, key]);
  return held !== null && held.replica === replica && held.key === key ? held.state : LOADING;
}

const NO_OUTCOMES: readonly LateOutcome[] = Object.freeze([]);
const noOutcomes = () => NO_OUTCOMES;

/**
 * Writes that ended without being confirmed while no tab waited for them: the
 * person closed the browser with them waiting, and the server later refused
 * them or they couldn't be sent any more. Tell the person, then `clear`.
 */
export function useLateOutcomes(replica: LateOutcomeSource | null): { outcomes: readonly LateOutcome[]; clear(ids?: readonly string[]): void } {
  const outcomes = useSyncExternalStore(replica ? (listener) => replica.onLateOutcomes(listener) : noStore, replica ? () => replica.lateOutcomes : noOutcomes, noOutcomes);
  const clear = useCallback((ids?: readonly string[]) => replica?.clearLateOutcomes(ids), [replica]);
  return { outcomes, clear };
}

/**
 * Instant writes to a replica. `write` never rejects: without a replica it
 * answers `not-ready`, so the caller sends a confirmed write. `pending`
 * counts this component's writes that haven't ended (`WriteOutcome`).
 */
export function useReplicaWrite(replica: Pick<ReplicaReader, "write"> | null): { write(method: string, args: Json): Promise<InstantWrite>; pending: number } {
  const [pending, setPending] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const write = useCallback(
    async (method: string, args: Json): Promise<InstantWrite> => {
      if (!replica) return { local: false, reason: "not-ready" };
      const result = await replica.write(method, args);
      if (result.local && "settled" in result && mounted.current) {
        setPending((count) => count + 1);
        void result.settled.finally(() => {
          if (mounted.current) setPending((count) => count - 1);
        });
      }
      return result;
    },
    [replica],
  );
  return { write, pending };
}

/**
 * True once `state` has stayed the same non-null value for `ms`; false
 * again when it changes. For a state that should only last a moment, such
 * as a tab waiting for a holder: past it, read from the server.
 */
export function useHeldTooLong(state: string | null, ms: number): boolean {
  const [tooLong, setTooLong] = useState(false);
  useEffect(() => {
    if (state === null) return;
    const timer = setTimeout(() => setTooLong(true), ms);
    return () => {
      clearTimeout(timer);
      setTooLong(false);
    };
  }, [state, ms]);
  return tooLong;
}

/** While `on`, the browser asks before the tab is left (writes still wait for the server). */
export function useLeaveWarning(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [on]);
}
