import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

/**
 * Bundles the simulation with the engine's sources into one file for Node,
 * which is far quicker to run than through a test runner. `change` rewrites a source
 * file as it goes in: how `mutants.mjs` breaks the engine on purpose. The
 * benchmarks (test/bench) are another `entry`.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "../..");

export async function buildSimulation(name = "simulation", change = null, entry = path.join(here, "run.mjs")) {
  const outDir = path.join(root, "node_modules/.cache/rowtide-simulation", name);
  mkdirSync(outDir, { recursive: true });
  let changed = !change;
  await build({
    root: here,
    configFile: false,
    logLevel: "warn",
    resolve: { alias: [{ find: /^@rowtide\/sync\/(core|browser|cloudflare)$/, replacement: `${root}/src/$1/index.ts` }] },
    plugins: change
      ? [
          {
            name: "change",
            enforce: "pre",
            transform(code, id) {
              if (id !== path.join(root, change.file)) return null;
              if (code.split(change.from).length !== 2) throw new Error(`${change.name}: the text to change isn't in ${change.file} once`);
              changed = true;
              return code.replace(change.from, () => change.to);
            },
          },
        ]
      : [],
    build: { ssr: entry, outDir, emptyOutDir: true, target: "node24", minify: false, rollupOptions: { output: { entryFileNames: "simulation.mjs" } } },
  });
  if (!changed) throw new Error(`${change.name}: ${change.file} isn't part of the simulation`);
  return path.join(outDir, "simulation.mjs");
}
