import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/**
 * `pnpm bench:browser`: how long a person waits, in Chromium, with the
 * package installed as an application has it, about two minutes.
 *
 *   pnpm bench:browser --rows 10000 --out new.json
 *
 * Two people, each in a browser profile of their own with a replica saved on
 * disk, and one local Durable Object (`wrangler dev`) with this many rows.
 * All of it is on one machine: a real server adds the way there and back to
 * whatever says "from the server".
 *
 * A time ends when the page's HTML has the change (a MutationObserver sees
 * it), before the screen paints it.
 */

const { values: options } = parseArgs({ options: { rows: { type: "string", default: "10000" }, runs: { type: "string", default: "200" }, visits: { type: "string", default: "10" }, out: { type: "string" } } });
const [rows, runs, visits] = [options.rows, options.runs, options.visits].map(Number);
const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), "rowtide-bench-"));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, CI: "1" } });

const times = {};
const round = (ms) => Number(ms.toPrecision(3));
const keep = (name, all) => {
  const sorted = [...all].sort((a, b) => a - b);
  const at = (part) => round(sorted[Math.min(sorted.length - 1, Math.floor(part * sorted.length))]);
  times[name] = { runs: sorted.length, p50: at(0.5), p95: at(0.95) };
  console.log(`${name.padEnd(70)} ${String(times[name].p50).padStart(8)} ${String(times[name].p95).padStart(8)}  (${sorted.length})`);
};

