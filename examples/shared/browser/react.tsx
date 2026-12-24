import { deviceCode, type DeviceCodeLoaders, type DeviceCopyHandle, type DeviceSync } from "@rowtide/sync/browser";
import type { Json, WireError } from "@rowtide/sync/core";
import { copyReader, useCopyQuery, type CopyReader } from "@rowtide/sync/react";
import { useEffect, useMemo, useState } from "react";
import type { Caller } from "../tokens";
import type { AppNames } from "./names";
import type { Session } from "./session";
import type { Workers } from "./tab";

/**
 * React helpers the two examples share: starting sync for the signed-in
 * person, opening an object's replica, a query that falls back to the
 * server while the replica can't answer, and a write that is instant when
 * it can be and confirmed otherwise.
 */

export type SyncApp<Kind extends string> = { names: AppNames; workers: Workers; loaders: DeviceCodeLoaders<Kind, Caller>; session: Session };
export type ObjectRef<Kind extends string = string> = { kind: Kind; name: string };

/** The sync each application runs in this tab, for `signOut`. */
const running = new WeakMap<object, DeviceSync>();

// #region setup-worker-name
/** The schema version of each kind's device code, as one text: another when any of them changes. */
async function schemasOf<Kind extends string>(loaders: DeviceCodeLoaders<Kind, Caller>): Promise<string> {
  const code = deviceCode<Kind, Caller>(loaders);
  const runners = await Promise.all(code.kinds.map((kind) => code.load(kind)));
  return runners.map((runner) => runner.schemaVersion ?? "none").join("+");
}
// #endregion setup-worker-name

/** Starts sync for `person` after the page is up. The sync code arrives by dynamic import, beside the device code. */
export function useSync<Kind extends string>(app: SyncApp<Kind>, person: string | null): DeviceSync | null {
  const [sync, setSync] = useState<DeviceSync | null>(null);
  // #region setup-use-sync
  useEffect(() => {
    if (!person) return;
    let stopped = false;
    let started: DeviceSync | null = null;
    void Promise.all([import("./tab"), schemasOf(app.loaders)]).then(([{ startSync }, schemas]) => {
      if (stopped) return;
      started = startSync(app.names, app.workers, schemas, app.session, person, (object, message) => console.error(`Replica ${object.split("/")[0]}: ${message}`));
      running.set(app, started); // for signOut
      setSync(started);
    });
    return () => {
      stopped = true;
      running.delete(app);
      setSync(null);
      void started?.stop();
    };
  }, [app, person]);
  // #endregion setup-use-sync
  return sync;
}

/**
 * Deletes the person's replicas on this device, then ends the session.
 * False when they chose to stay: writes still waiting go with the replicas.
 */
