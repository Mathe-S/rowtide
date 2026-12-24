import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHarness } from "./build.mjs";
import { checks, enginesFrom, launchPersistent, until } from "./engines.mjs";
import { SCHEMA, startServer } from "./server.mjs";

/**
 * A deploy and a rollback with tabs open, in real browsers.
 *
 * Builds the harness twice, A and B, with different transport versions and
 * so different worker files. Serves A and opens two tabs; switches the
 * server to B (a deploy) and opens more while A's stay; switches back to A
 * (a rollback) and opens another; deploys B again with a write of A's
 * unanswered; then closes B's tabs. The server keeps the other build's
 * files, as docs/recovery.md asks of a deploy.
 *
 * Asserts that the build whose page opened last gets the replicas within
 * five seconds while the other's tabs stay open, that those tabs then read
 * `waiting`, use the server and are told that a watched query can't be answered, that no build lets go with a write waiting,
 * that no page raised an error, and that every write made in any tab reached
 * the object exactly once (instant where the tab's replica took it, else as
 * a confirmed write, as an application sends one).
 *
 * Twice: with both builds made from the sources, and with A made from the
 * release before, as it was published. There the object speaks protocol 1
 * until B's first tab has opened, and the replica's file is upgraded in
 * place by B with the write A left waiting. A can't read B's file: it takes
 * a new one (docs/recovery.md).
 *
 * Then a deploy that only adds a migration (build C): its shared worker is
 * A's file, so tabs of both builds are on one hub. Asserts that C's tab gets
 * the replica once the object is deployed, with what waited in A's, that only
 * A's tabs are told to reload, and that C's go on with the server through a
 * rollback of the object.
 *
 * `node test/browser/two-builds.mjs [--chromium] [--webkit] [--firefox]`
 * (default: all three, one at a time). `ROWTIDE_BROWSER_PORT` picks the port.
 */

const IRIS = "iris";
const BOARD = "shared-board";
/** A tab opened after a deploy has replicas within this long while the older build's tabs stay open. */
const HAND_OVER_MS = 5_000;
/** The schema version of build C (cards.ts). */
const MIGRATED = "2.00000000harness";
const engines = enginesFrom(process.argv);
const { results, check } = checks();
const work = mkdtempSync(path.join(os.tmpdir(), "rowtide-two-builds-"));
const started = Date.now();

