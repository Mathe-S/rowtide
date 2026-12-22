import { label, pause } from "./client.mjs";

/**
 * What only a real server can tell, one question each. A probe gets a
 * `client`, an emptied object's name and `say`, and returns its numbers.
 */

const EDITOR = "editor-probe";
const MB = 1_000_000;
/** Longer than the ten seconds after which an idle object sleeps. */
const ASLEEP_MS = 25_000;

const quantile = (sorted, share) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] * 10) / 10;
const spread = (times) => {
  const sorted = [...times].sort((a, b) => a - b);
  return { p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), p99: quantile(sorted, 0.99), n: sorted.length };
};

/** Rows billed for one row's write, new and changed, and for telling sockets of it. */
async function cost({ client, object, say }) {
  const found = {};
  const spent = async (name, times, run) => {
    const before = await client.control(object, "stats");
    for (let at = 0; at < times; at++) await run(at);
    const after = await client.control(object, "stats");
    // The meter's own row is in each write.
    found[name] = { written: (after.written - before.written) / times - 1, read: (after.read - before.read) / times };
    say(`${name}: ${found[name].written} rows written, ${found[name].read} read`);
  };
  await client.call(object, EDITOR, "rows.fill", { from: 0, count: 1_000, size: 100 });
  await spent("a new row", 20, (at) => client.call(object, EDITOR, "rows.append", { id: `n${at}`, mark: "a" }));
  await spent("a changed row", 20, (at) => client.call(object, EDITOR, "rows.append", { id: `n${at}`, mark: "b" }));
  const heard = [];
  const sockets = await synced(client, object, 10, () => heard.push(0));
  await spent("a changed row with 10 sockets", 20, (at) => client.call(object, EDITOR, "rows.append", { id: `n${at}`, mark: "c" }));
  for (const socket of sockets) socket.close();
  return found;
}

/** Sockets of one editor that get deltas from now on. */
async function synced(client, object, count, onDelta) {
  const token = await client.signIn(EDITOR);
  const { version } = await (await client.snapshot(object, token)).json();
  const sockets = [];
  let ready = 0;
  const open = async () => {
    let first = true;
    const socket = await client.socket(object, token, (message, at) => {
      if (message.t !== "delta") return;
      if (first) ready++;
      else onDelta(at);
      first = false;
    });
    sockets.push(socket);
    socket.send({ t: "sync", protocol: 1, schema: label("editor"), version, n: 1 });
  };
  for (let at = 0; at < count; at += 50) await Promise.all(Array.from({ length: Math.min(50, count - at) }, open));
  for (let waited = 0; ready < count; waited += 50) {
    if (waited > 30_000) throw new Error(`Only ${ready} of ${count} sockets caught up`);
    await pause(50);
  }
  return sockets;
}

/** The time from sending a write to each other device hearing of it. */
async function fanout({ client, object, say }) {
  const found = {};
  await client.call(object, EDITOR, "rows.fill", { from: 0, count: 1_000, size: 200 });
  const token = await client.signIn(EDITOR);
  for (const count of [1, 100, 1_000]) {
    let heard = [];
    const sockets = await synced(client, object, count, (at) => heard.push(at));
    const writer = await client.socket(object, token, () => {});
    const times = [];
    const last = [];
    for (let turn = 0; turn < 20; turn++) {
      heard = [];
      const from = performance.now();
      writer.send({ t: "mut", id: crypto.randomUUID(), method: "rows.append", args: { id: `f${String(turn).padStart(8, "0")}`, mark: "a" }, now: Date.now() });
      for (let waited = 0; heard.length < count; waited += 5) {
        if (waited > 10_000) throw new Error(`Only ${heard.length} of ${count} sockets heard of a write`);
        await pause(5);
      }
      for (const at of heard) times.push(at - from);
      last.push(Math.max(...heard) - from);
    }
    found[count] = { each: spread(times), last: spread(last) };
    say(`a write to ${count} devices: ${JSON.stringify(found[count])}`);
    for (const socket of [...sockets, writer]) socket.close();
    await pause(500);
  }
  return found;
}

/** The largest message a sleeping object takes, and an awake one. */
async function sizes({ client, object, say }) {
  const found = {};
  const token = await client.signIn(EDITOR);
  const attempt = async (size, sleep) => {
    const heard = [];
    const socket = await client.socket(object, token, (message) => heard.push(message));
    socket.send({ t: "mut", id: crypto.randomUUID(), method: "rows.measure", args: { body: "x" } });
    let before = await client.control(object, "stats");
    if (sleep) await pause(ASLEEP_MS);
    heard.length = 0;
    socket.send({ t: "mut", id: crypto.randomUUID(), method: "rows.measure", args: { body: "x".repeat(size) } });
    for (let waited = 0; heard.length === 0 && waited < 30_000; waited += 100) await pause(100);
    const after = await client.control(object, "stats");
    socket.close();
    const [first] = heard;
    return { taken: first?.t === "mutResult" && first.value === size, slept: after.instance !== before.instance, ...(first?.t === "mutResult" ? {} : { heard: first ? (first.code ?? first.error?.code) : "nothing" }) };
  };
  for (const sleep of [true, false])
    for (const size of [MB / 2, MB, 2 * MB, 8 * MB, 16 * MB, 31 * MB]) {
      const name = `${size / MB} MB to ${sleep ? "a sleeping" : "an awake"} object`;
      found[name] = await attempt(size, sleep);
      say(`${name}: ${JSON.stringify(found[name])}`);
      if (!found[name].taken) break;
    }
  return found;
}

/** Filled with rows of 10 KB until its snapshot no longer comes. */
async function snapshot({ client, object, say }) {
  const token = await client.signIn(EDITOR);
  const found = [];
  let rows = 0;
  for (const megabytes of [1, 5, 10, 20, 30, 40, 60, 80]) {
    for (; rows < megabytes * 100; rows += 100) await client.call(object, EDITOR, "rows.fill", { from: rows, count: 100, size: 10_000 });
    const from = performance.now();
    let answer;
    try {
      const response = await client.snapshot(object, token);
      const bytes = (await response.arrayBuffer()).byteLength;
      answer = { ok: response.ok && bytes > megabytes * MB * 0.9, status: response.status, bytes };
    } catch (error) {
      answer = { ok: false, error: error instanceof Error ? error.message : "failed" };
    }
    found.push({ megabytes, ms: Math.round(performance.now() - from), ...answer });
    say(`a snapshot of ${megabytes} MB: ${JSON.stringify(found.at(-1))}`);
    if (!answer.ok) break;
  }
  return found;
}

/** What the change log keeps of one row written 10,000 times. */
async function log({ client, object, say }) {
  const before = await client.control(object, "stats");
  const after = await client.control(object, "busy", { times: 10_000 });
  const found = { entries: after.logged - before.logged, bytes: after.bytes - before.bytes, written: after.written - before.written };
  say(`one row written 10,000 times: ${JSON.stringify(found)}`);
  return found;
}

/** Each with the rows it writes at the most, for `--max-rows`. */
export const PROBES = {
  cost: { run: cost, rows: 5_000 },
  fanout: { run: fanout, rows: 5_000 },
  sizes: { run: sizes, rows: 1_000 },
  snapshot: { run: snapshot, rows: 50_000 },
  log: { run: log, rows: 60_000 },
};
