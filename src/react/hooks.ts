import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Json } from "../core/index.js";
import type { CopyAnswer, CopyStatus, DeviceSync, DeviceSyncState, InstantWrite, LateOutcome } from "../browser/index.js";
import type { CopyReader, LateOutcomeSource } from "./copy-reader.js";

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
export function useCopyStatus(copy: Pick<CopyReader, "status" | "subscribe"> | null): CopyStatus | null {
  return useSyncExternalStore(copy ? (listener) => copy.subscribe(listener) : noStore, copy ? () => copy.status() : nothing, nothing);
}

/** A replica's answer with the query's result typed as `R`. */
export type TypedAnswer<R> =
  | Exclude<CopyAnswer, { value: Json }>
  | (Extract<CopyAnswer, { value: Json }> extends infer Value ? Omit<Value, "value"> & { value: R } : never);

/**
 * A query kept current from a replica. `answer` is null until the first
 * one, and again when the replica, method or arguments change: an answer
 * to another question is never shown. A local answer older than the one
 * shown, of the same opening of the replica, is dropped, so a screen never
 * steps back. An answer that isn't local (`local: false`) means: ask the
 * server.
 */
export function useCopyQuery<R = Json>(copy: Pick<CopyReader, "watch"> | null, method: string, args: Json): TypedAnswer<R> | null {
  const key = JSON.stringify(args);
  const [held, setHeld] = useState<{ copy: unknown; method: string; key: string; answer: TypedAnswer<R> } | null>(null);
  useEffect(() => {
    if (!copy) return;
    return copy.watch(method, JSON.parse(key) as Json, (answer) => {
      setHeld((previous) => {
        const same = previous !== null && previous.copy === copy && previous.method === method && previous.key === key;
        const shown = previous?.answer;
        if (same && shown?.local && answer.local && answer.version < shown.version && answer.opening === shown.opening) return previous;
        return { copy, method, key, answer: answer as TypedAnswer<R> };
      });
    });
  }, [copy, method, key]);
  return held !== null && held.copy === copy && held.method === method && held.key === key ? held.answer : null;
}

const NO_OUTCOMES: readonly LateOutcome[] = Object.freeze([]);
const noOutcomes = () => NO_OUTCOMES;

/**
 * Writes that ended without being applied while no tab waited for them: the
 * person closed the browser with them waiting, and the server later refused
 * them or they grew too old to send. Tell the person, then `clear`.
 */
export function useLateOutcomes(copy: LateOutcomeSource | null): { outcomes: readonly LateOutcome[]; clear(ids?: readonly string[]): void } {
  const outcomes = useSyncExternalStore(copy ? (listener) => copy.onLateOutcomes(listener) : noStore, copy ? () => copy.lateOutcomes : noOutcomes, noOutcomes);
  const clear = useCallback((ids?: readonly string[]) => copy?.clearLateOutcomes(ids), [copy]);
  return { outcomes, clear };
}

/**
 * Instant writes to a replica. `write` never rejects: without a replica it
 * answers `not-ready`, so the caller sends a confirmed write. `pending`
 * counts this component's writes the server hasn't settled.
 */
export function useCopyWrite(copy: Pick<CopyReader, "write"> | null): { write(method: string, args: Json): Promise<InstantWrite>; pending: number } {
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
      if (!copy) return { local: false, reason: "not-ready" };
      const result = await copy.write(method, args);
      if (result.local && "settled" in result && mounted.current) {
        setPending((count) => count + 1);
        void result.settled.finally(() => {
          if (mounted.current) setPending((count) => count - 1);
        });
      }
      return result;
    },
    [copy],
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
