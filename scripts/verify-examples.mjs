import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Proves the package works for an application installed apart from it:
 *
 * 1. Builds and packs the tarball.
 * 2. Copies `examples/` to a new directory outside this repository, with
 *    the tarball as its only source of Rowtide, and installs it there.
 * 3. Type-checks and builds the examples.
 * 4. Searches the tarball and the built pages, workers and source maps for
 *    anything `ROWTIDE_FORBIDDEN` names.
 * 5. Makes an application with `rowtide init` from the tarball, installs it
 *    with npm as its reader would, type-checks and builds it, and runs its
 *    own test, which is for Chromium, when that is one of the engines.
 * 6. Runs the examples against local Durable Objects in a real browser:
 *    Chromium, or the engines `--browser` names (`webkit`, `firefox`, a
 *    comma-separated list, or `all`; `ROWTIDE_BROWSER` does the same).
 *
 * `node scripts/verify-examples.mjs [--keep] [--no-browser] [--browser <names>]`
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const keep = process.argv.includes("--keep");
const browserFlag = process.argv.findIndex((arg) => arg === "--browser" || arg.startsWith("--browser="));
const browsers = browserFlag === -1 ? null : process.argv[browserFlag].includes("=") ? process.argv[browserFlag].split("=")[1] : process.argv[browserFlag + 1];
const chromium = /^all$|chromium/.test(browsers || process.env.ROWTIDE_BROWSER || "chromium");
const out = mkdtempSync(path.join(tmpdir(), "rowtide-examples-"));
// Apart from the examples, or it would find in their node_modules what its own package.json forgot.
const made = mkdtempSync(path.join(tmpdir(), "rowtide-init-"));
const run = (command, args, cwd, quiet = true) =>
  execFileSync(command, args, { cwd, stdio: quiet ? ["ignore", "pipe", "inherit"] : "inherit", env: { ...process.env, CI: "1" } });
const step = (label) => console.log(`\n${label}`);

/** Every file under `dir`, as paths from it. */
function files(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full, base) : [path.relative(base, full)];
  });
}

/**
 * What must not appear in an artifact another application installs or
 * serves. A host that builds the package inside its own repository names
 * itself and its paths in `ROWTIDE_FORBIDDEN`: regular expressions
 * separated by commas, matched without case.
 */
const LEAKS = (process.env.ROWTIDE_FORBIDDEN ?? "")
  .split(",")
  .filter(Boolean)
  .map((source) => new RegExp(source, "i"));

function leaksIn(dir, wanted) {
  const found = [];
  for (const file of files(dir)) {
    if (!wanted(file)) continue;
    const text = readFileSync(path.join(dir, file), "utf8");
    for (const pattern of LEAKS) {
      const match = pattern.exec(text);
      if (match) found.push(`${file}: ${text.slice(Math.max(0, match.index - 40), match.index + 60).replaceAll("\n", " ")}`);
    }
  }
  return found;
}

