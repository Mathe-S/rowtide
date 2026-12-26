import path from "node:path";
import ts from "typescript";

// Paths are relative to src/ or the declaration output. Keep this check
// independent of bundler tree shaking and TypeScript's type erasure.
const layers = new Map([
  ["core", []],
  ["browser", ["core"]],
  ["cloudflare", ["core"]],
  ["react", ["core", "browser"]],
  // The kit on Drizzle: the one part of the package that knows a schema library.
  ["drizzle", ["core"]],
  ["drizzle/browser", ["core", "browser", "drizzle"]],
  ["drizzle/cloudflare", ["core", "cloudflare", "drizzle"]],
  ["drizzle/react", ["core", "browser", "react", "drizzle", "drizzle/browser"]],
  ["tanstack-db", ["core", "browser"]],
  // Of the engine it may have types alone: a page that opens it has the engine already.
  ["inspector", ["core", "browser"]],
  // For an application's tests, in Node: nothing of the engine.
  ["testing", []],
]);

/** The kit's modules without Drizzle: a page's first load and the hub may have these, and nothing else of the shared layer. */
const light = new Set(["drizzle/caller.js", "drizzle/refusal.js", "drizzle/spec.js"]);
const inBrowser = new Set(["drizzle/browser", "drizzle/react"]);

/** The entry a file belongs to: the longest directory that is one. */
function layerOf(file) {
  const [first, second] = file.split("/");
  return layers.has(`${first}/${second}`) ? `${first}/${second}` : first;
}

export function checkImports(file, text) {
  const layer = layerOf(file);
  const allowed = layers.get(layer);
  if (!allowed) throw new Error(`Unknown entry directory in ${file}`);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function reject(specifier) {
    throw new Error(`${file} cannot import ${specifier}`);
  }
  function check(specifier, typeOnly = false, later = false) {
    if ((layer === "react" || layer === "drizzle/react") && /^react(?:\/jsx(?:-dev)?-runtime)?$/.test(specifier)) return;
    if ((layer === "cloudflare" || layer === "drizzle/cloudflare") && specifier === "cloudflare:workers") return;
    if (/^drizzle(?:\/cloudflare)?$/.test(layer) && !light.has(file.replace(/\.ts$/, ".js")) && /^drizzle-orm(?:\/(?:sqlite-core|durable-sqlite|version))?$/.test(specifier)) return;
    if (layer === "testing" && /^node:(?:http|net|stream)$/.test(specifier)) return;
    if (layer === "tanstack-db" && specifier === "@tanstack/db") return;
    // The kit's worker loads SQLite itself.
    if (layer === "drizzle/browser" && specifier === "@sqlite.org/sqlite-wasm") return;
    // The host worker controls the WASM import. Only SQLite types belong here.
    if (layer === "browser" && specifier === "@sqlite.org/sqlite-wasm" && typeOnly) return;
    if (!/^\.\.?\//.test(specifier) || /[\\%?#]/.test(specifier)) reject(specifier);
    const target = path.posix.join(path.posix.dirname(file), specifier);
    if (target.startsWith(layer + "/") && layerOf(target) === layer) return;
    if (inBrowser.has(layer) && layerOf(target) === "drizzle") {
      if (typeOnly || light.has(target) || (later && target === "drizzle/device.js")) return;
      reject(specifier);
    }
    if (layer === "drizzle/react" && target === "drizzle/browser/wake.js") return;
    if (layer === "inspector" && !typeOnly) reject(specifier);
    if (!allowed.some((entry) => target === entry + "/index.js")) reject(specifier);
  }
  for (const ref of [...source.referencedFiles, ...source.typeReferenceDirectives, ...source.libReferenceDirectives]) reject(ref.fileName);
  function visit(node) {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) check(node.name.text);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) check(node.moduleSpecifier.text, ts.isImportDeclaration(node) && node.importClause?.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      check(node.argument.literal.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      reject(node.name.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")) {
      const [arg] = node.arguments;
      if (!arg || !ts.isStringLiteralLike(arg)) reject("a computed module");
      check(arg.text, false, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
