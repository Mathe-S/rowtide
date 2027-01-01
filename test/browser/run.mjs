import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHarness } from "./build.mjs";
import { checks, enginesFrom, launchPersistent, launchPrivate, until } from "./engines.mjs";
import { startServer } from "./server.mjs";

/**
 * Rowtide's workers in real browsers: two tabs sharing one socket and one
 * saved replica through the shared worker, queries and a watch over it,
 * instant writes (confirmed in place, refused and undone, rebased under a
 * delta without a watcher seeing a step between), the holder tab closing and
 * handing over under its Web Lock, a later visit that catches up from the
 * saved replica and sends the write a closed tab left waiting, a replica the
 * browser evicted, a second person, sign-out, a read-only view kept in
 * memory, the path for a tab without `SharedWorker`, more replicas than a
 * browser gives files (WebKit on macOS), and a private window (where WebKit
 * refuses the private file system).
 *
 * 1. Builds the harness (index.html, page.ts and its workers) from the
 *    package's sources with Vite, into a temporary directory.
 * 2. Serves it with a fake object (server.mjs) on 127.0.0.1.
 * 3. Drives Chromium, WebKit and Firefox, one at a time, each with a profile
 *    directory of its own so the private file system lasts across tabs and
 *    relaunches.
 *
 * `node test/browser/run.mjs [--chromium] [--webkit] [--firefox]` (default:
 * all three). `ROWTIDE_BROWSER_PORT` picks the port (default: any free one).
 * Exits 1 if a check fails.
 */

const IRIS = "iris";
const OMAR = "omar";
const BOARD = "shared-board";
const NEW_CARD = "9d7a3c1e-2b4f-4e6a-8c0d-1f2e3a4b5c6d";

const engines = enginesFrom(process.argv);
const { results, check } = checks();
const work = mkdtempSync(path.join(os.tmpdir(), "rowtide-browser-"));
const started = Date.now();

