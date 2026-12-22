import {
  ReplicaHolder,
  ReplicaStore,
  createSqliteLoader,
  deviceCode,
  HOLDER_IMMEDIATE_OPS,
  openStoreRetrying,
  SAVED_STORE_RETRIES_MS,
  serveRpc,
  type DeviceCodeLoaders,
  type RpcPort,
} from "@rowtide/sync/browser";
import type { Caller } from "../tokens";
import { UNUSED_MS, type AppNames } from "./names";

/**
 * The SQLite worker: the one place the engine and the replicas live. The
 * tab that holds the replicas starts it and hands the hub a port to it.
 * `loaders` is the application's device code by object kind, each loaded
 * when the first replica of its kind opens.
 *
 * The WASM import stays in this worker, so a page never downloads it.
 */
export function serveHolder<Kind extends string>(scope: unknown, names: AppNames, loaders: DeviceCodeLoaders<Kind, Caller>) {
  const loadSqlite = createSqliteLoader(() => import("@sqlite.org/sqlite-wasm").then((module) => module.default()));
  const code = deviceCode<Kind, Caller>(loaders);
  const holder = new ReplicaHolder<Caller>({
    // #region setup-open-store
    openStore: (mode) =>
      openStoreRetrying(mode, (options) => ReplicaStore.open(options, { location: names.location, loadSqlite, unusedMs: UNUSED_MS }), SAVED_STORE_RETRIES_MS),
    // #endregion setup-open-store
    fetch: (input, init) => fetch(input, init),
    loadRunner: (kind) => (code.has(kind) ? code.load(kind) : Promise.resolve(null)),
  });
  serveRpc(scope as RpcPort, { hello: () => true, close: () => holder.close() }, (event) => {
    const data = event.data as { t?: unknown } | null;
    const port = event.ports[0];
    if (data?.t === "serve" && port) serveRpc(port, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
  });
}