let server;
try {
  const a = await buildHarness(path.join(work, "a"), { buildId: "a", transportVersion: 1 });
  const b = await buildHarness(path.join(work, "b"), { buildId: "b", transportVersion: 2 });
  const released = await buildHarness(path.join(work, "released"), { buildId: "a", transportVersion: 1, previous: true });
  const workers = (dir) => readdirSync(path.join(dir, "assets")).filter((name) => /^(shared|sqlite)-worker-/.test(name));
  assert.equal(workers(a).length, 2);
  assert.equal(workers(a).filter((name) => workers(b).includes(name)).length, 0, "the two builds share a worker file");
  const c = await buildHarness(path.join(work, "c"), { buildId: "c", transportVersion: 1, migrations: 2 });
  const [sharedInC, ...others] = workers(c).filter((name) => workers(a).includes(name));
  assert.ok(sharedInC?.startsWith("shared-worker-") && !others.length, "build C should have A's shared worker and an SQLite worker of its own");
  server = await startServer({ dirs: [a], port: Number(process.env.ROWTIDE_BROWSER_PORT ?? 0), cards: [["a", IRIS, "plum", 0]] });
  for (const engine of engines) {
    server.reset();
    server.serve([a]);
    const at = Date.now();
    await runEngine(engine, { a, b });
    server.reset();
    server.serve([released]);
    await runEngine(engine, { a: released, b, previous: true });
    server.reset();
    server.serve([a]);
    await runMigration(engine, { a, c });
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

/** What the runs do with their pages, and what came of it. */
function driver() {
  const site = () => server.object(BOARD);
  const pageErrors = [];
  /** Every card a tab created, with how it was sent. */
  const made = [];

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
  const current = (page, timeout = 15_000) =>
    page.waitForFunction(
      ([name, at]) => {
        const seen = window.harness.status(name);
        return window.harness.state()?.status === "ready" && seen?.phase === "current" && seen.version === at;
      },
      [BOARD, site().version],
      { timeout, polling: 20 },
    );
  const watch = (page) => page.evaluate((name) => window.harness.watch(name, "cards.mine", {}), BOARD);
  /** The last answer the tab's watched query gave. */
  const lastWatched = async (page) => (await page.evaluate(() => window.harness.watched())).at(-1);
  /** The tab's replica is another build's now: its status says so, and its reads and writes go to the server. */
  const steppedAside = async (page) => {
    await until(async () => (await state(page)).status === "waiting", "the other build's tab never let the replicas go", HAND_OVER_MS);
    assert.equal((await state(page)).holding, false);
    const read = await query(page, "cards.mine");
    assert.deepEqual([read.local, read.reason], [false, "not-ready"]);
  };
  /** Creates a card from `page` as an application would: instant where the replica takes it, else confirmed. */
  async function create(page, label) {
    const id = randomUUID();
    const sent = await page.evaluate(([name, card, body]) => window.harness.writeAnyway(name, "cards.create", { id: card, body }), [BOARD, id, label]);
    if (sent.path === "confirmed") assert.equal(sent.status, 200, `the confirmed write was refused: ${JSON.stringify(sent.answer)}`);
    made.push({ id, label, path: sent.path, reason: sent.reason ?? null });
    return sent;
  }
  const createdBy = async (page, label) => {
    const sent = await create(page, label);
    return sent.path === "confirmed" ? `confirmed: ${sent.reason}` : sent.path;
  };
  const holds = (page, card) =>
    page.waitForFunction(
      async ([name, id]) => (await window.harness.query(name, "cards.get", { id })).value?.id === id,
      [BOARD, card],
      { timeout: 15_000, polling: 50 },
    );

  return { tab, state, status, query, current, watch, lastWatched, steppedAside, createdBy, holds, made, pageErrors };
}

/** What must hold once a run is over. */
async function afterwards(engine, { made, pageErrors }) {
  const site = () => server.object(BOARD);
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
}

async function runEngine(engine, { a, b, previous = false }) {
  const site = () => server.object(BOARD);
  const profile = mkdtempSync(path.join(work, `${engine}-`));
  const driven = driver();
  const { tab, state, status, query, current, watch, lastWatched, steppedAside, createdBy, holds, made } = driven;
  console.log(`\n${engine}${previous ? ", from the release before" : ""}`);
  if (previous) site().speaks = 1;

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
      for (const page of [a1, a2]) await watch(page);
      await until(async () => (await lastWatched(a1))?.local && (await lastWatched(a2))?.local, "the watched queries never answered");
      for (const page of [a1, a2]) assert.equal(await createdBy(page, "before the deploy"), "instant");
    });

    let b1;
    let b2;
    await check(engine, "a deploy: a tab of build B has replicas within five seconds while build A's tabs stay open", async () => {
      if (!a1 || !a2) throw new Error("needs the tabs above");
      server.serve([b, a]);
      b1 = await tab(context, "b");
      const at = Date.now();
      await current(b1, HAND_OVER_MS);
      const took = Date.now() - at;
      assert.equal((await state(b1)).holding, true);
      assert.equal((await state(b1)).saved, true, "the newer tab holds the replicas in memory");
      for (const card of made) await holds(b1, card.id);
      for (const page of [a1, a2]) {
        await steppedAside(page);
        // The release before gives a watched query nothing here.
        if (!previous) await until(async () => (await lastWatched(page)).reason === "not-ready", "a watched query kept the answer of a replica that went");
        assert.equal(await createdBy(page, "an older tab after the deploy"), "confirmed: not-ready");
      }
      // The object is deployed after the pages.
      site().speaks = 2;
      b2 = await tab(context, "b");
      await current(b2);
      for (const page of [b1, b2]) assert.equal(await createdBy(page, "a newer tab"), "instant");
      for (const card of made) await holds(b2, card.id);
      return `after ${took} ms`;
    });

    await check(engine, "the older tabs don't take the replicas back", async () => {
      if (!b1 || !b2) throw new Error("needs the tabs above");
      const before = (await b1.evaluate((name) => window.harness.statuses(name), BOARD)).length;
      await a1.bringToFront();
      // Longer than a tab's first asks for the replicas.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      assert.equal((await state(b1)).holding, true);
      const after = await b1.evaluate((name) => window.harness.statuses(name), BOARD);
      assert.deepEqual(after.slice(before).filter((seen) => seen.phase === "waiting"), []);
      for (const page of [a1, a2]) await steppedAside(page);
    });

    let a3;
    await check(engine, "a rollback: a tab of build A opened now takes the replicas from build B's tabs", async () => {
      if (!b1 || !b2) throw new Error("needs the tabs above");
      server.serve([a, b]);
      a3 = await tab(context, "a");
      await current(a3, HAND_OVER_MS);
      // It joins A's hub, so A's older tabs have replicas again.
      for (const page of [a1, a2]) await current(page);
      for (const page of [b1, b2]) await steppedAside(page);
      if (!previous)
        for (const page of [a1, a2]) {
          const now = JSON.stringify((await query(page, "cards.mine")).value);
          await until(async () => JSON.stringify((await lastWatched(page)).value) === now, "a watched query never followed the replica that came back");
        }
      assert.equal(await createdBy(a3, "after the rollback"), "instant");
      assert.equal(await createdBy(b1, "a newer tab after the rollback"), "confirmed: not-ready");
      for (const card of made) await holds(a3, card.id);
    });

    let b3;
    await check(engine, "a write waits for its answer: build A lets go only after it, and a tab of build B asks the server meanwhile", async () => {
      if (!a3) throw new Error("needs the tabs above");
      site().holdMutations = true;
      assert.equal(await createdBy(a1, "unanswered at the deploy"), "instant");
      await until(() => site().held.length === 1, "the object got the held write");
      server.serve([b, a]);
      b3 = await tab(context, "b");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const seen = { state: await state(b3), status: await status(b3), query: await query(b3, "cards.mine") };
      assert.equal(seen.state.status, "waiting", JSON.stringify(seen));
      assert.equal(seen.status.phase, "waiting", JSON.stringify(seen));
      assert.deepEqual([seen.query.local, seen.query.reason], [false, "not-ready"]);
      assert.equal(await createdBy(b3, "a newer tab behind a waiting write"), "confirmed: not-ready");
      assert.equal((await state(a1)).status, "ready", "build A let the replicas go with a write waiting");
      site().release();
      await current(b3, HAND_OVER_MS);
      assert.deepEqual((await a1.evaluate(() => window.harness.settled())).at(-1), previous ? { ok: true } : { outcome: "confirmed" });
      for (const page of [a1, a2, a3]) await steppedAside(page);
      for (const card of made) await holds(b3, card.id);
    });

    // The release before can't read the file of this one, so there it is A that leaves the write.
    const [leaving, staying] = previous ? ["A", "B"] : ["B", "A"];
    await check(engine, `build ${leaving}'s tabs close: build ${staying}'s take the replicas back, with the write ${leaving} left waiting`, async () => {
      if (!b1 || !b2 || !b3) throw new Error("needs the tabs above");
      let left = [b1, b2, b3];
      let stay = [a1, a2, a3];
      if (previous) {
        server.serve([a, b]);
        const a4 = await tab(context, "a");
        await current(a4, HAND_OVER_MS);
        [left, stay] = [[a1, a2, a3, a4], left];
      }
      site().holdMutations = true;
      // A write the object holds unanswered when the last tab closes: the replica's file keeps it for the next holder.
      assert.equal(await createdBy(left.at(-1), `left waiting by build ${leaving}`), "instant");
      await until(() => site().held.length === 1, "the object got the held write");
      const { snapshots } = site();
      for (const page of left) await page.close();
      site().held.length = 0;
      site().holdMutations = false;
      await until(() => site().cards.has(made.at(-1).id), `the write build ${leaving} left waiting never reached the object`);
      for (const page of stay) {
        await until(async () => (await status(page)).phase === "current" && (await state(page)).status === "ready", `a tab of build ${staying} never became current`);
        await page.waitForFunction(async (name) => (await window.harness.inspect(name)).writes.length === 0, BOARD, { timeout: 15_000 });
        assert.equal(await createdBy(page, `build ${staying} holds again`), "instant");
      }
      assert.equal(site().snapshots, snapshots, "the replica was built again");
      for (const card of made) for (const page of stay) await holds(page, card.id);
    });

    await afterwards(engine, driven);
  } finally {
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}

