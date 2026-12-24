import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

/**
 * Builds the harness page and its two workers with Vite, straight from the
 * package's TypeScript sources: no config file, no package of its own.
 * `buildId` and `transportVersion` are compiled in, so two builds have
 * different worker files, as two deploys of an application would. `migrations`
 * (1 or 2) isn't in the shared worker, whose file stays the same. With
 * `previous`, the build is made from the release before, as it was published.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/** The release before in place of the sources, under today's names (docs/migrating-to-0.3.md). */
async function previousRelease() {
  const table = readFileSync(path.join(here, "../../docs/migrating-to-0.3.md"), "utf8");
  const renamed = [...table.matchAll(/^\| `(\w+)` \| `(\w+)` \| [\w, ]+ \|$/gm)];
  const code = {};
  for (const entry of ["browser", "core"]) {
    const released = fileURLToPath(import.meta.resolve(`rowtide-0.2/${entry}`));
    const names = await import(`rowtide-0.2/${entry}`);
    const pairs = renamed.filter(([, before]) => before in names).map(([, before, after]) => `${before} as ${after}`);
    code[entry] = `export * from ${JSON.stringify(released)};\nexport { ${pairs.join(", ")} } from ${JSON.stringify(released)};`;
  }
  const from = Object.keys(code).map((entry) => [path.join(here, `../../src/${entry}/index.ts`), entry]);
  return () => ({
    name: "previous-release",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !source.startsWith("../../src/")) return null;
      const found = from.find(([file]) => file === path.resolve(path.dirname(importer), source));
      if (!found) throw new Error(`The harness imports ${source}, which the release before doesn't export`);
      return `\0previous:${found[1]}`;
    },
    load: (id) => (id.startsWith("\0previous:") ? code[id.slice("\0previous:".length)] : null),
  });
}

export async function buildHarness(outDir, { buildId = "a", transportVersion = 1, migrations = 1, previous = false } = {}) {
  const release = previous ? await previousRelease() : null;
  const plugins = () => (release ? [release()] : []);
  const define = { __HARNESS_BUILD__: JSON.stringify(buildId), __HARNESS_TRANSPORT__: String(transportVersion), __HARNESS_MIGRATIONS__: String(migrations) };
  const cacheDir = `${outDir}-vite-cache`;
  try {
    await build({
      root: here,
      configFile: false,
      logLevel: "warn",
      cacheDir,
      define,
      // The workers are ES modules, each its own file; the engine loads its own WASM.
      worker: { format: "es", plugins },
      plugins: plugins(),
      optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
      build: { outDir, emptyOutDir: true, target: "es2022", minify: false, sourcemap: false, reportCompressedSize: false },
    });
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
  return outDir;
}
