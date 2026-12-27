import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildSimulation } from "../simulation/build.mjs";

/**
 * `pnpm live`: questions to the deployed test Worker (README.md). The
 * Worker's address and key come from `ROWTIDE_LIVE_URL` and
 * `ROWTIDE_LIVE_KEY`.
 *
 *   pnpm live --probe cost --probe log       some of the measurements; all of them without `--probe`
 *   pnpm live --soak 10                      ten minutes of devices that write and lose connections
 *   pnpm live --soak 60 --deploy 20          with a deploy every twenty minutes
 *   --local                                  a Worker on this machine instead, started and stopped by the command
 *   --out live.json                          keeps the numbers
 *   --max-rows 200000                        the rows this run may write, checked before each part
 */

const { values: options } = parseArgs({
  options: {
    probe: { type: "string", multiple: true },
    soak: { type: "string" },
    deploy: { type: "string" },
    "every-ms": { type: "string", default: "6000" },
    "rest-minutes": { type: "string", default: "5" },
    "max-rows": { type: "string", default: "200000" },
    local: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const here = path.dirname(fileURLToPath(import.meta.url));
const config = path.join(here, "wrangler.jsonc");
const WRANGLER = "wrangler@4.160.0";

/** The Worker in wrangler's local runtime, with an empty storage of its own. */
async function local() {
  const state = mkdtempSync(path.join(tmpdir(), "rowtide-live-"));
  const [port, key] = [8877, crypto.randomUUID()];
  const worker = spawn("pnpm", ["dlx", WRANGLER, "dev", "--config", config, "--port", String(port), "--persist-to", state, "--var", `LIVE_KEY:${key}`, "--var", `TOKEN_SECRET:${crypto.randomUUID()}`], {
    stdio: ["ignore", "pipe", "pipe"],
    // A group of its own, so that all of it is stopped.
    detached: true,
  });
  let output = "";
  for (const stream of [worker.stdout, worker.stderr]) stream.on("data", (data) => (output = (output + data).slice(-4_000)));
  process.on("exit", () => {
    try {
      process.kill(-worker.pid);
    } catch {
      // Gone already.
    }
    rmSync(state, { recursive: true, force: true });
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
  const url = `http://localhost:${port}`;
  for (let waited = 0; worker.exitCode === null && waited < 120_000; waited += 500) {
    if ((await fetch(url).catch(() => null))?.status === 404) return { url, key };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The local Worker didn't start:\n${output}`);
}

const { url, key } = options.local ? await local() : { url: process.env.ROWTIDE_LIVE_URL, key: process.env.ROWTIDE_LIVE_KEY };
if (!url || !key) throw new Error("Set ROWTIDE_LIVE_URL and ROWTIDE_LIVE_KEY (test/live/README.md), or give --local.");

const { client: connect, PROBES, soak } = await import(await buildSimulation("live", null, path.join(here, "drive.mjs")));
const client = connect(url, key);
const maxRows = Number(options["max-rows"]);
const say = (line) => console.log(line);

const object = options.soak ? "two" : "one";
const fresh = async () => {
  await client.control(object, "reset");
  // It starts anew once the answer is out.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return client.control(object, "stats");
};

const started = await fresh();
/** What this run wrote and read. The object counts by UTC day, so a lower number is a new day's. */
const spent = { written: 0, read: 0 };
let last = started;
const count = (stats) => {
  for (const what of ["written", "read"]) spent[what] += stats[what] < last[what] ? stats[what] : stats[what] - last[what];
  last = stats;
};
const left = (stats) => (count(stats), maxRows - spent.written);
const result = { url: new URL(url).hostname.replace(/\..*/, ""), at: new Date().toISOString(), build: started.build };
let failed = false;
if (options.soak) {
  const deploy = options.deploy && {
    everyMs: Number(options.deploy) * 60_000,
    // One with nothing changed still starts every object anew.
    run: () =>
      new Promise((resolve) =>
        execFile("pnpm", ["dlx", WRANGLER, "deploy", "--config", config], (error) => {
          say(error ? `A deploy failed: ${error.message}` : "Deployed.");
          resolve(!error);
        }),
      ),
  };
  result.soak = await soak({ client, object, say, minutes: Number(options.soak), everyMs: Number(options["every-ms"]), restMs: Number(options["rest-minutes"]) * 60_000, left, deploy });
  failed = result.soak.problems.length > 0;
  say(failed ? `Failed:\n${result.soak.problems.slice(0, 20).join("\n")}` : `Nothing lost: ${JSON.stringify(result.soak)}`);
} else {
  for (const name of options.probe ?? Object.keys(PROBES)) {
    const probe = PROBES[name];
    if (!probe) throw new Error(`No probe is called ${name}: ${Object.keys(PROBES).join(", ")}`);
    if (left(await fresh()) < probe.rows) {
      say(`${name} may write ${probe.rows} rows, more than this run has left.`);
      failed = true;
      break;
    }
    say(`\n${name}`);
    result[name] = await probe.run({ client, object, say });
  }
}
// A run of a day doesn't lose its numbers to a last question without an answer.
if (options.out) writeFileSync(options.out, `${JSON.stringify({ ...result, ...spent }, null, 2)}\n`);
count(await fresh());
Object.assign(result, spent);
say(`\nThe run wrote ${result.written} rows and read ${result.read}.`);
if (options.out) writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`);
process.exit(failed ? 1 : 0);
