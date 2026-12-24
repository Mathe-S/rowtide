import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

/**
 * Builds the harness page and its two workers with Vite, straight from the
 * package's TypeScript sources: no config file, no package of its own.
 * `buildId` and `transportVersion` are compiled in, so two builds have
 * different worker files, as two deploys of an application would. `migrations`
 * (1 or 2) isn't in the shared worker, whose file stays the same.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildHarness(outDir, { buildId = "a", transportVersion = 1, migrations = 1 } = {}) {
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
      worker: { format: "es" },
      optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
      build: { outDir, emptyOutDir: true, target: "es2022", minify: false, sourcemap: false, reportCompressedSize: false },
    });
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
  return outDir;
}