/** A deploy that only adds a migration: tabs of both builds on one hub. */
async function runMigration(engine, { a, c }) {
  const site = () => server.object(BOARD);
  const profile = mkdtempSync(path.join(work, `${engine}-`));
  const driven = driver();
  const { tab, state, status, query, current, createdBy, holds, made } = driven;
  const reloads = (page) => page.evaluate(() => window.harness.reloads());
  const toldToReload = async (page) => {
    await until(async () => (await state(page)).ended === "reload", "an older tab was never told to reload", HAND_OVER_MS);
    assert.deepEqual([(await status(page)).phase, await reloads(page)], ["reload", 1]);
  };
  console.log(`\n${engine}, a deploy that only adds a migration`);
  const context = await launchPersistent(engine, profile);
  try {
    let a1;
    let a2;
    let c1;
    await check(engine, "the pages are deployed first: build A's tabs keep the replica, and build C's uses the server", async () => {
      a1 = await tab(context, "a");
      await current(a1);
      a2 = await tab(context, "a");
      await current(a2);
      server.serve([c, a]);
      c1 = await tab(context, "c");
      await until(async () => (await state(c1)).status === "ready", "build C's tab isn't on build A's hub");
      assert.equal((await status(c1)).phase, "waiting");
      const read = await query(c1, "cards.mine");
      assert.deepEqual([read.local, read.reason], [false, "not-ready"]);
      assert.equal(await createdBy(c1, "a newer tab before the object is deployed"), "confirmed: not-ready");
      for (const page of [a1, a2]) assert.equal(await createdBy(page, "an older tab before the object is deployed"), "instant");
      assert.equal((await state(a1)).holding, true);
    });

    let c2;
    await check(engine, "the object is deployed: build C's tab has the replica, with the write that waited, and only build A's reload", async () => {
      if (!c1) throw new Error("needs the tabs above");
      site().holdMutations = true;
      assert.equal(await createdBy(a2, "unanswered at the deploy"), "instant");
      await until(() => site().held.length === 1, "the object got the held write");
      const at = Date.now();
      site().deploy(MIGRATED);
      await until(async () => (await status(c1)).phase === "current" && (await state(c1)).holding, "build C's tab never had the replica", HAND_OVER_MS);
      const took = Date.now() - at;
      for (const page of [a1, a2]) await toldToReload(page);
      assert.deepEqual((await a2.evaluate(() => window.harness.settled())).at(-1), { outcome: "kept" });
      await until(() => site().cards.has(made.at(-1).id), "the write that waited never reached the object");
      c2 = await tab(context, "c");
      await current(c2);
      for (const page of [c1, c2]) {
        assert.equal(await createdBy(page, "a newer tab"), "instant");
        assert.deepEqual([(await state(page)).ended, (await state(page)).saved, await reloads(page)], [null, true, 0]);
      }
      for (const card of made) for (const page of [c1, c2]) await holds(page, card.id);
      return `after ${took} ms`;
    });

    await check(engine, "an older tab that reloads gets build C, and one opened from a cache is told to reload", async () => {
      if (!c2) throw new Error("needs the tabs above");
      await a2.close();
      a2 = await tab(context, "c");
      await current(a2);
      server.serve([a, c]);
      const cached = await tab(context, "a");
      await toldToReload(cached);
      await cached.close();
      for (const page of [c1, c2, a2]) assert.deepEqual([(await status(page)).phase, await reloads(page)], ["current", 0]);
    });

    await check(engine, "a rollback: a tab of build A gets the replica, and no tab of build C is told to reload", async () => {
      if (!c2) throw new Error("needs the tabs above");
      site().deploy(SCHEMA);
      const a3 = await tab(context, "a");
      await until(async () => (await status(a3)).phase === "current" && (await state(a3)).holding, "build A's tab never had the replica");
      assert.equal(await createdBy(a3, "after the rollback"), "instant");
      for (const page of [c1, c2, a2]) {
        assert.deepEqual([(await status(page)).phase, await reloads(page)], ["waiting", 0]);
        assert.equal(await createdBy(page, "a newer tab after the rollback"), "confirmed: not-ready");
      }
      for (const card of made) await holds(a3, card.id);
    });

    await afterwards(engine, driven);
  } finally {
    await context.close().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}
