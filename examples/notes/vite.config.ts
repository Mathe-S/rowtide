import { defineConfig } from "vite";

// #region setup-vite
export default defineConfig({
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: true },
  // The two workers are ES modules, each its own file.
  worker: { format: "es" },
  // The engine's WASM is loaded by the SQLite worker at run time.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
// #endregion setup-vite
