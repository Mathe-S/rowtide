import {
  ReplicaHolder,
  ReplicaStore,
  createSqliteLoader,
  deviceCode,
  HOLDER_IMMEDIATE_OPS,
  openStoreRetrying,
  SAVED_STORE_RETRIES_MS,
  serveRpc,
  type RpcPort,
} from "../../src/browser/index.ts";
import { BUILD, names, type Caller } from "./app.ts";

/**
 * The harness's SQLite worker, as an application writes it: the engine,
 * the replica store in the private file system and the device code for
 * `board`, loaded when the first replica opens.
 */

const loadSqlite = createSqliteLoader(() => import("@sqlite.org/sqlite-wasm").then((module) => module.default()));
const code = deviceCode<"board", Caller>({ board: () => import("./cards.ts").then((module) => module.default) });
const holder = new ReplicaHolder<Caller>({
  openStore: (mode) =>
    openStoreRetrying(mode, (options) => ReplicaStore.open(options, { location: names.location, loadSqlite, unusedMs: 30 * 24 * 60 * 60_000 }), SAVED_STORE_RETRIES_MS),
  fetch: (input, init) => fetch(input, init),
  loadRunner: (kind) => (code.has(kind) ? code.load(kind) : Promise.resolve(null)),
});

serveRpc(self as unknown as RpcPort, { hello: () => BUILD, close: () => holder.close() }, (event) => {
  const data = event.data as { t?: unknown } | null;
  const port = event.ports[0];
  if (data?.t === "serve" && port) serveRpc(port, holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
});
