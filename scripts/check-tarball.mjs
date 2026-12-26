import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether a tarball can be used once it is published. The digest covers
 * `dist/` alone; this covers the manifest, which only `pnpm pack` points at
 * `dist/` (`publishConfig.exports`): `npm pack` leaves the entries on `src/`,
 * which isn't packed. It looks for every file the entries name, then
 * installs the tarball with npm outside the repository and imports each.
 *
 * `node scripts/check-tarball.mjs <tarball>`
 *
 * `node scripts/check-tarball.mjs --packer` is the `prepack` script: it
 * stops `npm pack` and `npm publish` in this folder.
 */

/** The files a manifest's entries name, by entry. */
function targets(exported) {
  return typeof exported === "string" ? [exported] : Object.values(exported).flatMap(targets);
}

/** What the entries of the unpacked package in `dir` name that it doesn't hold. */
export function missingFiles(dir) {
  const { exports = {} } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  return Object.entries(exports).flatMap(([entry, exported]) =>
    targets(exported)
      .filter((file) => !existsSync(path.join(dir, file)))
      .map((file) => `${entry}: ${file}`),
  );
}

export function checkTarball(tarball) {
  const out = mkdtempSync(path.join(tmpdir(), "rowtide-tarball-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", out]);
    const unpacked = path.join(out, "package");
    const missing = missingFiles(unpacked);
    if (missing.length) throw new Error(`The tarball doesn't hold what its entries name. Pack it with pnpm pack:candidate.\n  ${missing.join("\n  ")}`);
    const { name, version, exports, peerDependencies } = JSON.parse(readFileSync(path.join(unpacked, "package.json"), "utf8"));
    const app = path.join(out, "app");
    mkdirSync(app);
    writeFileSync(
      path.join(app, "package.json"),
      JSON.stringify({ private: true, type: "module", dependencies: { [name]: `file:${path.resolve(tarball)}`, ...peerDependencies } }),
    );
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel", "error"], { cwd: app, stdio: ["ignore", "ignore", "inherit"] });
    const entries = Object.keys(exports).map((entry) => name + entry.slice(1));
    // Only a Worker has `cloudflare:workers`: Node gets a stand-in with the one class the package extends.
    const workers = "data:text/javascript,export class DurableObject {}";
    const resolve = `export const resolve = (name, context, next) => name === "cloudflare:workers" ? { url: ${JSON.stringify(workers)}, shortCircuit: true } : next(name, context);`;
    writeFileSync(path.join(app, "resolve.mjs"), resolve);
    writeFileSync(path.join(app, "load.mjs"), `import { register } from "node:module";\nregister("./resolve.mjs", import.meta.url);\nfor (const entry of ${JSON.stringify(entries)}) if (!Object.keys(await import(entry)).length) throw new Error(entry + " exports nothing");\n`);
    execFileSync(process.execPath, ["load.mjs"], { cwd: app, stdio: "inherit" });
    return { name, version, entries };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target] = process.argv.slice(2);
  if (!target) throw new Error("Give a tarball");
  if (target === "--packer") {
    if (!process.env.npm_config_user_agent?.startsWith("pnpm/")) {
      console.error("Pack with `pnpm pack:candidate`: npm leaves the entries on src/, which isn't packed (RELEASING.md).");
      process.exit(1);
    }
  } else {
    const { name, version, entries } = checkTarball(target);
    console.log(`${name} ${version} installs and loads: ${entries.join(", ")}`);
  }
}
