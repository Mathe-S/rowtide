import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildSimulation } from "./build.mjs";
import { MUTANTS } from "./mutants.mjs";
import { shrink } from "./shrink.mjs";

/**
 * `pnpm sim`: devices and a server under a made-up clock and network, with
 * faults (run.mjs says what must hold).
 *
 *   pnpm sim                    1,000 runs: seeds 1 to 500, and 500 new ones
 *   pnpm sim --runs 20000       more of the same
 *   pnpm sim --minutes 60       new seeds for an hour
 *   pnpm sim --seed 223         one run; a failing one is shortened and told step by step
 *   pnpm sim --plan <file>      a shortened run again
 *   pnpm sim --mutants          breaks the engine on purpose (mutants.mjs) and expects each to be caught
 *
 * Seeds run in as many processes as there are cores, less one. A failure
 * prints its seed, the commit and the shortest steps that still show it.
 */

const { values: options } = parseArgs({
  options: {
    runs: { type: "string", default: "1000" },
    minutes: { type: "string" },
    seed: { type: "string" },
    plan: { type: "string" },
    mutants: { type: "boolean", default: false },
    workers: { type: "string", default: String(Math.max(1, availableParallelism() - 1)) },
    // A child's: the seeds it runs, as JSON.
    child: { type: "string" },
  },
});
const self = fileURLToPath(import.meta.url);
const kept = path.join(path.dirname(self), "../../node_modules/.cache/rowtide-simulation/failures");

// ---- Many runs -----------------------------------------------------------------------

async function many() {
  const file = await buildSimulation();
  const workers = Number(options.workers);
  const runs = Number(options.runs);
  const fresh = randomInt(1_000_000, 2 ** 40);
  const until = options.minutes ? Date.now() + Number(options.minutes) * 60_000 : null;
  const known = until ? 0 : Math.ceil(runs / 2);
  const ranges = [
    { from: 1, count: known },
    { from: fresh, count: until ? null : runs - known },
  ];
  console.log(until ? `New seeds from ${fresh} for ${options.minutes} minutes` : `Seeds 1 to ${known}, and ${runs - known} new ones from ${fresh}`);
  const { failures, counts, ran, ms } = await inChildren(file, ranges, workers, { until });
  console.log(`${ran} runs in ${Math.round(ms / 1000)} s: ${summary(counts)}`);
  const never = ran >= 1000 ? Object.entries(counts).filter(([, count]) => count === 0) : [];
  if (never.length) {
    console.error(`These never happened, so nothing was shown of them: ${never.map(([name]) => name).join(", ")}`);
    process.exitCode = 1;
  }
  if (!failures.length) return;
  process.exitCode = 1;
  console.error(`${failures.length} failed: ${failures.slice(0, 20).map(({ seed, problem }) => `${seed} (${problem[0]})`).join(", ")}`);
  // One of each kind: the others are mostly the same.
  const kinds = new Map(failures.map((failure) => [failure.problem[0], failure]));
  for (const { seed } of [...kinds.values()].slice(0, 3)) await tell(file, seed);
}

function summary(counts) {
  return Object.entries(counts)
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
}

/** Spreads ranges of seeds over child processes. `find`: stop at the first failure of one of these kinds. `only`: run this plan instead of a seed's. */
async function inChildren(file, ranges, workers, { until = null, find = null, only = null } = {}) {
  const started = performance.now();
  const failures = [];
  const counts = {};
  let ran = 0;
  const found = new AbortController();
  await Promise.all(
    Array.from({ length: workers }, async (_, at) => {
      const out = await lines([self, "--child", JSON.stringify({ file, ranges, at, workers, until, find, only })], found.signal);
      if (find && out.some((line) => line.problem && find.includes(line.problem[0]))) found.abort();
      for (const line of out) {
        if (line.seed !== undefined) failures.push(line);
        else {
          ran += line.ran;
          for (const [name, count] of Object.entries(line.counts)) counts[name] = (counts[name] ?? 0) + count;
        }
      }
    }),
  );
  failures.sort((a, b) => a.seed - b.seed);
  return { failures, counts, ran, ms: performance.now() - started };
}

function lines(args, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve([]);
    const run = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
    signal.addEventListener("abort", () => run.kill());
    let out = "";
    run.stdout.on("data", (data) => (out += data));
    run.on("close", (code) => {
      if (code !== 0 && !signal.aborted) return reject(new Error(`A run's process ended with ${code}`));
      resolve(out.split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    });
  });
}

