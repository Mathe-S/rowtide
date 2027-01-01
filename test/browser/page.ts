import {
  startDeviceSync,
  type ReplicaAnswer,
  type ReplicaChange,
  type ReplicaInspection,
  type ReplicaStatus,
  type ReplicaHandle,
  type DeviceObjectSpec,
  type DeviceSync,
  type DeviceSyncState,
  type LateOutcome,
  type TabMessage,
} from "../../src/browser/index.ts";
import type { Json, WriteOutcome } from "../../src/core/index.ts";
import { BUILD, createHub, harnessToken, makeSignOuts, names, TRANSPORT_VERSION } from "./app.ts";
import { INSTANT, KIND, migrations, SCHEMA } from "./cards.ts";
import type { Before, Filled } from "./many-worker.ts";

/**
 * The harness's page, driven by run.mjs and two-builds.mjs through
 * `window.harness`: Rowtide's tab client, its hub in the shared worker (or in
 * this tab) and its SQLite worker, against the fake object in server.mjs.
 */

const sharedWorker = () => new SharedWorker(new URL("./shared-worker.ts", import.meta.url), { type: "module", name: names.sharedWorker });
const sqliteWorker = () => new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module", name: names.sqliteWorker });

const spec = (name: string): DeviceObjectSpec => ({ kind: KIND, name, schemaVersion: SCHEMA, migrations, instant: INSTANT });

function onWake(listener: () => void): () => void {
  const visible = () => document.visibilityState === "visible" && listener();
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("online", listener);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("online", listener);
  };
}

let sync: DeviceSync | null = null;
let person = "";
let viewing = false;
const handles = new Map<string, ReplicaHandle>();
const changes = new Map<string, ReplicaChange[]>();
const statuses = new Map<string, ReplicaStatus[]>();
const problems: string[] = [];
let reloads = 0;
const watched: ReplicaAnswer[] = [];
/** How each instant write made here settled, by the order it was made. */
const settled: (WriteOutcome | null)[] = [];

const token = () => harnessToken({ sub: person, exp: Math.floor(Date.now() / 1000) + 3600, ...(viewing ? { viewAs: true } : {}) });

function earlier<Answer>(asked: object): Promise<Answer> {
  const worker = new Worker(new URL("./many-worker.ts", import.meta.url), { type: "module" });
  return new Promise<Answer>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<{ answer: Answer } | { error: string }>) => ("error" in data ? reject(new Error(data.error)) : resolve(data.answer));
    worker.onerror = ({ message }) => reject(new Error(message));
    worker.postMessage(asked);
  }).finally(() => worker.terminate());
}

const harness = {
  build: () => ({ build: BUILD, transportVersion: TRANSPORT_VERSION }),
  hasSharedWorker: () => typeof SharedWorker === "function",
  start({ as, viewAs = false, noShared = false }: { as: string; viewAs?: boolean; noShared?: boolean }) {
    person = as;
    viewing = viewAs;
    sync = startDeviceSync(
      {
        person,
        viewAs,
        getToken: async () => token(),
        onProblem: (object, message) => problems.push(`${object}: ${message}`),
        onReload: () => reloads++,
        workers: { sharedWorker: noShared ? null : sharedWorker, sqliteWorker },
      },
      {
        transportVersion: TRANSPORT_VERSION,
        tabLockPrefix: names.tabLockPrefix,
        holderLock: names.holderLock,
        fallbackChannel: names.fallbackChannel,
        createSharedWorker: sharedWorker,
        createSqliteWorker: sqliteWorker,
        createHub: () => createHub({ origin: location.origin, locks: null, fetch: (input, init) => fetch(input, init) }),
        onWake,
        signOuts: makeSignOuts(),
      },
    );
    return true;
  },
  open(name: string) {
    const handle = sync!.open(spec(name));
    handles.set(name, handle);
    changes.set(name, []);
    statuses.set(name, [handle.status]);
    handle.onChange((change) => changes.get(name)!.push(change));
    handle.subscribe((status) => statuses.get(name)!.push(status));
    return true;
  },
  state: (): DeviceSyncState | null => sync?.state ?? null,
  status: (name: string): ReplicaStatus | null => handles.get(name)?.status ?? null,
  /** Every status the replica had in this tab, in order. */
  statuses: (name: string) => statuses.get(name) ?? [],
  changes: (name: string) => changes.get(name) ?? [],
  problems: () => problems,
  /** How often this page was told to reload. */
  reloads: () => reloads,
  inspect: (name: string): Promise<ReplicaInspection> => handles.get(name)!.inspect(),
  late: (name: string): readonly LateOutcome[] => handles.get(name)?.lateOutcomes ?? [],
  /** A query over the replica, with how long the answer took in this tab. */
  async query(name: string, method: string, args: Json): Promise<ReplicaAnswer & { ms: number }> {
    const started = performance.now();
    const answer = await handles.get(name)!.query(method, args);
    return { ...answer, ms: performance.now() - started };
  },
  watch(name: string, method: string, args: Json) {
    handles.get(name)!.watch(method, args, (answer) => watched.push(answer));
    return true;
  },
  watched: () => watched,
  /** An instant write; its settlement lands in `settled()` at the returned index. */
  async write(name: string, method: string, args: Json) {
    const written = await handles.get(name)!.write(method, args);
    if (!written.local || !("value" in written)) return written;
    const index = settled.push(null) - 1;
    void written.settled.then((outcome) => (settled[index] = outcome));
    return { local: true as const, value: written.value, index };
  },
  settled: () => settled,
  /**
   * A write as an application makes it: instant where the replica takes it,
   * else a confirmed write to the server under a mutation ID of its own.
   */
  async writeAnyway(name: string, method: string, args: Json) {
    const written = await harness.write(name, method, args);
    if (written.local) return { path: "instant" as const, written };
    const id = crypto.randomUUID();
    const response = await fetch(`/live/${KIND}/${encodeURIComponent(name)}/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" },
      body: JSON.stringify({ id, method, args }),
    });
    return { path: "confirmed" as const, reason: written.reason, id, status: response.status, answer: (await response.json()) as Json };
  },
  /** Adds a pending write in the hub (its test hook), over a second port to the same shared worker. */
  addPending(name: string, id: string) {
    const port = sharedWorker().port;
    port.postMessage({ t: "test:pending", object: { kind: KIND, name }, id } satisfies TabMessage);
    return true;
  },
  signOut: () => sync!.signOut(),
  stop: () => sync!.stop().then(() => true),
  /** What the browser does when it evicts the origin's storage: the replicas' folder goes. */
  async evict() {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(names.poolDirectory, { recursive: true });
    return true;
  },
  /** Earlier visits (many-worker.ts): one that saved `count` replicas more, one that ended with as many open, and one of 0.3.0-beta.5. */
  fill: (as: string, count: number) => earlier<Filled>({ do: "fill", person: as, count }),
  openAll: (as: string, count: number) => earlier<number>({ do: "openAll", person: as, count }),
  before: (files: number) => earlier<Before>({ do: "before", files }),
};

declare global {
  interface Window {
    harness: typeof harness;
  }
}

window.harness = harness;
