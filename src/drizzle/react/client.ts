import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReplicaHandle, ReplicaPhase, ScopeState } from "../../browser/index.js";
import type { Json, WireError, WriteOutcome } from "../../core/index.js";
import { replicaReader, useReplicaQuery, useReplicaStatus, useScope as useReplicaScope, useSyncState, type ReplicaReader } from "../../react/index.js";
import { onWake } from "../browser/wake.js";
import type { AnyObject } from "../object.js";
import { objectSpec } from "../spec.js";
import { createSync, type Session, type Sync, type SyncOptions } from "./sync.js";

/**
 * React for a described object: its replica, its queries and its writes,
 * typed from the methods in `defineObject`.
 *
 * ```tsx
 * const { SyncProvider, useReplica, useQuery, useWrite } = createClient(board, { app: "board", getToken, workers });
 *
 * function Notes() {
 *   const board = useReplica("team");
 *   const notes = useQuery(board, "list");
 *   const write = useWrite(board);
 *   …write("add", { id: crypto.randomUUID(), body: "milk" })
 * }
 * ```
 *
 * An application with several kinds of object makes one `createSync` and
 * gives it to a client for each kind.
 */

type MethodType = { type: "query" | "mutation"; "~types"?: { args: unknown; value: unknown } };
type TypesOf<M> = M extends { "~types"?: infer T } ? NonNullable<T> : { args: Json; value: Json };
type ArgsIn<M> = TypesOf<M> extends { args: infer A } ? A : Json;
type ValueOf<M> = TypesOf<M> extends { value: infer V } ? V : Json;
/** A method without arguments is called without; one whose arguments may all be left out, either way. */
type Rest<A, More extends unknown[] = []> = [A] extends [undefined | void] ? [args?: undefined, ...More] : Record<never, never> extends A ? [args?: A, ...More] : [args: A, ...More];
type NamesOf<M, T extends MethodType["type"]> = { [K in keyof M]: M[K] extends { type: T } ? K : never }[keyof M] & string;

/** One object as a component uses it. `reader` and `handle` are null until its replica is open. */
export type LiveReplica = {
  readonly name: string;
  readonly reader: ReplicaReader | null;
  readonly handle: ReplicaHandle | null;
  /** Opens it anew: one that was refused stays stopped, so call this once the person was given access. */
  reopen(): void;
  /** @internal No replica will come: read from the server. */
  readonly serverOnly: boolean;
  /** @internal Whose it is. */
  readonly session: Session | null;
};

/** A query's latest answer. `value` and `error` are both empty until there is one. While another is on its way, or can't be had (`unavailable`), `value` stays the last one. */
export type LiveAnswer<V> = { value: V | undefined; error: WireError | null; from: "replica" | "server" | null };

export type WriteEnd<V> =
  /**
   * The server has it. `instant`: it showed in the replica first. `kept`: this
   * page stops first; the write is saved on the device, and a later page sends
   * it, which the server may still refuse (`useLateOutcomes`).
   */
  | { ok: true; value: V; instant: boolean; kept?: true }
  /** It was refused, or couldn't be sent. `undone`: the replica showed it, and has taken it back. */
  | { ok: false; error: WireError; undone: boolean };

export type SyncStatus = {
  phase: ReplicaPhase;
  /** The version the replica shows, or null before its first rows. */
  version: number | null;
  /** This person's writes that wait for the server. */
  waiting: number;
  /** The connection has been down too long: new writes aren't kept. */
  lost: boolean;
  /** Whether the replica and its waiting writes outlive the browser. */
  saved: boolean;
  /** Whether this tab holds the replicas for all of the application's tabs. */
  holding: boolean;
};