let stop = async () => undefined;
try {
  console.log("Packing the package and building the page …");
  run("node", ["scripts/check.mjs", "--build"], root);
  run("pnpm", ["pack", "--pack-destination", dir], root);
  const tarball = readdirSync(dir).find((name) => name.endsWith(".tgz"));
  for (const part of ["package.json", "sign-in", "verify"]) cpSync(path.join(root, "examples", part), path.join(dir, part), { recursive: true });
  cpSync(path.join(root, "test/bench/browser"), path.join(dir, "bench"), { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  manifest.dependencies["@rowtide/sync"] = `file:./${tarball}`;
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  run("pnpm", ["install", "--no-frozen-lockfile"], dir);
  run("pnpm", ["exec", "vite", "build", "bench"], dir);

  const { freePort, profiles, startWorker, until } = await import(pathToFileURL(path.join(dir, "verify/harness.mjs")));
  const { chromium } = await import(pathToFileURL(path.join(dir, "node_modules/playwright/index.mjs")));
  const worker = await startWorker("bench", await freePort());
  const people = profiles(chromium);
  const { connectionTo } = await import(pathToFileURL(path.join(dir, "node_modules/@rowtide/sync/dist/testing/index.js")));
  const connection = await connectionTo(worker.origin);
  stop = async () => {
    await people.close();
    await connection.close();
    await worker.stop();
  };

  const token = await (await fetch(`${worker.origin}/api/login`, { method: "POST", body: "ann" })).text();
  for (let from = 0; from < rows; from += 1_000) {
    const response = await fetch(`${worker.origin}/live/bench/list/call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: "fill", args: { from, count: Math.min(1_000, rows - from) }, mutationId: crypto.randomUUID() }),
    });
    if (!response.ok) throw new Error(`Filling the object answered ${response.status}: ${await response.text()}`);
  }

  /** Before the page's own code: when the first 50 rows are there from the replica, counted from the visit's start. */
  const watchFirst = () => {
    new MutationObserver((_changes, observer) => {
      const list = document.querySelector("ul");
      if (list?.dataset.from !== "replica" || list.children.length < 50) return;
      observer.disconnect();
      window.firstRows = performance.now();
    }).observe(document, { subtree: true, childList: true, attributes: true });
  };
  const visit = async (context, person, origin = worker.origin) => {
    const page = await context.newPage();
    await page.addInitScript(watchFirst);
    await page.goto(`${origin}/?person=${person}`);
    const took = await (await page.waitForFunction(() => window.firstRows, null, { timeout: 60_000 })).jsonValue();
    await page.waitForFunction(() => document.querySelector("ul").dataset.phase === "current");
    return { page, took };
  };

  console.log(`\n${"".padEnd(70)}${"p50 ms".padStart(9)}${"p95 ms".padStart(9)}  (runs)`);
  const firsts = [];
  for (let n = 0; n < Math.min(visits, 5); n++) {
    const context = await people.newContext();
    firsts.push((await visit(context, `new-${n}`)).took);
    await context.close();
  }
  keep(`first visit: ${rows} rows fetched and saved, 50 shown`, firsts);

  const [annContext, bobContext] = [await people.newContext(), await people.newContext()];
  // Ann's connection can be cut.
  let ann = (await visit(annContext, "ann", connection.origin)).page;
  const bob = (await visit(bobContext, "bob")).page;
  const again = [];
  for (let n = 0; n < visits; n++) {
    await ann.close();
    const next = await visit(annContext, "ann", connection.origin);
    ann = next.page;
    again.push(next.took);
  }
  keep(`later visit: 50 of ${rows} saved rows shown`, again);

  keep(
    `read one of ${rows} rows by key from the replica`,
    await ann.evaluate(async ([runs, rows]) => {
      const took = [];
      for (let n = 0; n < runs; n++) {
        const start = performance.now();
        const answer = await window.replica.query("one", { id: `item-${(n * 7919) % rows}` });
        took.push(performance.now() - start);
        if (!answer.local || !answer.value) throw new Error(`Not answered by the replica: ${JSON.stringify(answer)}`);
      }
      return took;
    }, [runs, rows]),
  );

  /** Clicks one row after another, and times each until `done` changed in the page. */
  const clicks = (page, runs) =>
    page.evaluate(async (runs) => {
      const took = [];
      for (let n = 0; n < runs; n++) {
        const row = document.getElementById(`item-${n % 50}`);
        const changed = new Promise((resolve) => new MutationObserver((_c, observer) => (observer.disconnect(), resolve(performance.now()))).observe(row, { attributes: true, attributeFilter: ["data-done"] }));
        const start = performance.now();
        row.querySelector("button").click();
        took.push((await changed) - start);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return took;
    }, runs);
  const settled = () => until(() => ann.evaluate(() => document.querySelector("ul").dataset.waiting === "0"), "the writes were never confirmed");
  keep("from a click to the row changed in the page, online", await clicks(ann, runs));
  await settled();

  // One write at a time: from the click in one browser to the row changed in the other. One machine, so one clock.
  const across = [];
  for (let n = 0; n < Math.min(runs, 100); n++) {
    const id = `item-${n % 50}`;
    const heard = bob.evaluate((id) => new Promise((resolve) => new MutationObserver((_c, observer) => (observer.disconnect(), resolve(performance.timeOrigin + performance.now()))).observe(document.getElementById(id), { attributes: true, attributeFilter: ["data-done"] })), id);
    await bob.evaluate(() => undefined);
    const start = await ann.evaluate((id) => (document.getElementById(id).querySelector("button").click(), performance.timeOrigin + performance.now()), id);
    across.push((await heard) - start);
  }
  keep("from a click to the row changed in another person's browser", across);
  await settled();

  const shown = async (page) => JSON.stringify(await page.evaluate(() => window.replica.query("first", null).then(({ value }) => value)));
  await annContext.setOffline(true);
  connection.cut();
  // An odd number for some rows, so that the end isn't the start.
  const offline = 125;
  keep("from a click to the row changed in the page, offline", await clicks(ann, offline));
  const waiting = await ann.evaluate(() => Number(document.querySelector("ul").dataset.waiting));
  if (waiting !== offline || (await shown(ann)) === (await shown(bob))) throw new Error(`It wasn't offline: ${waiting} of ${offline} writes wait`);
  connection.restore();
  const sent = ann.evaluate(
    () =>
      new Promise((resolve) => {
        const list = document.querySelector("ul");
        addEventListener("online", () => {
          const start = performance.now();
          new MutationObserver((_c, observer) => list.dataset.waiting === "0" && (observer.disconnect(), resolve(performance.now() - start))).observe(list, { attributes: true });
        }, { once: true });
      }),
  );
  await ann.evaluate(() => undefined);
  await annContext.setOffline(false);
  keep(`back online: ${waiting} waiting writes sent and confirmed`, [await sent]);
  await until(async () => (await shown(ann)) === (await shown(bob)), "the two replicas never became the same");
  console.log("Both replicas show the same rows at the end.");

  if (options.out) {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const about = {
      version: JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version,
      commit: git("describe", "--always", "--dirty", "--exclude", "*"),
      browser: `Chromium ${await chromium.launch().then(async (browser) => (await browser.close(), browser.version()))}`,
      machine: `${os.cpus()[0].model}, ${process.platform} ${process.arch}`,
      at: new Date().toISOString(),
      rows,
    };
    writeFileSync(options.out, `${JSON.stringify({ ...about, times }, null, 2)}\n`);
  }
} finally {
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
