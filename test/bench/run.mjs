import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "vite";
import { gzipSync } from "node:zlib";
import { buildSimulation } from "../simulation/build.mjs";

/**
 * `pnpm bench`: what the engine costs (engine.mjs) and how large it is for a
 * browser, in about a minute.
 *
 *   pnpm bench --out new.json           keeps the numbers
 *   pnpm bench --only rebase            the cases with this in their name
 *   pnpm bench --compare old.json       names what is 20% slower than those
 *   pnpm bench --with new.json --compare old.json   compares two files, measuring nothing
 *
 * `--out` and `--with` may be given together with several files for
 * `--compare`: the fastest median of each side counts, as other work on the
 * machine only ever makes a run slower.
 */

const { values: options } = parseArgs({
  options: {
    out: { type: "string" },
    only: { type: "string" },
    ms: { type: "string", default: "700" },
    with: { type: "string", multiple: true },
    compare: { type: "string", multiple: true },
  },
});
const root = fileURLToPath(new URL("../../", import.meta.url));
const SLOWER = 1.2;
/** A median this small moves by a fifth on its own. */
const TOO_SHORT_MS = 0.05;

async function sizes() {
  const sizes = {};
  for (const entry of ["core", "browser", "cloudflare"]) {
    const { output } = await build({
      root,
      configFile: false,
      logLevel: "error",
      build: { write: false, minify: true, target: "es2022", lib: { entry: path.join(root, "src", entry, "index.ts"), formats: ["es"] }, rollupOptions: { external: [/^@sqlite\.org/, /^drizzle-orm/, "react"] } },
    }).then((built) => (Array.isArray(built) ? built[0] : built));
    sizes[entry] = output.reduce((total, chunk) => total + (chunk.type === "chunk" ? gzipSync(chunk.code).byteLength : 0), 0);
  }
  return sizes;
}

async function measure() {
  const { bench } = await import(await buildSimulation("bench", null, path.join(root, "test/bench/engine.mjs")));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const [cpu] = os.cpus();
  const about = {
    version: JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version,
    commit: git("describe", "--always", "--dirty", "--exclude", "*"),
    node: process.version,
    machine: `${cpu?.model ?? "unknown"}, ${os.platform()} ${os.arch()}`,
    at: new Date().toISOString(),
  };
  const say = (name, { runs, p50, p95, p99 }) => console.log(`${name.padEnd(64)} ${String(p50).padStart(8)} ${String(p95).padStart(8)} ${String(p99).padStart(8)}  (${runs})`);
  console.log(`${"ms".padEnd(64)} ${"p50".padStart(8)} ${"p95".padStart(8)} ${"p99".padStart(8)}  (runs)`);
  const times = await bench({ ms: Number(options.ms), only: options.only ?? null, say });
  const gzipped = options.only ? {} : await sizes();
  for (const [entry, bytes] of Object.entries(gzipped)) console.log(`${`size: ${entry}, minified and gzipped, without SQLite`.padEnd(64)} ${(bytes / 1024).toFixed(1).padStart(8)} KB`);
  return { ...about, times, gzipped };
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
/** The fastest median of each case, and the sizes. */
function best(files) {
  const found = {};
  for (const { times, gzipped } of files) {
    for (const [name, { p50 }] of Object.entries(times)) found[name] = Math.min(found[name] ?? Number.POSITIVE_INFINITY, p50);
    for (const [entry, bytes] of Object.entries(gzipped)) found[`size: ${entry}`] = bytes;
  }
  return found;
}

const measured = options.with ? options.with.map(read) : [await measure()];
if (options.out) writeFileSync(options.out, `${JSON.stringify(measured[0], null, 2)}\n`);
if (options.compare) {
  const before = best(options.compare.map(read));
  const after = best(measured);
  const slower = Object.entries(after).filter(([name, now]) => name in before && now > before[name] * SLOWER && (name.startsWith("size") || now > TOO_SHORT_MS));
  const unit = (name, value) => (name.startsWith("size") ? `${(value / 1024).toFixed(1)} KB` : `${value} ms`);
  if (!slower.length) console.log("Nothing is 20% slower or larger than before.");
  else {
    console.log("**20% slower or larger than before** (medians; a note, not a failure):\n\n| | Before | Now |\n| --- | --- | --- |");
    for (const [name, now] of slower) console.log(`| ${name} | ${unit(name, before[name])} | ${unit(name, now)} |`);
  }
}