export type Client<M> = Pick<Sync, "SyncProvider" | "signOut" | "useSync"> & {
  /** Opens the object's replica while the component is mounted. */
  useReplica(name: string): LiveReplica;
  /**
   * A query kept current. It reads the replica when the replica can answer.
   * When it can't (not ready yet, or the query reads something this device
   * isn't sent), it asks the server, and again after a change to a table the
   * method read, after a write of this page, and when the tab is looked at
   * again; every 15 seconds too while nothing tells it of changes.
   */
  useQuery<K extends NamesOf<M, "query">>(replica: LiveReplica, method: K, ...args: Rest<ArgsIn<M[K]>>): LiveAnswer<ValueOf<M[K]>>;
  /**
   * Writes. An instant mutation runs in the replica at once; the promise
   * resolves when the server confirmed or refused it. Any other resolves once
   * the server ran it and the replica shows it. It never rejects. `onShown`
   * runs as soon as the write shows here, and `onEnd`, for a page that says
   * what became of every write in one place, with each one's end.
   */
  useWrite(
    replica: LiveReplica,
    onEnd?: (end: WriteEnd<Json>) => void,
  ): <K extends NamesOf<M, "mutation">>(method: K, ...args: Rest<ArgsIn<M[K]>, [options?: { onShown?(): void }]>) => Promise<WriteEnd<ValueOf<M[K]>>>;
  /** Uses one part of the object's rows while the component is mounted, for tables sent in parts (`scopes`). */
  useScope(replica: LiveReplica, name: string, args?: Json): ScopeState;
  /** Where the replica stands, for a line on the page. */
  useStatus(replica: LiveReplica): SyncStatus;
};

type Answer = { ok: true; value: Json; version: number; tables?: string[] } | { ok: false; error: WireError };

const UNAVAILABLE: WireError = { code: "unavailable" };
const SIGNED_OUT: WireError = { code: "unauthenticated" };
const MAYBE_SAVED: WireError = { code: "unavailable", data: "That may not have been saved. Look before you do it again." };
/** A replica that is still opening is given this long before the server is asked in its place. */
const OPENING_MS = 1_000;
const RETRY_MS = 1_000;
/** A request without an answer for this long gets none: one that hangs would keep a query from being asked again. */
const ANSWER_WITHIN_MS = 30_000;
/** How often the server is asked again while no hub tells of others' changes. */
const UNTOLD_MS = 15_000;