let ok = true;
try {
  step("Build and pack");
  run("node", ["scripts/check.mjs", "--build"], root);
  run("pnpm", ["pack", "--pack-destination", out], root);
  const tarball = readdirSync(out).find((name) => name.endsWith(".tgz"));
  if (!tarball) throw new Error("pnpm pack made no tarball");
  const digest = createHash("sha256")
    .update(readFileSync(path.join(out, tarball)))
    .digest("hex");
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  console.log(`  ${tarball}  version ${version}  sha256 ${digest}`);

  step(`Install outside the repository: ${out}`);
  cpSync(path.join(root, "examples"), out, {
    recursive: true,
    filter: (source) => !/(^|\/)(node_modules|dist|\.wrangler)$/.test(source) && !source.endsWith(".tgz"),
  });
  // The examples name the tarball by this file name.
  const manifest = JSON.parse(readFileSync(path.join(out, "package.json"), "utf8"));
  manifest.dependencies["@rowtide/sync"] = `file:./${tarball}`;
  writeFileSync(path.join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const outside of ["pnpm-workspace.yaml", ".env", ".dev.vars"]) {
    for (let dir = out; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, outside))) throw new Error(`${path.join(dir, outside)} would be read by the install`);
    }
  }
  run("pnpm", ["install", "--no-frozen-lockfile"], out);
  const installed = JSON.parse(readFileSync(path.join(out, "node_modules/@rowtide/sync/package.json"), "utf8"));
  if (existsSync(path.join(out, "node_modules/@rowtide/sync/src"))) throw new Error("The installed package carries sources");
  console.log(`  installed @rowtide/sync ${installed.version}: ${Object.keys(installed.exports).join(", ")}`);
  console.log(`  react is an optional peer: ${installed.peerDependenciesMeta?.react?.optional === true}`);

  step("Type-check and build the examples");
  run("pnpm", ["typecheck"], out);
  run("pnpm", ["build"], out);
  for (const example of ["notes", "workspace", "shelf", "demo"]) {
    const assets = readdirSync(path.join(out, example, "dist/assets"));
    const has = (pattern) => assets.some((name) => pattern.test(name));
    const parts = { worker: has(/^sync-.*\.js$/), wasm: has(/^sqlite3-.*\.wasm$/) };
    for (const [part, present] of Object.entries(parts)) if (!present) throw new Error(`${example}: no ${part} file was built`);
    // What the page loads before anyone is signed in: the kit's hooks, and no Drizzle or engine where the definition is loaded later.
    const html = readFileSync(path.join(out, example, "dist/index.html"), "utf8");
    const first = [...html.matchAll(/(?:src|href)="\/([^"]+\.js)"/g)].map(([, file]) => readFileSync(path.join(out, example, "dist", file), "utf8"));
    const later = ["page.tsx", "client.ts"].some((name) => existsSync(path.join(out, example, name)) && /createClient\(\s*\(\) =>/.test(readFileSync(path.join(out, example, name), "utf8")));
    if (!first.length || (later && first.some((text) => text.includes("drizzle:")))) throw new Error(`${example}: Drizzle is in the page's first load`);
    if (first.some((text) => text.includes("rowtide-inspector"))) throw new Error(`${example}: the inspector is in the page's first load`);
    console.log(`  ${example}: ${assets.length} files, with its own sync worker and WASM; the page first loads ${Math.round(first.join("").length / 1024)} KB${later ? ", without Drizzle" : ""}`);
  }

  step(`Search for forbidden references (${LEAKS.length} patterns)`);
  const leaks = [
    ...leaksIn(path.join(out, "node_modules/@rowtide/sync"), () => true).map((leak) => `tarball ${leak}`),
    ...["notes", "workspace", "shelf", "demo"].flatMap((example) =>
      leaksIn(path.join(out, example, "dist"), (file) => /\.(js|map|html|css)$/.test(file)).map((leak) => `${example} ${leak}`),
    ),
  ];
  if (leaks.length) {
    ok = false;
    for (const leak of leaks.slice(0, 20)) console.log(`  ✗ ${leak}`);
  } else console.log("  ✓ none in the tarball, the built pages, the workers or their source maps");

  step("Make a new application with rowtide init");
  const app = path.join(made, "board");
  run("node", [path.join(out, "node_modules/@rowtide/sync/bin/rowtide.mjs"), "init", app, "--package", `file:${path.join(out, tarball)}`], made);
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel", "error"], app);
  run("npm", ["run", "typecheck"], app);
  run("npm", ["run", "build"], app);
  console.log(`  ${files(app).filter((file) => !/^(node_modules|dist)\//.test(file)).length} files, installed, type-checked and built`);
  if (chromium && !process.argv.includes("--no-browser")) run("npm", ["test"], app, false);

  if (!process.argv.includes("--no-browser")) {
    step("Run the examples in a browser against local Durable Objects");
    try {
      run("node", ["verify/run.mjs", ...(browsers ? ["--browser", browsers] : [])], out, false);
    } catch {
      ok = false;
    }
  }
} catch (error) {
  ok = false;
  console.error(error instanceof Error ? error.message : error);
} finally {
  if (keep) console.log(`\nKept ${out} and ${made}`);
  else for (const dir of [out, made]) rmSync(dir, { recursive: true, force: true });
}
console.log(ok ? "\nExamples verified." : "\nExamples failed.");
process.exit(ok ? 0 : 1);
