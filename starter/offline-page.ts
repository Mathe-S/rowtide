import type { Plugin } from "vite";

/** Writes `/sw.js` into the build: service-worker.js with the list of the files it keeps. index.html registers it. */
export const offlinePage = (): Plugin => ({
  name: "offline-page",
  apply: "build",
  generateBundle: {
    order: "post",
    async handler(_, bundle) {
      const files = Object.keys(bundle).filter((name) => name.startsWith("assets/") && !name.endsWith(".map"));
      const code = await this.fs.readFile("service-worker.js", { encoding: "utf8" });
      this.emitFile({ type: "asset", fileName: "sw.js", source: `const FILES = ${JSON.stringify(files.map((name) => `/${name}`))};\n${code}` });
    },
  },
});
