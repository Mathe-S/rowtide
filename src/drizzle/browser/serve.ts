import {
  createSqliteLoader,
  deviceCode,
  HOLDER_IMMEDIATE_OPS,
  openStoreRetrying,
  ReplicaHolder,
  ReplicaStore,
  SAVED_STORE_RETRIES_MS,
  serveRpc,
  SyncHub,
  type HubApp,
  type HubDeps,
  type RpcPort,
} from "../../browser/index.js";
import type { ReplicaRunner, SyncIdentity } from "../../core/index.js";
import type { Caller } from "../caller.js";
import type { AnyObject } from "../object.js";
import { hubApp, type HubOptions } from "./hub.js";
import { appNames, UNUSED_MS, workerRole, type AppNames } from "./names.js";

/** The application's objects by kind, each loaded when its first replica opens. */
export type ObjectLoaders = { readonly [kind: string]: () => Promise<AnyObject> };

/** The same as the engine runs them: `deviceRunner` makes one from a described object, `createReplicaRunner` from a host's own methods. */
export type RunnerLoaders<C extends SyncIdentity = Caller> = { readonly [kind: string]: () => Promise<ReplicaRunner<C>> };

/**
 * The body of the application's one worker file, which runs as both of the
 * kit's workers: the shared worker with the hub, and the worker with SQLite
 * and the replicas. The name the kit gave the worker says which.
 *
 * ```ts
 * // sync.worker.ts
 * serveSync({ board: () => import("./board").then((module) => module.board) });
 * ```
 *
 * Import the objects as here, not at the top: the hub has no use for them.
 */
export function serveSync(objects: ObjectLoaders, options: HubOptions = {}): void {
  const scope = globalThis as unknown as { name?: unknown };
  const worker = workerRole(typeof scope.name === "string" ? scope.name : "");
  if (!worker) throw new Error("serveSync runs in a worker made with the name that createClient's `workers` are given");
  const names = appNames(worker.app);
  if (worker.role === "hub") serveHub(scope, hubApp(names, options), options.network);
  else serveHolder(scope, names, runnersOf(objects));
}

/** Drizzle comes with the first object: the hub, which runs the same file, needs neither. */
const runnersOf = (objects: ObjectLoaders): RunnerLoaders =>
  Object.fromEntries(
    Object.entries(objects).map(([kind, load]) => [kind, () => Promise.all([load(), import("../device.js")]).then(([definition, { deviceRunner }]) => deviceRunner(definition))]),
  );

/** The shared worker's body: the hub, one per origin, which keeps one socket per object for every tab. `hubApp` makes the kit's `app`. */
export function serveHub<C extends SyncIdentity = Caller>(scope: unknown, app: HubApp<C>, network?: Pick<HubDeps<C>, "openSocket" | "fetch" | "online">): void {
  const worker = scope as { onconnect: ((event: MessageEvent) => void) | null; location: { origin: string } };
  const hub = new SyncHub<C>({ origin: worker.location.origin, locks: navigator.locks ?? null, fetch: (input, init) => fetch(input, init), ...network, app });
  worker.onconnect = (event) => {
    const port = event.ports[0];
    if (port) hub.connect(port);
  };
}

/**
 * The SQLite worker's body: the one place the engine and the replicas live.
 * The tab that holds the replicas starts it and hands the hub a port to it.
 * SQLite's WASM is imported here alone, so a page never downloads it.
 */
export function serveHolder<C extends SyncIdentity = Caller>(scope: unknown, { location }: Pick<AppNames, "location">, runners: RunnerLoaders<C>): void {
  const loadSqlite = createSqliteLoader(() => import("@sqlite.org/sqlite-wasm").then((module) => module.default()));
  const code = deviceCode<string, C>(runners);
  const holder = new ReplicaHolder<C>({
    openStore: (mode) => openStoreRetrying(mode, (options) => ReplicaStore.open(options, { location, loadSqlite, unusedMs: UNUSED_MS }), SAVED_STORE_RETRIES_MS),
    fetch: (input, init) => fetch(input, init),
    loadRunner: (kind) => (code.has(kind) ? code.load(kind) : Promise.resolve(null)),
  });
  serveRpc(scope as RpcPort, { hello: () => true, close: () => holder.close() }, (event) => {
    const data = event.data as { t?: unknown } | null;
    const port = event.ports[0];
    if (data?.t === "serve" && port) serveRpc(port, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
  });
}
