import { vi } from "vitest";
import { HOLDER_IMMEDIATE_OPS, serveRpc, startDeviceSync } from "../../../src/browser/index.ts";
import { runner, tabApp } from "./app.mjs";
import { boardSpec, BrowserLocks, PERSON, testHolder, testHub, tokenFor } from "./test-hub.mjs";

/**
 * Whole tabs (`startDeviceSync`) of a hub test's scene `f` (fixture.mjs),
 * with locks as the browser grants them and an SQLite worker each: for what
 * tabs of two builds do to each other, on hubs of their own or on one.
 */
export function tabsScene(f) {
  vi.stubGlobal("Worker", class {});
  const locks = new BrowserLocks();
  const syncs = [];
  const hubs = [];

  /** An SQLite worker as a tab starts it, on the fixture's files, with the build's device code. */
  function sqliteWorker(code = runner) {
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, code);
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    serveRpc(channel.port2, { hello: () => null, close: () => holder.close() }, (event) => {
      serveRpc(event.ports[0], holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
      f.ports.push(event.ports[0]);
    });
    return Object.assign(channel.port1, { terminate: () => undefined });
  }

  /** A build's shared worker. */
  const build = () => {
    const hub = testHub(f.server, { locks });
    hubs.push(hub);
    return hub;
  };

  /**
   * A tab of `hub` whose page was opened at `openedAt`, with `boards` open
   * (`replica` is the first). `code`: its build's device code, whose schema
   * version its replicas have.
   */
  const open = (hub, openedAt, { code = runner, boards = [undefined], worker = () => sqliteWorker(code), afterFirstPaint = async () => undefined } = {}) => {
    const reloads = [];
    const sync = startDeviceSync(
      {
        person: PERSON,
        viewAs: false,
        getToken: async () => tokenFor(PERSON),
        openedAt,
        locks,
        afterFirstPaint,
        onReload: () => reloads.push(openedAt),
        workers: {
          sharedWorker: () => {
            const channel = new MessageChannel();
            f.ports.push(channel.port1, channel.port2);
            hub.connect(channel.port1);
            return { port: channel.port2 };
          },
          sqliteWorker: worker,
        },
      },
      tabApp(() => null),
    );
    syncs.push(sync);
    const board = (name) => sync.open({ ...boardSpec(name, code.schemaVersion), instant: ["cards.create", "cards.setBody"] });
    return { sync, board, replica: boards.map(board)[0], reloads };
  };

  const close = async () => {
    await Promise.all(syncs.map((sync) => sync.stop()));
    for (const hub of hubs) hub.close();
  };
  return { locks, sqliteWorker, build, open, close };
}
