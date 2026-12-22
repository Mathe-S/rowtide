import type { ReplicaInboxItem, ReplicaMethods, ReplicaRunner, ReplicaWrite } from "@rowtide/sync/core";
import type { Replica, DeviceObjectSpec, DeviceSync } from "@rowtide/sync/browser";
import type { Caller } from "../../shared/tokens";

/** The README's browser and React code. Each region is shown in README.md; run `pnpm excerpts` after a change. */

// #region readme-store
import { ReplicaStore, createSqliteLoader } from "@rowtide/sync/browser";
// #endregion

export async function openStore() {
  // #region readme-store
  const loadSqlite = createSqliteLoader(() =>
    import("@sqlite.org/sqlite-wasm").then((module) => module.default()),
  );
  const store = await ReplicaStore.open({ mode: "saved" }, {
    loadSqlite,
    location: { poolName: "example-replicas", root: "/replicas/", suffix: ".sqlite3" },
    unusedMs: 30 * 24 * 60 * 60_000,
  });
  // #endregion
  return store;
}

// #region readme-writes
import { ReplicaWrites, LinkWrites } from "@rowtide/sync/browser";
import { createReplicaRunner } from "@rowtide/sync/core";
// #endregion

export function writeOptimistically(
  replica: Replica,
  { kind, schemaVersion, migrations, verdict, query, instant, mutation, refusal }: ReplicaMethods<Caller>,
  { id, method, args, now, caller }: ReplicaWrite<Caller>,
  messagesFromTheServer: ReplicaInboxItem[],
) {
  // #region readme-writes
  const runner = createReplicaRunner<Caller>({ kind, schemaVersion, migrations, verdict, query, instant, mutation, refusal });
  const writes = new ReplicaWrites<Caller>(replica);
  const result = writes.write(runner, { id, method, args, now, caller });
  const drained = writes.drain(runner, messagesFromTheServer);
  // #endregion
  return { result, drained };
}

// #region readme-tokens
import { Backoff, objectPath, sameOriginUrl, socketUrl, TokenRefresh, TokenSource } from "@rowtide/sync/browser";
// #endregion

// #region readme-workers
import { ReplicaHolder, deviceCode, HOLDER_IMMEDIATE_OPS, holdReplicas, openStoreRetrying, RpcClient, serveRpc, watchReplica } from "@rowtide/sync/browser";
// #endregion

/** The registry the README names in a sentence: a loader resolves to the kind's runner, not to its module. */
export const registry = (listCode: () => Promise<{ runner: ReplicaRunner<Caller> }>) =>
  deviceCode<"list", Caller>({ list: () => listCode().then((module) => module.runner) });

// #region readme-hub
import { noChannels, signOuts, startDeviceSync, SyncHub } from "@rowtide/sync/browser";
// #endregion

declare const sync: DeviceSync;
declare const spec: DeviceObjectSpec;

const List = ({ items }: { items: string[] }) => (
  <ul>
    {items.map((item) => (
      <li key={item}>{item}</li>
    ))}
  </ul>
);

/** Stands for the application's own request to its server. */
const ItemsFromServer = ({ list }: { list: string }) => <p>{list}</p>;

// #region readme-react
import { replicaReader, useReplicaQuery, useReplicaStatus, useReplicaWrite, useSyncState } from "@rowtide/sync/react";

const reader = replicaReader(sync.open(spec)); // once per replica, outside render

function Items({ list }: { list: string }) {
  const answer = useReplicaQuery<string[]>(reader, "items", { list });
  if (!answer) return <p>Loading</p>;
  if (!answer.local) return <ItemsFromServer list={list} />; // not ready, unruled, unavailable
  return "error" in answer ? <p>{answer.error.code}</p> : <List items={answer.value} />;
}
// #endregion
