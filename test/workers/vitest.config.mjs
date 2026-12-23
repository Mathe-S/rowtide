import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The server half against real Durable Object SQLite in workerd: the
 * examples' object (src/drizzle/cloudflare/sync-object.ts) running the examples'
 * definitions and the test-only ones in definitions.mjs. Run with
 * `pnpm test:workers`; `pnpm test` (vitest.config.mjs) never picks these
 * files up, as they end in `.workers.mjs`.
 */

const here = fileURLToPath(new URL("./", import.meta.url));
const src = fileURLToPath(new URL("../../src/", import.meta.url));

export default defineConfig({
  root: here,
  plugins: [cloudflareTest({ main: "./worker.mjs", wrangler: { configPath: "./wrangler.jsonc" } })],
  resolve: {
    // The examples import the package by name; here it is this repository's source, not a tarball.
    alias: [{ find: /^@rowtide\/sync\/(core|browser|cloudflare|react|drizzle|drizzle\/browser|drizzle\/cloudflare|drizzle\/react)$/, replacement: `${src}$1/index.ts` }],
  },
  test: {
    include: ["**/*.workers.mjs"],
    // The simulation's traces, made in Node (replay.workers.mjs).
    globalSetup: ["./traces.mjs"],
    // One runtime for all: every test opens objects under names of its own.
    maxWorkers: 1,
    isolate: false,
  },
});
