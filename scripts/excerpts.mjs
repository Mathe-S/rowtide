// Keeps the guides' code blocks equal to regions of files that are type-checked.
//
//   node scripts/excerpts.mjs            write every marked block from its region
//   node scripts/excerpts.mjs --check    fail when a block differs, or a ts/tsx block has no marker
//   node scripts/excerpts.mjs --types    type-check examples/excerpts against src/ (no tarball needed)
//
// In a guide, the line before a fence names the region:
//
//   <!-- excerpt: examples/excerpts/worker/writes.ts#receipt -->
//
// or a whole file, without a name:
//
//   <!-- excerpt: examples/notes/worker.ts -->
//
// or says why the block has none:
//
//   <!-- excerpt: none, <reason> -->
//
// In the source, `// #region receipt` and `// #endregion` bound the region. Lines between `// #hide` and
// `// #endhide` inside it are compiled but shown as one `// …` line. A region opened more than once is shown
// as its parts in order, each with its own indentation removed, a blank line between them.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const guides = ["README.md", "examples/README.md", ...readdirSync(path.join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)];
const CHECKED = new Set(["ts", "tsx"]);
const MARKER = /^<!-- excerpt: (.+?) -->$/;
const TAG = /^\s*(?:\/\/|\{\/\*)\s*#(region|endregion|hide|endhide)\b\s*([\w-]*)/;

export function region(file, name) {
  const lines = readFileSync(path.join(root, file), "utf8").split("\n");
  if (!name) return lines.slice(0, lines.at(-1) === "" ? -1 : undefined).filter((line) => !TAG.test(line));
  /** A region may open more than once: its parts are shown in order, a blank line between them. */
  const parts = [];
  let part = null;
  let hidden = false;
  for (const line of lines) {
    const tag = TAG.exec(line);
    if (tag) {
      const [, kind, label] = tag;
      if (kind === "region" && label === name) parts.push((part = []));
      else if (kind === "endregion" && part && !hidden && (label === name || label === "")) part = null;
      else if (kind === "hide" && part) {
        hidden = true;
        part.push(`${line.slice(0, line.search(/\S/))}// …`);
      } else if (kind === "endhide" && part) hidden = false;
      continue;
    }
    if (part && !hidden) part.push(line);
  }
  if (!parts.length) throw new Error(`${file} has no region "${name}"`);
  if (part || hidden) throw new Error(`${file}: region "${name}" is not closed`);
  return parts
    .map((shown) => {
      while (shown.length && shown[0].trim() === "") shown.shift();
      while (shown.length && shown.at(-1).trim() === "") shown.pop();
      const indent = Math.min(...shown.filter((line) => line.trim()).map((line) => line.search(/\S/)));
      return shown.map((line) => line.slice(indent));
    })
    .flatMap((shown, index) => (index ? ["", ...shown] : shown));
}

function sync(guide, write) {
  const lines = readFileSync(path.join(root, guide), "utf8").split("\n");
  const problems = [];
  let changed = false;
  for (let index = 0; index < lines.length; index++) {
    const open = /^```(\w*)$/.exec(lines[index]);
    if (!open) continue;
    let end = index + 1;
    while (end < lines.length && lines[end] !== "```") end++;
    const marker = MARKER.exec(lines[index - 1] ?? "");
    const where = `${guide}:${index + 1}`;
    if (!marker) {
      if (CHECKED.has(open[1])) problems.push(`${where}: a ${open[1]} block with no excerpt marker`);
    } else if (!marker[1].startsWith("none, ")) {
      const [file, name] = marker[1].split("#");
      if (!file) problems.push(`${where}: "${marker[1]}" should be a file, file#region, or "none, <reason>"`);
      else {
        try {
          const wanted = region(file, name);
          if (wanted.join("\n") !== lines.slice(index + 1, end).join("\n")) {
            if (write) {
              lines.splice(index + 1, end - index - 1, ...wanted);
              end = index + 1 + wanted.length;
              changed = true;
            } else problems.push(`${where}: differs from ${marker[1]}; run node scripts/excerpts.mjs`);
          }
        } catch (error) {
          problems.push(`${where}: ${error.message}`);
        }
      }
    }
    index = end;
  }
  if (changed) writeFileSync(path.join(root, guide), lines.join("\n"));
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--types")) {
    // TypeScript takes only one of `x.ts` and `x.tsx` from an included folder, so the other would go unchecked.
    let failed = false;
    for (const folder of ["worker", "browser"]) {
      const names = readdirSync(path.join(root, "examples/excerpts", folder)).map((name) => name.replace(/\.tsx?$/, ""));
      for (const name of new Set(names.filter((name, index) => names.indexOf(name) !== index))) {
        console.error(`examples/excerpts/${folder} has both ${name}.ts and ${name}.tsx: keep one`);
        failed = true;
      }
      try {
        execFileSync(process.execPath, ["node_modules/@typescript/native/bin/tsc", "-p", `examples/excerpts/tsconfig.${folder}.json`], { cwd: root, stdio: "inherit" });
      } catch {
        failed = true;
      }
    }
    if (failed) process.exit(1);
  } else {
    const problems = guides.flatMap((guide) => sync(guide, !process.argv.includes("--check")));
    for (const problem of problems) console.error(problem);
    if (problems.length) process.exit(1);
  }
}
