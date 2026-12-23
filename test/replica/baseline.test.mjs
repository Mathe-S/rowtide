import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diskFiles, label, migrations, READER_CARD_COLUMNS, rowsOf, SCHEMA } from "../support/replicas.mjs";
import { cardsRunner as runner, loadSqlite, MIA, storeConfig } from "../support/replica/cards.mjs";

// The replica file format and a scripted session, recorded: this fails when
// either changes. Rows are compared, not SQLite's page layout.
//
// - baseline-format4.json: the session's messages, the seeded file's path
//   and the trace of what the replica answered; the file the session starts
//   from is baseline-format4.sqlite3.gz, as this format wrote it.
// - baseline-format3.sqlite3.gz: the same seeded file as 0.2 (format 3) wrote
//   it.
// - baseline-format2.sqlite3.gz: the same seeded file as Rowtide
//   0.1.0-alpha.0 (format 2, commit 04a767a) wrote it.
//
// Today's code upgrades the older ones in place and must reach the same trace.
//
// To record on purpose (say, for a new format), write to new files and
// commit them beside the old ones; nothing overwrites a recording in place:
//
//   ROWTIDE_RECORD=test/replica/baseline-format5 npx vitest run test/replica/baseline.test.mjs
//
// The format 2 file came from the same seed run on that release's source:
//
//   git archive 04a767a src | tar -x -C /tmp/rowtide-0.1
//   ROWTIDE_RECORD=test/replica/baseline-format2 ROWTIDE_SRC=/tmp/rowtide-0.1/src npx vitest run test/replica/baseline.test.mjs

const RECORD = process.env.ROWTIDE_RECORD;
const OLD_SRC = process.env.ROWTIDE_SRC;
const engine = OLD_SRC ? await import(pathToFileURL(`${OLD_SRC}/browser/index.ts`).href) : await import("../../src/browser/index.ts");
const { REPLICA_FORMAT, ReplicaStore, ReplicaWrites } = engine;

const here = new URL(".", import.meta.url);
const recorded = (name) => readFileSync(new URL(name, here));
const replicaFrom = (name) => Uint8Array.from(gunzipSync(recorded(name)));

const now = Date.UTC(2026, 10, 14, 9);
// A refused write is recorded with the time it ended, which the trace holds.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now }));
afterEach(() => void vi.useRealTimers());

const person = "mia";
const schema = label("reader");
const input = { person, object: { kind: "deck", name: "reference" }, schemaVersion: SCHEMA, migrations };
const cards = (id, body) => ({ columns: READER_CARD_COLUMNS, ids: [id], rows: [[id, person, body, 0]] });
const change = (from, to, id, body, applied = []) => ({ t: "delta", from, to, tables: [{ table: "cards", upsert: cards(id, body), remove: [] }], applied });

const messages = {
  snapshot: { schema, version: 1, tables: [{ table: "cards", ...cards("a", "house") }] },
  first: change(1, 2, "b", "car"),
  tail: change(2, 2, "c", "cat"),
  visible: {
    t: "visible",
    table: "cards",
    version: 2,
    rows: [
      ["a", 1],
      ["b", 2],
      ["c", 2],
      ["d", 2],
    ],
  },
  answer: change(2, 2, "d", "fish"),
  edit: { id: "edit", method: "cards.setBody", args: { id: "a", body: "house!" }, now, caller: MIA },
  remote: change(2, 3, "b", "car!"),
  confirm: change(3, 4, "a", "house!", ["edit"]),
  wrong: { id: "refused", method: "cards.setBody", args: { id: "b", body: "wrong" }, now, caller: MIA },
  refused: { t: "refused", id: "refused", error: { code: "forbidden" } },
};

async function open(disk) {
  const store = await ReplicaStore.open({ mode: "saved", files: disk.files, sqlite3: await loadSqlite(), now: () => now }, storeConfig);
  try {
    return { store, replica: await store.openReplica(input) };
  } catch (error) {
    store.close();
    throw error;
  }
}

/** A replica holding the snapshot, closed: the file the session starts from. */
async function seed(disk) {
  const { store, replica } = await open(disk);
  try {
    expect(replica.syncMessage()).toEqual({ t: "sync", protocol: 2, schema: SCHEMA, version: null, life: null });
    expect(replica.applySnapshot(messages.snapshot).status).toBe("applied");
  } finally {
    store.close();
  }
  const [entry, ...others] = disk.disk;
  expect(others).toEqual([]);
  return entry;
}

