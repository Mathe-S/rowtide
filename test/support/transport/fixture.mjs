import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { diskFiles } from "../replicas.mjs";
import { runner } from "./app.mjs";
import { FakeObject } from "./fake-object.mjs";
import { BOARD, FakeLocks, FakeServer, loadSqlite, PERSON, testHolder, testHub, TestTab, until } from "./test-hub.mjs";

/**
 * The usual scene of a hub test, with its hooks: a fake disk, a server with
 * one board (`cards` rows as given), fake locks and a hub; `tab`, `holder`
 * and `hold` make the rest, and every port they open is closed after the
 * test. `f.hub` may be replaced by a test (`f.restart(deps)`).
 */
export function hubFixture(cards = [
  ["a", PERSON, "house", 0],
  ["b", PERSON, "car", 0],
]) {
  const f = {
    sqlite3: null,
    disk: null,
    server: null,
    locks: null,
    hub: null,
    board: null,
    ports: [],
    restart(deps = {}) {
      f.hub?.close();
      f.hub = testHub(f.server, { locks: f.locks, ...deps });
      return f.hub;
    },
    tab(person = PERSON, options = {}) {
      const created = new TestTab(f.hub, person, options);
      f.ports.push(created.port);
      return created;
    },
    holder(now) {
      return testHolder(f.sqlite3, f.disk, f.server, now, runner);
    },
    hold(on, given = f.holder(), generation) {
      const channel = on.hold(given, generation);
      f.ports.push(channel.port1, channel.port2);
      return given;
    },
    current: (on, version = f.board.version) => until(() => expect(on.status()).toEqual({ phase: "current", version })),
    /** A tab holding a current replica of the board. */
    async ready() {
      const on = f.tab();
      f.hold(on);
      on.open();
      await f.current(on);
      return on;
    },
    /** The socket drops and new ones fail until the returned `back()`. */
    drop() {
      f.server.objects.delete(f.board.path);
      f.server.openSockets(f.board)[0].connection.close(1006, "gone");
      return () => void f.server.add(f.board);
    },
    muts: () => f.board.received.map(({ message }) => message).filter((message) => message.t === "mut"),
    /** The IDs of the writes a hub asked about. */
    asked: () => f.board.received.map(({ message }) => message).filter((message) => message.t === "outcome").map((message) => message.id),
    syncs: () => f.board.received.filter(({ message }) => message.t === "sync").map(({ message }) => message),
  };

  beforeAll(async () => {
    f.sqlite3 = await loadSqlite();
  });

  beforeEach(() => {
    f.disk = diskFiles(f.sqlite3);
    f.server = new FakeServer();
    f.locks = new FakeLocks();
    f.board = f.server.add(new FakeObject(BOARD.kind, BOARD.name, cards));
    f.hub = null;
    f.restart();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    f.hub.close();
    for (const port of f.ports.splice(0)) port.close();
  });

  return f;
}

/**
 * A fake clock that still runs on its own, for tests that wait out a
 * reconnect's backoff (0.4 s with `random: () => 0`, doubling each time).
 * `untilRetried` waits as `until` does, moving the clock on 100 ms a poll so
 * the backoff passes at once; the fixture's afterEach restores real timers.
 */
export const fakeClock = () => vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1 });
export const untilRetried = (check, timeout) =>
  until(async () => {
    await vi.advanceTimersByTimeAsync(100);
    return check();
  }, timeout);
