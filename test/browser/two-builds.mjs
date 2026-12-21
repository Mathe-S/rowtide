import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHarness } from "./build.mjs";
import { checks, enginesFrom, launchPersistent, until } from "./engines.mjs";
import { startServer } from "./server.mjs";

/**
 * A deploy and a rollback with tabs open, in real browsers.
 *
 * Builds the harness twice, A and B, with different transport versions and
 * so different worker files. Serves A and opens two tabs; switches the
 * server to B (a deploy) and opens two more while A's stay; switches back to
 * A (a rollback) and opens another; then closes A's tabs, so a tab of B
 * takes the replicas over. The server keeps the other build's files, as
 * docs/recovery.md asks of a deploy.
 *
 * Asserts that no page raised an error, that every write made in any tab
 * reached the object exactly once (instant where the tab's replica took
 * it, else as a confirmed write, as an application sends one), and records
 * what a tab of the newer build sees while a tab of the older one holds the
 * replicas.
 *
 * `node test/browser/two-builds.mjs [--chromium] [--webkit] [--firefox]`
 * (default: all three, one at a time). `ROWTIDE_BROWSER_PORT` picks the port.
 */

const IRIS = "iris";
const BOARD = "shared-board";
const engines = enginesFrom(process.argv);
const { results, check } = checks();
const work = mkdtempSync(path.join(os.tmpdir(), "rowtide-two-builds-"));
const started = Date.now();

