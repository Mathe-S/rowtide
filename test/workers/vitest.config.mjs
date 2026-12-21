import { fileURLToPath } from "node:url";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * The server half against real Durable Object SQLite in workerd: the
 * examples' object (examples/shared/sync-object.ts) running the examples'
 * definitions and the test-only ones in definitions.mjs. Run with
 * `pnpm test:workers`; `pnpm test` (vitest.config.mjs) never picks these
 * files up, as they end in `.workers.mjs`.
 */

const here = fileURLToPath(new URL("./", import.meta.url));
const src = fileURLToPath(new URL("../../src/", import.meta.url));

export default defineWorkersConfig({
  root: here,
  resolve: {
    // The examples import the package by name; here it is this repository's source, not a tarball.
    alias: [{ find: /^@rowtide\/sync\/(core|browser|cloudflare|react)$/, replacement: `${src}$1/index.ts` }],
  },
  test: {
    include: ["**/*.workers.mjs"],
    poolOptions: {
      workers: {
        main: "./worker.mjs",
        wrangler: { configPath: "./wrangler.jsonc" },
        // Every test opens objects under names of its own; sockets outlive a test's storage frame.
        isolatedStorage: false,
        singleWorker: true,
      },
    },
  },
});
