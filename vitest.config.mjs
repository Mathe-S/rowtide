import { defineConfig } from "vitest/config";

export default defineConfig({ test: {
    environment: "node",
    include: ["test/**/*.test.*"],
    // Node's own localStorage, which no test uses, warns in every worker that it has no file.
    execArgv: ["--no-experimental-webstorage"],
  } });
