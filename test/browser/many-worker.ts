import { createSqliteLoader, ReplicaStore } from "../../src/browser/index.ts";
import { names } from "./app.ts";
import { KIND, migrations, SCHEMA } from "./cards.ts";

/**
 * Earlier visits without their pages, while none holds the replicas.
 *
 * `fill`: one in which a person opened `count` other objects, one after the
 * other. The harness's store saves a replica of each. Before it closes, this
 * looks how many handles the page could still have, up to 20.
 *
 * `openAll`: one that has `count` objects open at once, or as many as it can,
 * and ends with them open.
 *
 * `before`: one of 0.3.0-beta.5, which took files until the browser gave none
 * (WebKit on macOS gives a page 251). Its next visit gets none of them.
 */
export type Filled = { saved: boolean; free: number };
export type Before = { opened: boolean; files: number };
type Asked = { do: "fill" | "openAll"; person: string; count: number } | { do: "before"; files: number };

const loadSqlite = createSqliteLoader(() => import("@sqlite.org/sqlite-wasm").then((module) => module.default()));
const openStore = () => ReplicaStore.open({ mode: "saved" }, { location: names.location, loadSqlite, unusedMs: 30 * 24 * 60 * 60_000 });
const openOne = (store: ReplicaStore, person: string, n: number) => store.openReplica({ person, object: { kind: KIND, name: `other-${n}` }, schemaVersion: SCHEMA, migrations });

async function fill(person: string, count: number): Promise<Filled> {
  const store = await openStore();
  for (let n = 0; n < count; n++) (await openOne(store, person, n)).close();
  const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("the page's own", { create: true });
  const handles: FileSystemSyncAccessHandle[] = [];
  try {
    while (handles.length < 20) handles.push(await (await folder.getFileHandle(`${handles.length}`, { create: true })).createSyncAccessHandle());
  } catch {
    // As many as there are.
  }
  for (const handle of handles) handle.close();
  const { saved } = store;
  store.close();
  return { saved, free: handles.length };
}

/** Returns how many it has open. */
async function openAll(person: string, count: number): Promise<number> {
  const store = await openStore();
  if (!store.saved) return 0;
  const opened = await Promise.allSettled(Array.from({ length: count }, (_, n) => openOne(store, person, n)));
  return opened.filter(({ status }) => status === "fulfilled").length;
}

async function before(files: number): Promise<Before> {
  const home = await (await navigator.storage.getDirectory()).getDirectoryHandle(names.poolDirectory);
  // It kept nothing beside them.
  for await (const name of home.keys()) if (name !== ".opaque") await home.removeEntry(name);
  const sqlite3 = await loadSqlite();
  let opened = true;
  try {
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: names.location.poolName, initialCapacity: 8, preserveOnInitFailure: true });
    // It tried again after a while.
    for (let tries = 0; tries < 3; tries++) await pool.reserveMinimumCapacity(files).catch(() => undefined);
  } catch {
    opened = false;
  }
  let count = 0;
  for await (const _ of (await home.getDirectoryHandle(".opaque")).keys()) count++;
  return { opened, files: count };
}

self.onmessage = async ({ data }: MessageEvent<Asked>) => {
  try {
    self.postMessage({ answer: data.do === "fill" ? await fill(data.person, data.count) : data.do === "openAll" ? await openAll(data.person, data.count) : await before(data.files) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