/** The hooks for one kind of object. Give the object, or a function that loads it to keep it out of the page's first load. */
export function createClient<D extends AnyObject>(object: D | (() => Promise<D>), options: SyncOptions | Sync): Client<D["methods"]> {
  const sync = "SyncProvider" in options ? options : createSync(options);
  let loaded: Promise<D> | null = null;
  const load = (): Promise<D> => {
    if (typeof object !== "function") return (loaded ??= Promise.resolve(object));
    loaded ??= object().catch((error: unknown) => {
      loaded = null; // Tried again by the next one to need it.
      throw error;
    });
    return loaded;
  };

  /** Queries that the server answers, by object: a confirmed write asks them again, for a page that no hub tells of changes. */
  const askedAgain = new Set<(name: string) => void>();

  /**
   * One query or confirmed mutation over HTTP, as the person it was started
   * for, and as no one after them. A token that ran out is renewed once. A
   * mutation whose answer was lost is sent once more under the same ID, so it
   * still runs once. What is said of it then: that it was refused only when the
   * object looked for its first run and found none (`ran`), else that it may
   * have been saved.
   */
  async function callServer(session: Session | null, name: string, method: string, args: Json, mutationId?: string): Promise<Answer> {
    let force = false;
    /** An earlier try got no answer: it may have run. */
    let unanswered = false;
    const refused = (error: WireError): Answer => ({ ok: false, error: unanswered ? MAYBE_SAVED : error });
    for (;;) {
      let sent = false;
      try {
        const [{ kind }, token] = await Promise.all([load(), session?.token({ force }) ?? null]);
        // Asked again: the session may have ended while the object's code loaded.
        if (!token || session?.ended) return refused(SIGNED_OUT);
        sent = true;
        const response = await fetch(`/live/${kind}/${encodeURIComponent(name)}/call`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ method, args, mutationId }),
          signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
        });
        const body = (await response.json()) as Answer | { error: WireError; ran?: false };
        if (!("error" in body)) return body;
        if (body.error.code === "token_expired" && !force) {
          force = true;
          continue;
        }
        return "ran" in body && body.ran === false ? { ok: false, error: body.error } : refused(body.error);
      } catch {
        if (!mutationId || !sent || unanswered) return refused(UNAVAILABLE);
        unanswered = true;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  function useReplica(name: string): LiveReplica {
    const { sync: running, failed, session } = sync.useRunning();
    const [attempt, setAttempt] = useState(0);
    const [opened, setOpened] = useState<{ name: string; handle: ReplicaHandle; reader: ReplicaReader } | null>(null);
    const [missing, setMissing] = useState(false);
    useEffect(() => {
      if (!running) return;
      let closed = false;
      let handle: ReplicaHandle | null = null;
      setMissing(false);
      load().then(
        (definition) => {
          if (closed) return;
          handle = running.open(objectSpec(definition, name));
          setOpened({ name, handle, reader: replicaReader(handle) });
        },
        () => {
          if (!closed) setMissing(true);
        },
      );
      return () => {
        closed = true;
        setOpened(null);
        handle?.close();
      };
    }, [running, name, attempt]);
    const reopen = useCallback(() => setAttempt((count) => count + 1), []);
    const current = opened?.name === name ? opened : null;
    return useMemo(
      () => ({ name, handle: current?.handle ?? null, reader: current?.reader ?? null, reopen, serverOnly: failed || missing, session }),
      [name, current, reopen, failed, missing, session],
    );
  }

  function useQuery(replica: LiveReplica, method: string, given?: Json): LiveAnswer<Json> {
    const { name, reader, serverOnly, session } = replica;
    const args = given ?? null;
    const answer = useReplicaQuery<Json>(reader, method, args);
    const argsKey = JSON.stringify(args);
    const key = `${name} ${method} ${argsKey}`;
    const [server, setServer] = useState<{ key: string; session: Session | null; answer: Answer } | null>(null);
    const askServer = answer !== null ? !answer.local : serverOnly;
    const opening = answer !== null && !answer.local && answer.reason === "not-ready";
    /** Nobody tells this page what others change: there is no hub, its connection is down, or the replica isn't open. */
    const untold = answer === null ? serverOnly : opening || (!answer.local && answer.reason === "unavailable");
    /** The last value shown, of this question to this replica in this session. */
    const last = useRef<{ key: string; reader: ReplicaReader | null; session: Session | null; shown: LiveAnswer<Json> } | null>(null);
    useEffect(() => {
      // What the server said before the replica took over is old by the next time.
      if (!askServer) return setServer(null);
      let asking = false;
      let again = false;
      let stopped = false;
      /** What the latest answer was read from; null when it isn't known. */
      let tables: ReadonlySet<string> | null = null;
      const ask = () => {
        if (stopped) return;
        // One question at a time: what changes meanwhile is asked once, after it.
        if (asking) return void (again = true);
        asking = true;
        void callServer(session, name, method, JSON.parse(argsKey) as Json).then((result) => {
          asking = false;
          if (stopped) return;
          tables = result.ok && result.tables ? new Set(result.tables) : null;
          setServer({ key, session, answer: result });
          if (!again) return;
          again = false;
          ask();
        });
      };
      const wrote = (written: string) => written === name && ask();
      const timer = setTimeout(ask, opening ? OPENING_MS : 0);
      const stops = [reader?.onChange((changed) => (!tables || !changed || changed.some((table) => tables!.has(table))) && ask()), onWake(ask), () => clearTimeout(timer)];
      if (untold) {
        const again = setInterval(() => document.visibilityState === "visible" && ask(), UNTOLD_MS);
        stops.push(() => clearInterval(again));
      }
      askedAgain.add(wrote);
      return () => {
        stopped = true;
        askedAgain.delete(wrote);
        for (const stop of stops) stop?.();
      };
    }, [askServer, opening, untold, reader, session, name, method, argsKey, key]);
    const shown = useMemo((): LiveAnswer<Json> => {
      const before = last.current?.key === key && last.current.reader === reader && last.current.session === session ? last.current.shown : null;
      if (answer?.local) return "error" in answer ? { value: undefined, error: answer.error, from: "replica" } : { value: answer.value, error: null, from: "replica" };
      if (askServer && server?.key === key && server.session === session) {
        if (server.answer.ok) return { value: server.answer.value, error: null, from: "server" };
        const { error } = server.answer;
        return { value: error.code === "unavailable" ? before?.value : undefined, error, from: "server" };
      }
      return before ?? { value: undefined, error: null, from: null };
    }, [answer, askServer, server, key, reader, session]);
    useEffect(() => {
      if (shown.error === null && shown.value !== undefined) last.current = { key, reader, session, shown };
      else if (shown.error && shown.error.code !== "unavailable") last.current = null;
    }, [shown, key, reader, session]);
    return shown;
  }

  async function write({ name, reader, handle, session: its }: LiveReplica, method: string, args: Json, onShown?: () => void): Promise<WriteEnd<Json>> {
    // Whoever is signed in once the replica has answered may be someone else.
    const session = its ?? sync.session();
    const madeAt = Date.now();
    const result = reader ? await reader.write(method, args) : ({ local: false, reason: "not-ready" } as const);
    if (result.local) {
      if ("error" in result) return { ok: false, error: result.error, undone: false };
      onShown?.();
      const end = await result.settled;
      // `kept`: this page goes, the write stays on the device, and a later page sends it.
      if (end.outcome === "confirmed" || end.outcome === "kept") return { ok: true, value: result.value, instant: true, ...(end.outcome === "kept" ? { kept: true } : {}) };
      if (end.outcome === "unknown") return { ok: false, error: MAYBE_SAVED, undone: false };
      return { ok: false, error: end.outcome === "refused" ? end.error : { code: "conflict", data: "That was made too long ago to save." }, undone: true };
    }
    /** The replica's side doesn't see how these end, which the inspector shows. */
    const ended = (end: WriteOutcome) => handle?.noteWrite({ method, args, madeAt }, end);
    const failed = (error: WireError): WriteEnd<Json> => {
      ended({ outcome: error === MAYBE_SAVED ? "unknown" : "refused", error });
      return { ok: false, error, undone: false };
    };
    // Past the limits for waiting writes: the connection has been down too long.
    if (result.reason === "lost") return failed(UNAVAILABLE);
    // The replica was asked and its sync stopped before it answered: its hub may have sent the write.
    if (session?.ended && result.reason === "unavailable") return failed(MAYBE_SAVED);
    const answer = await callServer(session, name, method, args, crypto.randomUUID());
    if (!answer.ok) return failed(answer.error);
    ended({ outcome: "confirmed" });
    await reader?.reached(answer.version);
    for (const again of askedAgain) again(name);
    onShown?.();
    return { ok: true, value: answer.value, instant: false };
  }

  function useWrite(replica: LiveReplica, onEnd?: (end: WriteEnd<Json>) => void) {
    const latest = useRef(onEnd);
    useEffect(() => {
      latest.current = onEnd;
    });
    return useCallback(
      async (method: string, args?: Json, options?: { onShown?(): void }) => {
        const end = await write(replica, method, args ?? null, options?.onShown);
        latest.current?.(end);
        return end;
      },
      [replica],
    );
  }

  function useStatus({ reader }: LiveReplica): SyncStatus {
    const state = useSyncState(sync.useSync());
    const status = useReplicaStatus(reader);
    return {
      phase: status?.phase ?? "waiting",
      version: status?.version ?? null,
      waiting: state?.pendingWrites ?? 0,
      lost: state?.lost ?? false,
      saved: state?.saved ?? false,
      holding: state?.holding ?? false,
    };
  }

  const hooks = { useReplica, useQuery, useWrite, useStatus, useScope: (replica: LiveReplica, name: string, args: Json = null) => useReplicaScope(replica.reader, name, args) };
  return { SyncProvider: sync.SyncProvider, signOut: sync.signOut, useSync: sync.useSync, ...hooks } as unknown as Client<D["methods"]>;
}
