import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { missingFiles } from "../scripts/check-tarball.mjs";

// What `npm pack` once shipped as 0.2.0-beta.5: entries on `src/`, and only `dist/` in the package.

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "rowtide-package-"));
  mkdirSync(path.join(dir, "dist"));
  for (const file of ["core.js", "core.d.ts"]) writeFileSync(path.join(dir, "dist", file), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const exporting = (exports) => writeFileSync(path.join(dir, "package.json"), JSON.stringify({ exports }));

it("names the entries whose files a package doesn't hold", () => {
  exporting({ "./core": "./src/core/index.ts" });
  expect(missingFiles(dir)).toEqual(["./core: ./src/core/index.ts"]);
  exporting({ "./core": { types: "./dist/core.d.ts", default: "./dist/gone.js" } });
  expect(missingFiles(dir)).toEqual(["./core: ./dist/gone.js"]);
});

it("finds nothing missing when every entry is there", () => {
  exporting({ "./core": { types: "./dist/core.d.ts", default: "./dist/core.js" } });
  expect(missingFiles(dir)).toEqual([]);
});