let server;
try {
  const dist = await buildHarness(path.join(work, "dist"));
  console.log(`Built the harness in ${Date.now() - started} ms`);
  server = await startServer({
    dirs: [dist],
    port: Number(process.env.ROWTIDE_BROWSER_PORT ?? 0),
    cards: [
      ["a", IRIS, "plum", 0],
      ["b", IRIS, "pear", 0],
    ],
  });
  for (const engine of engines) {
    server.reset();
    server.object(BOARD).roles.set(OMAR, "reader");
    const at = Date.now();
    await runEngine(engine, server, work);
    console.log(`  ${engine}: ${((Date.now() - at) / 1000).toFixed(1)} s`);
  }
} finally {
  await server?.close();
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
for (const engine of engines) {
  const mine = results.filter((result) => result.engine === engine);
  console.log(`${engine}: ${mine.filter((result) => result.ok).length} passed, ${mine.filter((result) => !result.ok).length} failed`);
}
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exit(failed.length || results.length === 0 ? 1 : 0);

async function runEngine(engine, server, work) {
  const site = () => server.object(BOARD);
  const profile = mkdtempSync(path.join(work, `${engine}-`));
  const pageErrors = [];
  console.log(`\n${engine}`);

  /** A new tab on the harness, syncing as `options.as`. */
  async function tab(context, options) {
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(server.origin);
    await begin(page, options);
    return page;
  }

  async function begin(page, options) {
    await page.waitForFunction(() => Boolean(window.harness));
    await page.evaluate((given) => window.harness.start(given), options);
    await page.evaluate((name) => window.harness.open(name), BOARD);
  }

  /** Waits for `predicate` in the page; a timeout says where the page's sync stood. */
  async function wait(page, predicate, arg, timeout = 15_000) {
    try {
      await page.waitForFunction(predicate, arg, { timeout, polling: 20 });
    } catch (error) {
      const seen = await page
        .evaluate((name) => ({ state: window.harness.state(), status: window.harness.status(name), problems: window.harness.problems() }), BOARD)
        .catch(() => null);
      throw new Error(`${error.message.split("\n")[0]}; the page had ${JSON.stringify(seen)}`, { cause: error });
    }
  }
  const current = (page, version = site().version) =>
    wait(
      page,
      ([name, at]) => {
        const status = window.harness.status(name);
        return status?.phase === "current" && status.version === at;
      },
      [BOARD, version],
    );
  const state = (page) => page.evaluate(() => window.harness.state());
  const inspect = (page) => page.evaluate((name) => window.harness.inspect(name), BOARD);
  const write = (page, method, args) => page.evaluate(([name, given, values]) => window.harness.write(name, given, values), [BOARD, method, args]);
  const query = (page, method, args = {}) => page.evaluate(([name, given, values]) => window.harness.query(name, given, values), [BOARD, method, args]);
  const settledAt = (page, index) =>
    wait(page, (at) => window.harness.settled()[at] != null, index).then(() => page.evaluate((at) => window.harness.settled()[at], index));
  const cardBody = async (page, id) => (await query(page, "cards.get", { id })).value?.body ?? null;
  const noWrites = (page) => wait(page, async (name) => (await window.harness.inspect(name)).writes.length === 0, BOARD);

  let context = await launchPersistent(engine, profile);
  try {
    const features = await (async () => {
      const probe = await context.newPage();
      await probe.goto(server.origin);
      await probe.waitForFunction(() => Boolean(window.harness));
      const found = await probe.evaluate(async () => ({
        sharedWorker: window.harness.hasSharedWorker(),
        locks: Boolean(navigator.locks),
        opfs: typeof navigator.storage?.getDirectory === "function",
      }));
      await probe.close();
      return found;
    })();
    console.log(`  features: ${JSON.stringify(features)}`);

    let first;
    let second;
    await check(engine, "two tabs share one socket and one saved replica through the shared worker", async () => {
      assert.ok(features.sharedWorker, "no SharedWorker in this browser");
      first = await tab(context, { as: IRIS });
      await current(first);
      second = await tab(context, { as: IRIS });
      await current(second);
      assert.equal(site().sockets, 1, "one socket for both tabs");
      assert.equal(site().snapshots, 1, "one snapshot for both tabs");
      assert.deepEqual([(await state(first)).holding, (await state(second)).holding], [true, false]);
      const held = await state(first);
      assert.equal(held.saved, true, `saved in the private file system (fallback: ${held.fallback})`);
      assert.equal((await inspect(second)).tables.cards, 2);
      site().commit({ upsert: [["c", IRIS, "fig", 0]] });
      for (const page of [first, second]) {
        await wait(page, ([name, at]) => window.harness.changes(name).some((change) => change.version === at && change.tables.includes("cards")), [
          BOARD,
          site().version,
        ]);
      }
      assert.equal((await inspect(second)).tables.cards, 3);
    });

    await check(engine, "queries run over the saved replica, local by what they read, and a watch follows each commit", async () => {
      if (!first || !second) throw new Error("needs the tabs above");
      const mine = await query(second, "cards.mine");
      assert.equal(mine.local, true, JSON.stringify(mine));
      assert.deepEqual(
        mine.value.map((card) => card.id),
        ["a", "b", "c"],
      );
      assert.equal(mine.version, site().version);
      const unruled = await query(first, "cards.withNotes");
      assert.deepEqual([unruled.local, unruled.reason], [false, "unruled"]);
      const missing = await query(first, "cards.nothing");
      assert.deepEqual([missing.local, missing.reason], [false, "no-method"]);
      const warm = await query(second, "cards.mine");
      await second.evaluate((name) => window.harness.watch(name, "cards.count", {}), BOARD);
      await wait(second, () => window.harness.watched().at(-1)?.value === 3);
      site().commit({ upsert: [["e", IRIS, "lime", 0]] });
      await wait(
        second,
        (at) => {
          const answer = window.harness.watched().at(-1);
          return answer?.local && answer.value === 4 && answer.version === at;
        },
        site().version,
      );
      site().commit({ remove: ["e"] });
      await wait(second, () => window.harness.watched().at(-1)?.value === 3);
      return `first query ${Math.round(mine.ms)} ms, then ${warm.ms.toFixed(1)} ms`;
    });

    await check(engine, "instant writes run in the saved replica, are confirmed in place, and a refusal is undone", async () => {
      if (!first || !second) throw new Error("needs the tabs above");
      const written = await write(second, "cards.setBody", { id: "b", body: "pear!" });
      assert.equal(written.local, true, JSON.stringify(written));
      assert.equal(written.value.body, "pear!");
      assert.equal(await cardBody(first, "b"), "pear!", "the other tab reads the write from the shared replica");
      assert.deepEqual(await settledAt(second, written.index), { outcome: "confirmed" });
      await noWrites(second);
      assert.equal(site().cards.get("b")[2], "pear!");
      site().refuse.add("cards.setBody");
      try {
        const refused = await write(second, "cards.setBody", { id: "b", body: "pear?" });
        assert.equal(refused.value.body, "pear?");
        assert.deepEqual(await settledAt(second, refused.index), { outcome: "refused", error: { code: "forbidden" } });
        assert.equal(await cardBody(second, "b"), "pear!", "the refused write was undone");
      } finally {
        site().refuse.clear();
      }
      const notLocal = await write(second, "notes.write", { id: "a", body: "ripe" });
      assert.deepEqual(notLocal, { local: false, reason: "unruled" });
      const refusedHere = await write(second, "cards.setBody", { id: "nope", body: "x" });
      assert.deepEqual(refusedHere, { local: true, error: { code: "not_found" } }, "the replica refuses what the object would");
    });

    await check(engine, "a delta between waiting writes is rebased in one transaction: watchers never see a step between", async () => {
      if (!first || !second) throw new Error("needs the tabs above");
      site().holdMutations = true;
      const renamed = await write(second, "cards.setBody", { id: "a", body: "plum!" });
      const created = await write(second, "cards.create", { id: NEW_CARD, body: "kiwi" });
      await second.evaluate((name) => window.harness.watch(name, "cards.mine", {}), BOARD);
      await wait(second, (card) => window.harness.watched().at(-1)?.value?.some?.((row) => row.id === card), NEW_CARD);
      const from = await second.evaluate(() => window.harness.watched().length);
      site().commit({ upsert: [["c", IRIS, "fig?", 0]] });
      await wait(second, () => window.harness.watched().at(-1)?.value?.some?.((row) => row.id === "c" && row.body === "fig?"));
      const seen = await second.evaluate((at) => window.harness.watched().slice(at), from);
      // The watch on `cards.count` above reports into the same list.
      for (const answer of seen.filter((each) => Array.isArray(each.value))) {
        const rows = Object.fromEntries(answer.value.map((row) => [row.id, row.body]));
        assert.equal(rows.a, "plum!", `a watcher saw the replica between undo and redo: ${JSON.stringify(answer.value)}`);
        assert.equal(rows[NEW_CARD], "kiwi");
      }
      assert.equal((await inspect(second)).writes.length, 2);
      site().release();
      assert.deepEqual([await settledAt(second, renamed.index), await settledAt(second, created.index)], [{ outcome: "confirmed" }, { outcome: "confirmed" }]);
      await noWrites(second);
      const mine = await query(second, "cards.mine");
      const objectRows = [...site().cards.values()]
        .filter((row) => row[1] === IRIS)
        .map((row) => ({ id: row[0], body: row[2] }))
        .sort((x, y) => x.id.localeCompare(y.id));
      assert.deepEqual(mine.value, objectRows, "the replica ends in the object's state");
      site().commit({
        remove: [NEW_CARD],
        upsert: [
          ["a", IRIS, "plum", 0],
          ["b", IRIS, "pear", 0],
          ["c", IRIS, "fig", 0],
        ],
      });
      await current(second);
    });

    await check(engine, "the holder tab closing hands over under its Web Lock, keeping the socket and the waiting writes", async () => {
      if (!first || !second) throw new Error("needs the tabs above");
      assert.ok(features.locks, "no Web Locks in this browser");
      await first.evaluate((name) => window.harness.addPending(name, "write-1"), BOARD);
      await wait(second, async (name) => (await window.harness.inspect(name)).link.pending.includes("write-1"), BOARD);
      // A write of this tab that the object holds unanswered: the next holder's replica runs it again.
      site().holdMutations = true;
      const waiting = await write(second, "cards.setBody", { id: "a", body: "plum*" });
      assert.equal(waiting.local, true, JSON.stringify(waiting));
      const before = await inspect(second);
      const closed = Date.now();
      await first.close();
      await wait(second, () => window.harness.state()?.holding === true);
      await current(second);
      const handOver = Date.now() - closed;
      assert.equal(await cardBody(second, "a"), "plum*", "the waiting write ran again in the new holder's replica");
      site().release();
      assert.deepEqual(await settledAt(second, waiting.index), { outcome: "confirmed" });
      assert.equal(site().cards.get("a")[2], "plum*");
      site().commit({ remove: ["a"] });
      await current(second);
      const after = await inspect(second);
      assert.equal(site().snapshots, 1, "the replica reopened from its file, not a snapshot");
      assert.equal(after.tables.cards, 2);
      if (site().sockets === 1) {
        assert.deepEqual(after.link.pending, ["write-1"], "waiting writes kept in the hub");
        assert.equal(after.link.sockets, before.link.sockets, "the hub kept its socket");
        assert.ok(after.link.holderGeneration > before.link.holderGeneration, "a new holder opened the replica");
        return `hand-over ${handOver} ms`;
      }
      // WebKit restarts a shared worker whose starting page closed: the tab introduced itself to the new one.
      assert.equal(engine, "webkit", "only WebKit restarts the shared worker");
      assert.deepEqual(after.link.pending, [], "a restarted hub starts without the old hub's waiting writes; this tab sent its own again");
      return `hand-over ${handOver} ms; WebKit restarted the shared worker: a new socket, the tab's own write sent again`;
    });

    await check(engine, "a later visit catches up from the saved replica without a snapshot, and sends the write a closed tab left waiting", async () => {
      if (!second) throw new Error("needs the tab above");
      // A write the object doesn't answer before the tabs close: the replica's file keeps it.
      site().holdMutations = true;
      const left = await write(second, "cards.setBody", { id: "b", body: "left" });
      assert.equal(left.local, true, JSON.stringify(left));
      assert.equal(await cardBody(second, "b"), "left");
      await until(() => site().held.some(({ message }) => message.method === "cards.setBody" && message.args.body === "left"), "the object got the write");
      const leftId = site().held.find(({ message }) => message.args?.body === "left").message.id;
      await second.close();
      await context.close();
      // The socket went with the browser: the object never ran it.
      site().held.length = 0;
      site().holdMutations = false;
      site().commit({ upsert: [["d", IRIS, "date", 0]] });
      context = await launchPersistent(engine, profile);
      const page = await tab(context, { as: IRIS });
      // Sent again under its first ID, not undone: the object runs it once.
      await until(() => site().cards.get("b")[2] === "left", "the saved write reached the object");
      await current(page);
      await noWrites(page);
      assert.deepEqual(
        site()
          .runs.filter((run) => run.mutation === leftId)
          .map((run) => run.ok),
        [true],
        "the saved write ran once, under its first ID",
      );
      assert.equal(site().snapshots, 1, "no new snapshot");
      assert.equal((await inspect(page)).tables.cards, 3);
      assert.equal(await cardBody(page, "b"), "left");
      const late = await page.evaluate((name) => window.harness.late(name), BOARD);
      assert.ok(
        late.every((outcome) => outcome.method === "test"),
        `only the hook's write may end unapplied: ${JSON.stringify(late)}`,
      );
      await page.close();
    });

    await check(engine, "a replica the browser evicted is built again from a snapshot", async () => {
      await context.close();
      context = await launchPersistent(engine, profile);
      const evictor = await context.newPage();
      await evictor.goto(server.origin);
      await evictor.waitForFunction(() => Boolean(window.harness));
      await evictor.evaluate(() => window.harness.evict());
      await evictor.close();
      const snapshots = site().snapshots;
      const page = await tab(context, { as: IRIS });
      await current(page);
      assert.equal(site().snapshots, snapshots + 1, "built again from one snapshot");
      assert.equal((await inspect(page)).tables.cards, 3);
      assert.equal((await state(page)).saved, true);
      await page.close();
    });

    await check(engine, "a snapshot in pages, with writes between them, is shown once it is whole", async () => {
      await context.close();
      context = await launchPersistent(engine, profile);
      const evictor = await context.newPage();
      await evictor.goto(server.origin);
      await evictor.waitForFunction(() => Boolean(window.harness));
      await evictor.evaluate(() => window.harness.evict());
      await evictor.close();
      const [from, paged] = [site().version, site().paged];
      // Of rows already sent, and of ones to come: a page alone would show a mix.
      site().betweenPages = (page) => {
        if (page === 1) site().commit({ upsert: [["b", IRIS, "between 1", 0]] });
        if (page === 2) site().commit({ upsert: [["bb", IRIS, "between 2", 0]] });
        if (page === 3) site().commit({ remove: ["bb"] });
      };
      const page = await tab(context, { as: IRIS });
      await until(() => site().version === from + 3, "the pages were read").finally(() => (site().betweenPages = null));
      await current(page);
      assert.equal(site().paged, paged + 1, "in pages");
      assert.equal(await cardBody(page, "b"), "between 1");
      assert.equal((await inspect(page)).tables.cards, 3);
      const seen = await page.evaluate((name) => window.harness.statuses(name).map(({ version }) => version), BOARD);
      assert.deepEqual([...new Set(seen)], [null, from + 3], "a version before the last page's was shown");
      await page.close();
    });

    await check(engine, "a second person gets a replica of their own, and the first person's is deleted", async () => {
      const snapshots = site().snapshots;
      const omar = await tab(context, { as: OMAR });
      await current(omar);
      assert.equal(site().snapshots, snapshots + 1, "the second person's replica came from their own snapshot");
      assert.equal((await inspect(omar)).label, `${site().label(OMAR)}`, "labelled with the second person's role");
      await omar.close();
      const iris = await tab(context, { as: IRIS });
      await current(iris);
      assert.equal(site().snapshots, snapshots + 2, "the first person's replica was deleted when the second person's tab started");
      await iris.close();
    });

    await check(engine, "sign-out deletes the person's replicas", async () => {
      const page = await tab(context, { as: IRIS });
      await current(page);
      const how = await page.evaluate(() => window.harness.signOut());
      assert.equal(how, "holder");
      await page.close();
      const snapshots = site().snapshots;
      const again = await tab(context, { as: IRIS });
      await current(again);
      assert.equal(site().snapshots, snapshots + 1, "a snapshot again after sign-out");
      await again.close();
    });

    await check(engine, "a read-only view keeps its replica in memory", async () => {
      const page = await tab(context, { as: IRIS, viewAs: true });
      await current(page);
      assert.equal((await state(page)).saved, false);
      assert.equal((await inspect(page)).tables.cards, 3);
      await page.close();
    });

    await check(engine, "without SharedWorker the holding tab owns the socket, and the next tab takes over", async () => {
      await context.close();
      context = await launchPersistent(engine, profile);
      const sockets = site().sockets;
      const holder = await tab(context, { as: IRIS, noShared: true });
      await current(holder);
      const waiting = await tab(context, { as: IRIS, noShared: true });
      await wait(waiting, () => window.harness.state()?.status === "elsewhere");
      assert.deepEqual([(await state(holder)).status, (await state(holder)).holding], ["ready", true]);
      assert.equal(site().sockets, sockets + 1, "one socket, the holder's");
      const snapshots = site().snapshots;
      await holder.close();
      await wait(waiting, () => window.harness.state()?.holding === true);
      await current(waiting);
      assert.equal(site().sockets, sockets + 2, "the new holder opened its own socket");
      assert.equal(site().snapshots, snapshots, "and reopened the saved replica");
      await waiting.close();
    });

    /** An earlier visit (many-worker.ts), in a browser of its own. */
    const earlier = async (run, ...args) => {
      await context.close();
      context = await launchPersistent(engine, profile);
      const page = await context.newPage();
      await page.goto(server.origin);
      await page.waitForFunction(() => Boolean(window.harness));
      const answer = await page.evaluate(([name, given]) => window.harness[name](...given), [run, args]);
      await page.close();
      return answer;
    };

    await check(engine, "of more replicas than the browser gives files the last ones are saved, with any in which a write waits", async () => {
      await context.close();
      context = await launchPersistent(engine, profile);
      const page = await tab(context, { as: IRIS });
      await current(page);
      site().holdMutations = true;
      assert.equal((await write(page, "cards.setBody", { id: "b", body: "waits" })).local, true);
      await until(() => site().held.length === 1, "the object got the write");
      await page.close();
      const snapshots = site().snapshots;
      const at = Date.now();
      const filled = await earlier("fill", IRIS, 300);
      const took = Date.now() - at;
      assert.equal(filled.saved, true);
      assert.ok(filled.free >= 16, `the page has ${filled.free} handles left`);
      // The socket went with the browser: the object never ran it.
      site().held.length = 0;
      site().holdMutations = false;
      const again = await tab(context, { as: IRIS });
      await until(() => site().cards.get("b")[2] === "waits", "the saved write reached the object");
      // The worker before may still have as many files open.
      for (let reloads = 0; reloads < 5; reloads++) {
        await current(again);
        assert.deepEqual([(await state(again)).saved, site().snapshots], [true, snapshots], "from its own file");
        await again.reload();
        await begin(again, { as: IRIS });
      }
      await again.close();
      return `300 in ${(took / 1000).toFixed(1)} s`;
    });

    await check(engine, "a store that 0.3.0-beta.5 left with more files than the browser gives opens again", async () => {
      const { files } = await earlier("before", 260);
      assert.ok(files > 251, `${files} files`);
      // Nor did its next visit open it, where the browser gives fewer: on Linux, as in CI, WebKit gives more.
      if (engine === "webkit" && process.platform === "darwin") assert.equal((await earlier("before", 260)).opened, false);
      const snapshots = site().snapshots;
      const opened = Date.now();
      const page = await tab(context, { as: IRIS });
      await current(page);
      const ready = Date.now() - opened;
      assert.deepEqual([(await state(page)).saved, site().snapshots], [true, snapshots], "from its own file");
      assert.equal(await page.evaluate(() => window.harness.signOut()), "holder");
      await page.close();
      return `${files} files; ready in ${ready} ms`;
    });

    await check(engine, "as many replicas as can be open at once open again after the browser closed on them", async () => {
      const open = await earlier("openAll", IRIS, 130);
      assert.ok(open > 110, `${open} are open`);
      for (let visits = 0; visits < 2; visits++) assert.equal(await earlier("openAll", IRIS, 130), open);
      const page = await tab(context, { as: IRIS });
      await current(page);
      assert.equal(await page.evaluate(() => window.harness.signOut()), "holder");
      await page.close();
      return `${open} of 130`;
    });

    await check(engine, "a private window keeps the replica in memory where the browser refuses the private file system", async () => {
      const browser = await launchPrivate(engine);
      try {
        const page = await tab(await browser.newContext(), { as: IRIS });
        await current(page);
        const seen = await state(page);
        if (engine === "webkit") {
          // WebKit refuses the private file system in a private window (docs/limitations.md): the documented fallback.
          assert.equal(seen.saved, false, JSON.stringify(seen));
          assert.match(seen.fallback ?? "", /private file system refused/);
        } else assert.deepEqual([seen.saved, seen.fallback], [true, null], "Chromium and Firefox save replicas in a private window");
        assert.equal((await inspect(page)).tables.cards, 3);
        assert.equal((await query(page, "cards.mine")).local, true, "a replica in memory still answers queries");
        return seen.saved ? "saved" : `in memory: ${seen.fallback}`;
      } finally {
        await browser.close();
      }
    });

    await check(engine, "no page raised an error", async () => {
      assert.deepEqual(pageErrors, []);
    });
  } finally {
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}
