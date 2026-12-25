import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkImports } from "./boundaries.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = mkdtempSync(path.join(tmpdir(), "rowtide-"));
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

function inspect(dir) {
  for (const file of readdirSync(dir, { recursive: true })) {
    if (file.endsWith(".ts") || file.endsWith(".tsx")) checkImports(file.split(path.sep).join("/"), readFileSync(path.join(dir, file), "utf8"));
  }
}

try {
  const entries = ["core", "browser", "cloudflare", "react", "drizzle", "drizzle/browser", "drizzle/cloudflare", "drizzle/react", "tanstack-db", "inspector", "testing"];
  if (Object.keys(manifest.exports).join() !== entries.map((entry) => "./" + entry).join()) throw new Error(`Expected a package with the entries ${entries.join(", ")}`);
  inspect(path.join(root, "src"));
  for (const config of ["tsconfig.json", "tsconfig.browser.json", "tsconfig.cloudflare.json", "tsconfig.drizzle.json", "tsconfig.drizzle-browser.json", "tsconfig.drizzle-cloudflare.json", "tsconfig.tanstack-db.json", "tsconfig.inspector.json", "tsconfig.testing.json"]) {
    execFileSync(process.execPath, ["node_modules/@typescript/native/bin/tsc", "-p", config, "--outDir", output], { cwd: root, stdio: "inherit" });
  }
  inspect(output);
  // What the kit's types let through, and what they don't.
  for (const project of ["test/types", "test/types/worker"]) execFileSync(process.execPath, ["node_modules/@typescript/native/bin/tsc", "-p", project], { cwd: root, stdio: "inherit" });
  for (const entry of entries) {
    if (manifest.exports["./" + entry] !== "./src/" + entry + "/index.ts" || !existsSync(path.join(output, entry, "index.d.ts"))) {
      throw new Error("Missing entry or declaration for " + entry);
    }
  }
  if (process.argv.includes("--build")) {
    // Emptied first: a file of an earlier build that has no source now would be packed too.
    rmSync(path.join(root, "dist"), { recursive: true, force: true });
    cpSync(output, path.join(root, "dist"), { recursive: true });
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
