import path from "node:path";
import ts from "typescript";

// Paths are relative to src/ or the declaration output. Keep this check
// independent of bundler tree shaking and TypeScript's type erasure.
const layers = new Map([
  ["core", []],
  ["browser", ["core"]],
  ["cloudflare", ["core"]],
  ["react", ["core", "browser"]],
]);

export function checkImports(file, text) {
  const layer = file.split("/")[0];
  const allowed = layers.get(layer);
  if (!allowed) throw new Error(`Unknown entry directory in ${file}`);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function reject(specifier) {
    throw new Error(`${file} cannot import ${specifier}`);
  }
  function check(specifier, typeOnly = false) {
    if (layer === "react" && /^react(?:\/jsx(?:-dev)?-runtime)?$/.test(specifier)) return;
    if (layer === "cloudflare" && specifier === "cloudflare:workers") return;
    // The host worker controls the WASM import. Only SQLite types belong here.
    if (layer === "browser" && specifier === "@sqlite.org/sqlite-wasm" && typeOnly) return;
    if (!/^\.\.?\//.test(specifier) || /[\\%?#]/.test(specifier)) reject(specifier);
    const target = path.posix.join(path.posix.dirname(file), specifier);
    if (target.startsWith(layer + "/")) return;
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
      check(arg.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