export async function signOut<Kind extends string>(app: SyncApp<Kind>, person: string): Promise<boolean> {
  const sync = running.get(app);
  const waiting = sync?.state.pendingWrites ?? 0;
  if (waiting && !window.confirm(`${waiting === 1 ? "1 change isn't" : `${waiting} changes aren't`} saved on the server yet. Sign out and lose them?`)) return false;
  if (sync) await sync.signOut();
  else await import("./tab").then(({ deleteReplicas }) => deleteReplicas(app.names, person));
  app.session.forget();
  return true;
}

export type Replica = { reader: CopyReader; handle: DeviceCopyHandle };

/** Opens the object's replica while the component is mounted. Null until it is open. A new `attempt` opens it again, after access changed. */
export function useReplica<Kind extends string>(app: SyncApp<Kind>, sync: DeviceSync | null, kind: Kind, name: string, attempt = 0): Replica | null {
  const code = useMemo(() => deviceCode<Kind, Caller>(app.loaders), [app]);
  const [replica, setReplica] = useState<Replica | null>(null);
  useEffect(() => {
    if (!sync) return;
    let closed = false;
    let handle: DeviceCopyHandle | null = null;
    void code.spec(kind, name).then((spec) => {
      if (closed || !spec) return;
      handle = sync.open(spec);
      setReplica({ reader: copyReader(handle), handle });
    });
    return () => {
      closed = true;
      setReplica(null);
      handle?.close();
    };
  }, [code, sync, kind, name, attempt]);
  return replica;
}

export type CallAnswer = { ok: true; value: Json; version: number } | { ok: false; error: WireError };

/** One query or confirmed mutation over HTTP, as the signed-in person. */
export async function callServer(session: Session, object: ObjectRef, method: string, args: Json, mutationId?: string): Promise<CallAnswer> {
  const token = await session.token({ forceRefresh: false });
  if (!token) return { ok: false, error: { code: "unauthenticated" } };
  try {
    const response = await fetch(`/api/${object.kind}/${encodeURIComponent(object.name)}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, args, mutationId }),
    });
    const body = (await response.json()) as CallAnswer | { error: WireError };
    return "error" in body ? { ok: false, error: body.error } : body;
  } catch {
    return { ok: false, error: { code: "unavailable" } };
  }
}

export type Live<R> = { value: R | undefined; error: WireError | null; from: "replica" | "server" | null };

/**
 * A query kept current. It reads the replica when the replica can answer.
 * When it can't (not ready yet, or the query reads a table the replica
 * doesn't hold), it asks the server, and again after each change the
 * replica hears of.
 */
export function useLiveQuery<R>(session: Session, object: ObjectRef, replica: Replica | null, method: string, args: Json): Live<R> {
  const reader = replica?.reader ?? null;
  const answer = useCopyQuery<R>(reader, method, args);
  const argsKey = JSON.stringify(args);
  const key = `${object.kind}/${object.name} ${method} ${argsKey}`;
  const [server, setServer] = useState<{ key: string; answer: CallAnswer } | null>(null);
  const askServer = answer !== null && !answer.local;
  const { kind, name } = object;
  useEffect(() => {
    if (!askServer || !reader) return;
    let stopped = false;
    const ask = () =>
      void callServer(session, { kind, name }, method, JSON.parse(argsKey) as Json).then((result) => {
        if (!stopped) setServer({ key, answer: result });
      });
    ask();
    const stop = reader.onChange(ask);
    return () => {
      stopped = true;
      stop();
    };
  }, [askServer, reader, session, kind, name, method, argsKey, key]);
  if (answer?.local)
    return "error" in answer ? { value: undefined, error: answer.error, from: "replica" } : { value: answer.value, error: null, from: "replica" };
  if (askServer && server?.key === key) {
    return server.answer.ok
      ? { value: server.answer.value as R, error: null, from: "server" }
      : { value: undefined, error: server.answer.error, from: "server" };
  }
  return { value: undefined, error: null, from: null };
}

export type WriteOutcome = { ok: true; value: Json; instant: boolean } | { ok: false; error: WireError; undone: boolean };

/**
 * Writes to an object. An instant mutation runs in the replica at once and
 * resolves when the server confirmed it, or refused it (the replica has
 * then undone it). Anything else is sent as a confirmed write, and resolves
 * once the replica shows it.
 */
export async function write(
  session: Session,
  object: ObjectRef,
  replica: Replica | null,
  method: string,
  args: Json,
  onLocal?: () => void,
): Promise<WriteOutcome> {
  const result = replica ? await replica.reader.write(method, args) : ({ local: false, reason: "not-ready" } as const);
  if (result.local) {
    if ("error" in result) return { ok: false, error: result.error, undone: false };
    onLocal?.();
    const settled = await result.settled;
    return settled.ok ? { ok: true, value: result.value, instant: true } : { ok: false, error: settled.error, undone: true };
  }
  // Past the limits for waiting writes: the connection has been down too long.
  if (result.reason === "lost") return { ok: false, error: { code: "unavailable" }, undone: false };
  const answer = await callServer(session, object, method, args, crypto.randomUUID());
  if (!answer.ok) return { ok: false, error: answer.error, undone: false };
  await replica?.reader.reached(answer.version);
  return { ok: true, value: answer.value, instant: false };
}

/** A refusal in words. `data` is the server's message, safe to show. */
export const refusalText = (error: WireError): string => (typeof error.data === "string" ? error.data : error.code.replaceAll("_", " "));