// Cut twice: between two pieces of one version, then before the asked-for
// row arrives. Neither is a safe place to save version 2.
async function replay(disk, interrupt) {
  let session = await open(disk);
  const resume = { t: "sync", protocol: 2, schema, version: 1, life: null };
  const reconnect = async () => {
    session.store.close();
    session = await open(disk);
    expect(session.replica.syncMessage()).toEqual(resume);
  };
  try {
    expect(session.replica.syncMessage()).toEqual(resume);
    expect(rowsOf(session.replica.db, "cards")).toEqual([["a", person, "house", null, 0, ""]]);
    if (interrupt) {
      expect(session.replica.applyDelta(messages.first).status).toBe("applied");
      expect(session.replica.savedVersion).toBe(1);
      await reconnect();
    }
    for (let attempt = 0; attempt <= (interrupt ? 1 : 0); attempt++) {
      const { replica } = session;
      expect(replica.applyDelta(messages.first).status).toBe("applied");
      expect(replica.applyDelta(messages.tail).status).toBe("applied");
      expect(replica.applyVisible(messages.visible)).toMatchObject({ rows: [{ t: "rows", table: "cards", ids: ["d"] }] });
      expect([replica.pending, replica.savedVersion]).toEqual([1, 1]);
      if (interrupt && attempt === 0) await reconnect();
    }
    const { replica } = session;
    expect(replica.applyDelta(messages.answer).status).toBe("applied");
    expect(replica.pending).toBe(0);
    const writes = new ReplicaWrites(replica);
    const state = () => ({ rows: rowsOf(replica.db, "cards"), version: replica.version, saved: replica.savedVersion, pending: writes.ids, undo: replica.undo.writes() });
    expect(writes.write(runner, messages.edit)).toMatchObject({ local: true, value: { id: "a", body: "house!", changedAt: now } });
    const local = state();
    // Which rows changed is told since 0.3, and isn't part of a recording.
    const drain = (message) => {
      const { changedRows: _, ...result } = writes.drain(runner, [message]);
      return result;
    };
    const remote = drain(messages.remote);
    const rebased = state();
    const confirmation = drain(messages.confirm);
    expect(confirmation.settled).toEqual([{ id: "edit", ok: true }]);
    expect(writes.write(runner, messages.wrong)).toMatchObject({ local: true });
    const refusal = drain(messages.refused);
    const final = state();
    return { local, remote, rebased, confirmation, refusal, final, resume: replica.syncMessage(), format: replica.db.selectValue("PRAGMA user_version") };
  } finally {
    session.store.close();
  }
}

/** Writes a new recording; refuses to replace an existing file. */
function record(sqlite) {
  return async () => {
    const disk = diskFiles(sqlite);
    const [path, bytes] = await seed(disk);
    writeFileSync(`${RECORD}.sqlite3.gz`, gzipSync(bytes), { flag: "wx" });
    // Another release's source only writes its file: the trace is today's.
    if (OLD_SRC) return;
    const trace = await replay(disk, false);
    writeFileSync(`${RECORD}.json`, JSON.stringify({ format: REPLICA_FORMAT, path, messages, trace }, null, 2) + "\n", { flag: "wx" });
  };
}

if (RECORD) {
  it("records a new baseline", async () => record(await loadSqlite())());
} else {
  const baseline = JSON.parse(recorded("baseline-format4.json"));

  it("keeps the recorded format, session and trace", async () => {
    expect(REPLICA_FORMAT).toBe(baseline.format);
    expect(JSON.parse(JSON.stringify(messages))).toEqual(baseline.messages);
    const fresh = diskFiles(await loadSqlite());
    const [path] = await seed(fresh);
    expect(path).toBe(baseline.path);
    expect(await replay(fresh, false)).toEqual(baseline.trace);
  });

  it("replays a replica this format wrote across two interrupted catch-ups and reconciles writes", async () => {
    const disk = diskFiles(await loadSqlite());
    disk.disk.set(baseline.path, replicaFrom("baseline-format4.sqlite3.gz"));
    expect(await replay(disk, true)).toEqual(baseline.trace);
  });

  it.each([2, 3])("upgrades a replica format %i wrote in place, and replays it to the same trace", async (format) => {
    const sqlite = await loadSqlite();
    const bytes = replicaFrom(`baseline-format${format}.sqlite3.gz`);
    const before = new sqlite.oo1.DB(":memory:", "c");
    const pointer = sqlite.wasm.allocFromTypedArray(bytes);
    before.checkRc(sqlite.capi.sqlite3_deserialize(before.pointer, "main", pointer, bytes.byteLength, bytes.byteLength, sqlite.capi.SQLITE_DESERIALIZE_FREEONCLOSE));
    expect(before.selectValue("PRAGMA user_version")).toBe(format);
    expect(before.selectArrays("SELECT person, object, schema_version, label, version FROM _copy")).toEqual([[person, "deck/reference", SCHEMA, schema, 1]]);
    before.close();

    const disk = diskFiles(sqlite);
    disk.disk.set(baseline.path, bytes);
    expect(await replay(disk, true)).toEqual(baseline.trace);
  });
}
