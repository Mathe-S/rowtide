import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

// The public names, against the table of old and new ones in docs/migrating-to-0.3.md.

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** `<entry> <name>` of every export, and `<entry> <name>.<member>` of what it declares. */
function publicNames(entries = ["core", "browser", "cloudflare", "react"]) {
  const program = ts.createProgram(
    entries.map((entry) => at(`src/${entry}/index.ts`)),
    { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, skipLibCheck: true },
  );
  const checker = program.getTypeChecker();
  const names = new Set();
  for (const entry of entries) {
    for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(at(`src/${entry}/index.ts`))))) {
      names.add(`${entry} ${exported.name}`);
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const visit = (node) => {
        const member = ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessor(node);
        if (member && ts.isIdentifier(node.name)) names.add(`${entry} ${exported.name}.${node.name.text}`);
        if (!ts.isBlock(node)) ts.forEachChild(node, visit);
      };
      for (const declaration of symbol.declarations ?? []) visit(declaration);
      // What a type has that isn't written out in it, such as `ReturnType<typeof signOuts>`.
      if (symbol.flags & ts.SymbolFlags.TypeAlias)
        for (const member of checker.getDeclaredTypeOfSymbol(symbol).getProperties())
          if (member.declarations?.some((declaration) => declaration.getSourceFile().fileName.startsWith(at("src/")))) names.add(`${entry} ${exported.name}.${member.name}`);
    }
  }
  return names;
}

it("has every new name of the migration table, and no old one", () => {
  const names = publicNames();
  const rows = [...readFileSync(at("docs/migrating-to-0.3.md"), "utf8").matchAll(/^\| `([\w.]+)` \| `([\w.]+)` \| ([\w, ]+) \|$/gm)];
  expect(rows.length).toBeGreaterThan(50);
  for (const [, before, after, entries] of rows) {
    for (const entry of entries.split(", ")) {
      expect(names).toContain(`${entry} ${after}`);
      expect(names).not.toContain(`${entry} ${before}`);
    }
  }
  expect([...names].filter((name) => /cop(y|ies)/i.test(name))).toEqual([]);
}, 60_000);

it("lists every public name in docs/api.md, and no other", () => {
  const listed = readFileSync(at("docs/api.md"), "utf8")
    .split(/^## `@rowtide\/sync\//m)
    .slice(1)
    .flatMap((section) => {
      const entry = section.slice(0, section.indexOf("`"));
      const groups = section.slice(section.indexOf("**"));
      return [...groups.matchAll(/`(\w+)`/g)].map(([, name]) => `${entry} ${name}`);
    });
  expect(new Set(listed).size).toBe(listed.length);
  const entries = Object.keys(JSON.parse(readFileSync(at("package.json"), "utf8")).exports).map((entry) => entry.slice(2));
  const exported = [...publicNames(entries)].filter((name) => !name.includes("."));
  const only = (these, those) => these.filter((name) => !those.includes(name)).map((name) => `${name.split(" ")[1]} under @rowtide/sync/${name.split(" ")[0]}`);
  expect(only(exported, listed), "Exported, but not in docs/api.md: add it there").toEqual([]);
  expect(only(listed, exported), "In docs/api.md, but not exported: take it out there").toEqual([]);
}, 60_000);
