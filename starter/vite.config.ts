import { defineConfig } from "vite";
import { offlinePage } from "./offline-page.ts";

export default defineConfig({
  plugins: [offlinePage()],
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: true },
  // The two workers are ES modules, each its own file.
  worker: { format: "es" },
  // The engine's WASM is loaded by the SQLite worker at run time.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