async function child({ file, ranges, at, workers, until, find, only }) {
  const { plan, simulate } = await import(file);
  const totals = {};
  let ran = 0;
  const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
  for (const { from, count } of ranges) {
    for (let next = at; (count === null || next < count) && (until === null || Date.now() < until); next += workers) {
      const seed = from + next;
      const { problem, counts, done } = await run(simulate, only ?? plan(seed));
      ran++;
      for (const [name, value] of [...Object.entries(done ?? {}), ...Object.entries(counts ?? {})]) totals[name] = (totals[name] ?? 0) + value;
      if (!problem) continue;
      say({ seed, problem });
      if (find?.includes(problem[0])) return;
    }
  }
  say({ ran, counts: totals });
}

/** A run that throws failed too. */
function run(simulate, plan, options) {
  return simulate(plan, options).catch((error) => ({ problem: ["error", String(error?.stack ?? error)], at: plan.steps.length }));
}

// ---- One run ---------------------------------------------------------------------------

async function one() {
  const file = await buildSimulation();
  if (options.seed) return void ((await tell(file, Number(options.seed))) && (process.exitCode = 1));
  const { simulate } = await import(file);
  if (await steps(simulate, JSON.parse(readFileSync(options.plan, "utf8")))) process.exitCode = 1;
}

/** Shortens a failing seed and prints it; whether it failed. */
async function tell(file, seed) {
  const { plan, simulate } = await import(file);
  const whole = plan(seed);
  const { problem } = await run(simulate, whole);
  if (!problem) return console.log(`Seed ${seed} holds.`), false;
  console.error(`\nSeed ${seed} at commit ${commit()} breaks "${problem[0]}": ${problem[1]}\nShortening ${whole.steps.length} steps…`);
  const { plan: short } = await shrink(whole, (next) => run(simulate, next));
  mkdirSync(kept, { recursive: true });
  const saved = path.join(kept, `${seed}.json`);
  writeFileSync(saved, `${JSON.stringify(short)}\n`);
  await steps(simulate, short);
  console.error(`Again: pnpm sim --plan ${path.relative(process.cwd(), saved)}\nWhole: pnpm sim --seed ${seed}`);
  return true;
}

async function steps(simulate, plan) {
  const started = Date.UTC(2030, 0, 1);
  const { seed: _, ...setup } = plan.setup;
  console.error(`${plan.steps.length} steps with ${JSON.stringify(setup)}`);
  const { problem } = await run(simulate, plan, {
    log: (text, world) => {
      if (!/pong$|ping$/.test(text)) console.error(`${String(world.now - started).padStart(8)} ms  ${text}`);
    },
  });
  console.error(problem ? `${problem[0]}: ${problem[1]}` : "It holds.");
  return problem;
}

function commit() {
  try {
    return execFileSync("git", ["describe", "--always", "--dirty"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

// ---- The engine broken on purpose ---------------------------------------------------------

async function mutants() {
  const workers = Number(options.workers);
  let left = 0;
  // Each is a build and one run; only a seed that no longer shows its fault costs a search.
  const waiting = MUTANTS.map((mutant, at) => ({ mutant, at }));
  const missed = [];
  await Promise.all(
    Array.from({ length: Math.min(4, workers) }, async () => {
      for (let next; (next = waiting.shift()); ) {
        const { mutant, at } = next;
        const file = await buildSimulation(`mutant-${at}`, mutant);
        const { failures } = mutant.seed || mutant.plan ? await inChildren(file, [{ from: mutant.seed ?? 1, count: 1 }], 1, { only: mutant.plan }) : { failures: [] };
        if (failures.some(({ problem }) => mutant.caught.includes(problem[0]))) {
          console.log(`caught  ${mutant.name} (${failures[0].problem[0]})`);
          left++;
        } else missed.push({ mutant, file });
      }
    }),
  );
  for (const { mutant, file } of missed) {
    const { failures } = await inChildren(file, [{ from: 1, count: 60_000 }], workers, { find: mutant.caught });
    const found = failures.find(({ problem }) => mutant.caught.includes(problem[0]));
    process.exitCode = 1;
    console.error(found ? `MOVED   ${mutant.name}: write seed: ${found.seed} in mutants.mjs` : `MISSED  ${mutant.name}`);
  }
  console.log(`${left} of ${MUTANTS.length} caught at their seeds`);
}

if (options.child) await child(JSON.parse(options.child));
else if (options.mutants) await mutants();
else if (options.seed || options.plan) await one();
else await many();
