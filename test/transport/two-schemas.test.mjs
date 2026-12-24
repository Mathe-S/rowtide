import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HOLDER_IMMEDIATE_OPS, SCHEMA_RETRY_MS, serveRpc, startDeviceSync } from "../../src/browser/index.ts";
import { OTHER_SCHEMA } from "../support/copies.mjs";
import { runner, tabApp } from "../support/transport/app.mjs";
import { fakeClock, hubFixture, untilRetried } from "../support/transport/fixture.mjs";
import { boardSpec, BrowserLocks, PERSON, testHolder, testHub, tokenFor, until } from "../support/transport/test-hub.mjs";

// A deploy that only adds a migration can leave the shared worker's file, and
// so its URL, as it was. A hub follows one schema version of an object, so a
// host names the worker after its device code's versions: a browser then
// starts another worker, with a hub of its own, for the new pages.
// test/browser/two-builds.mjs has the same in real browsers.

const f = hubFixture();

/** The next build's device code: another migration. */
const next = { ...runner, schemaVersion: OTHER_SCHEMA };

/** The object is deployed: it starts again with this schema, so its sockets drop. */
function deploy(schema) {
  f.board.schema = schema;
  for (const socket of f.server.openSockets(f.board)) socket.connection.close(1006, "deploy");
}

function scene() {
  vi.stubGlobal("Worker", class {});
  const locks = new BrowserLocks();
  const syncs = [];
  /** The hubs by their worker's name: the URL is one. */
  const workers = new Map();
  const sharedWorker = (name) => {
    if (!workers.has(name)) workers.set(name, testHub(f.server, { locks }));
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    workers.get(name).connect(channel.port1);
    return { port: channel.port2 };
  };
  const sqliteWorker = (code) => {
    const holder = testHolder(f.sqlite3, f.disk, f.server, undefined, code);
    const channel = new MessageChannel();
    f.ports.push(channel.port1, channel.port2);
    serveRpc(channel.port2, { hello: () => null, close: () => holder.close() }, (event) => {
      serveRpc(event.ports[0], holder.handlers(), undefined, HOLDER_IMMEDIATE_OPS);
      f.ports.push(event.ports[0]);
    });
    return Object.assign(channel.port1, { terminate: () => undefined });
  };
  /** A tab whose page, with this device code, was opened at `openedAt`. */
  const open = (openedAt, code = runner) => {
    const reloads = [];
    const sync = startDeviceSync(
      {
        person: PERSON,
        viewAs: false,
        getToken: async () => tokenFor(PERSON),
        openedAt,
        locks,
        afterFirstPaint: async () => undefined,
        onReload: () => reloads.push(openedAt),
        workers: { sharedWorker: () => sharedWorker(`sync-${code.schemaVersion}`), sqliteWorker: () => sqliteWorker(code) },
      },
      tabApp(() => null),
    );
    syncs.push(sync);
    return { sync, reloads, copy: sync.open({ ...boardSpec(), schemaVersion: code.schemaVersion, instant: ["cards.create"] }) };
  };
  const close = async () => {
    await Promise.all(syncs.map((sync) => sync.stop()));
    for (const hub of workers.values()) hub.close();
  };
  return { open, close };
}
const seen = ({ sync, copy, reloads }) => [sync.state.status, sync.state.holding, copy.status.phase, reloads.length];
const HOLDS = ["ready", true, "current", 0];

describe("a page of the next schema version, its shared worker named after it", () => {
  it("has the replica while the older tabs that were told to reload stay open", async () => {
    const { open, close } = scene();
    const older = open(1_000);
    await until(() => expect(seen(older)).toEqual(HOLDS));
    deploy(OTHER_SCHEMA);
    await until(() => expect(older.reloads).toHaveLength(1));
    const newer = open(2_000, next);
    await until(() => expect(seen(newer)).toEqual(HOLDS));
    const newerToo = open(3_000, next);
    await until(() => expect(seen(newerToo)).toEqual(["ready", false, "current", 0]));
    expect((await newerToo.copy.query("cards.mine", {})).value).toHaveLength(2);
    expect([older.sync.state.holding, older.reloads.length, seen(newer)]).toEqual([false, 1, HOLDS]);
    await close();
  });

  it("opened before the deploy reaches the object, has it at the next try, within ten minutes", async () => {
    fakeClock();
    const { open, close } = scene();
    const older = open(1_000);
    await untilRetried(() => expect(seen(older)).toEqual(HOLDS));
    const newer = open(2_000, next);
    await untilRetried(() => expect(seen(newer)).toEqual(["ready", true, "schema-mismatch", 0]));
    // Neither has a replica meanwhile: both use the server.
    expect(seen(older)).toEqual(["waiting", false, "waiting", 0]);
    deploy(OTHER_SCHEMA);
    await vi.advanceTimersByTimeAsync(SCHEMA_RETRY_MS);
    await untilRetried(() => expect(seen(newer)).toEqual(HOLDS));
    expect(older.reloads).toEqual([]);
    await close();
  });

  it("gets it once a write that waited in the older tab has run, once", async () => {
    const { open, close } = scene();
    const older = open(1_000);
    await until(() => expect(seen(older)).toEqual(HOLDS));
    const back = f.drop();
    await until(() => expect(older.copy.status.phase).toBe("retrying"));
    const id = randomUUID();
    const write = await older.copy.write("cards.create", { id, body: "offline" });
    expect(write.local).toBe(true);
    f.board.schema = OTHER_SCHEMA;
    const newer = open(2_000, next);
    back();
    // It is sent before the older hub stops for the newer schema. Its tab may not hear the answer in time (docs/recovery.md).
    expect([{ ok: true }, { ok: false, error: { code: "unavailable" } }]).toContainEqual(await write.settled);
    await until(() => expect(seen(newer)).toEqual(HOLDS), 8_000);
    expect((await newer.copy.query("cards.get", { id })).value).toEqual({ id, body: "offline" });
    expect(f.board.ran).toHaveLength(1);
    await close();
  });
});