let server;
try {
  const a = await buildHarness(path.join(work, "a"), { buildId: "a", transportVersion: 1 });
  const b = await buildHarness(path.join(work, "b"), { buildId: "b", transportVersion: 2 });
  const workers = (dir) => readdirSync(path.join(dir, "assets")).filter((name) => /^(shared|sqlite)-worker-/.test(name));
  assert.equal(workers(a).length, 2);
  assert.equal(workers(a).filter((name) => workers(b).includes(name)).length, 0, "the two builds share a worker file");
  server = await startServer({ dirs: [a], port: Number(process.env.ROWTIDE_BROWSER_PORT ?? 0), cards: [["a", IRIS, "plum", 0]] });
  for (const engine of engines) {
    server.reset();
    server.serve([a]);
    const at = Date.now();
    await runEngine(engine, { a, b });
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

async function runEngine(engine, { a, b }) {
  const site = () => server.object(BOARD);
  const profile = mkdtempSync(path.join(work, `${engine}-`));
  const pageErrors = [];
  /** Every card a tab created, with how it was sent. */
  const made = [];
  console.log(`\n${engine}`);

  async function tab(context, build) {
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(`${build}: ${error.message}`));
    await page.goto(server.origin);
    await page.waitForFunction(() => Boolean(window.harness));
    assert.equal((await page.evaluate(() => window.harness.build())).build, build, "the server served the other build");
    await page.evaluate((as) => window.harness.start({ as }), IRIS);
    await page.evaluate((name) => window.harness.open(name), BOARD);
    return page;
  }
  const state = (page) => page.evaluate(() => window.harness.state());
  const status = (page) => page.evaluate((name) => window.harness.status(name), BOARD);
  const query = (page, method, args = {}) => page.evaluate(([name, given, values]) => window.harness.query(name, given, values), [BOARD, method, args]);
  const current = (page) =>
    page.waitForFunction(
      ([name, at]) => {
        const seen = window.harness.status(name);
        return seen?.phase === "current" && seen.version === at;
      },
      [BOARD, site().version],
      { timeout: 15_000, polling: 20 },
    );
  /** Creates a card from `page` as an application would: instant where the replica takes it, else confirmed. */
  async function create(page, label) {
    const id = randomUUID();
    const sent = await page.evaluate(([name, card, body]) => window.harness.writeAnyway(name, "cards.create", { id: card, body }), [BOARD, id, label]);
    if (sent.path === "confirmed") assert.equal(sent.status, 200, `the confirmed write was refused: ${JSON.stringify(sent.answer)}`);
    made.push({ id, label, path: sent.path, reason: sent.reason ?? null });
    return sent;
  }
  const holds = (page, card) =>
    page.waitForFunction(
      async ([name, id]) => (await window.harness.query(name, "cards.get", { id })).value?.id === id,
      [BOARD, card],
      { timeout: 15_000, polling: 50 },
    );

  let context = await launchPersistent(engine, profile);
  try {
    let a1;
    let a2;
    await check(engine, "build A: two tabs share the replicas and write", async () => {
      a1 = await tab(context, "a");
      await current(a1);
      a2 = await tab(context, "a");
      await current(a2);
      assert.equal((await state(a1)).holding, true);
      for (const page of [a1, a2]) assert.equal((await create(page, "before the deploy")).path, "instant");
    });

    let b1;
    let b2;
    await check(engine, "a deploy: tabs of build B open while build A's stay, and what they see behind A's holder", async () => {
      if (!a1 || !a2) throw new Error("needs the tabs above");
      server.serve([b, a]);
      b1 = await tab(context, "b");
      b2 = await tab(context, "b");
      // Long enough for a tab that could become current to do so.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const seen = { state: await state(b1), status: await status(b1), query: await query(b1, "cards.mine") };
      // Phase 6 changes this: today a tab of the newer build behind a holder of the older one gets no replica.
      // Its shared worker is another file, so another hub, and the holder lock is every build's: it waits for
      // A's tabs to close, its queries answer not-ready (the host asks the server) and its writes go confirmed.
      assert.equal(seen.state.status, "waiting", JSON.stringify(seen));
      assert.equal(seen.state.holding, false);
      assert.equal(seen.status.phase, "waiting", JSON.stringify(seen));
      assert.deepEqual([seen.query.local, seen.query.reason], [false, "not-ready"]);
      for (const page of [b1, b2]) {
        const sent = await create(page, "a newer tab behind an older holder");
        // Phase 6 changes this.
        assert.deepEqual([sent.path, sent.reason], ["confirmed", "not-ready"]);
      }
      // The older tabs stay current and keep writing instantly; they hear the newer tabs' confirmed writes.
      for (const page of [a1, a2]) assert.equal((await create(page, "an older tab after the deploy")).path, "instant");
      for (const card of made) await holds(a2, card.id);
      return `the newer tab: ${seen.state.status}, replica ${seen.status.phase}, queries ${seen.query.reason}`;
    });

    let a3;
    await check(engine, "a rollback: a tab of build A opens while both builds' tabs stay", async () => {
      if (!a1 || !b1) throw new Error("needs the tabs above");
      server.serve([a, b]);
      a3 = await tab(context, "a");
      // It joins A's hub, whose holder is still A's tab.
      await current(a3);
      assert.equal((await create(a3, "after the rollback")).path, "instant");
      assert.equal((await status(b1)).phase, "waiting", "the newer tab got a replica behind the older holder"); // Phase 6 changes this
      assert.equal((await create(b1, "a newer tab after the rollback")).path, "confirmed"); // Phase 6 changes this
      for (const card of made) await holds(a3, card.id);
    });

    await check(engine, "build A's tabs close: a tab of build B takes the replicas over and catches up", async () => {
      if (!a1 || !a2 || !a3 || !b1 || !b2) throw new Error("needs the tabs above");
      site().holdMutations = true;
      // A write the object holds unanswered when A's last tab closes: the replica's file keeps it for the next holder.
      assert.equal((await create(a1, "left waiting by build A")).path, "instant");
      await until(() => site().held.length === 1, "the object got the held write");
      for (const page of [a1, a2, a3]) await page.close();
      site().held.length = 0;
      site().holdMutations = false;
      const holder = await Promise.race([
        b1.waitForFunction(() => window.harness.state()?.holding === true, null, { timeout: 15_000 }).then(() => b1),
        b2.waitForFunction(() => window.harness.state()?.holding === true, null, { timeout: 15_000 }).then(() => b2),
      ]);
      for (const page of [b1, b2]) {
        await until(async () => (await status(page)).phase === "current", "a tab of build B never became current", 15_000);
        await page.waitForFunction(async (name) => (await window.harness.inspect(name)).writes.length === 0, BOARD, { timeout: 15_000 });
      }
      for (const page of [b1, b2]) assert.equal((await create(page, "build B holds")).path, "instant");
      for (const card of made) for (const page of [b1, b2]) await holds(page, card.id);
      return `${holder === b1 ? "the first" : "the second"} tab of build B took the replicas`;
    });

    await check(engine, "a rollback while build B holds: a tab of build A waits behind the newer holder", async () => {
      if (!b1) throw new Error("needs the tabs above");
      server.serve([a, b]);
      const a4 = await tab(context, "a");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      // Phase 6 changes this: the same wait as a newer tab's, the other way round.
      assert.equal((await status(a4)).phase, "waiting");
      assert.equal((await state(a4)).status, "waiting");
      const sent = await create(a4, "an older tab behind a newer holder");
      assert.deepEqual([sent.path, sent.reason], ["confirmed", "not-ready"]); // Phase 6 changes this
      await holds(b1, made.at(-1).id);
      await a4.close();
    });

    await check(engine, "every write reached the object exactly once", async () => {
      await until(() => made.every((card) => site().cards.has(card.id)), "a write never reached the object");
      const runs = site().runs;
      for (const card of made) {
        const mine = runs.filter((run) => run.card === card.id);
        assert.deepEqual(
          mine.map((run) => run.ok),
          [true],
          `"${card.label}" (${card.path}) ran ${JSON.stringify(mine)}`,
        );
      }
      const ids = runs.filter((run) => run.ok).map((run) => run.mutation);
      assert.equal(new Set(ids).size, ids.length, "a mutation ID ran twice");
      const paths = made.reduce((count, card) => ({ ...count, [card.path]: (count[card.path] ?? 0) + 1 }), {});
      return `${made.length} writes: ${JSON.stringify(paths)}`;
    });

    await check(engine, "no page raised an error", async () => {
      assert.deepEqual(pageErrors, []);
    });
  } finally {
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}
