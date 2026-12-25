#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * `rowtide init <folder>`: a new application, from `starter/` and the code of
 * the notes example, so that it is the one the quickstart explains and the
 * repository's checks run.
 */

const here = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
const HELP = `Rowtide ${version}

  rowtide init <folder>    Makes a new application: a shared list that works offline,
                           on Cloudflare Workers, with a test of two people.

To add Rowtide to an application you have: ${path.join(here, "docs/existing-app.md")}
For coding agents: ${path.join(here, "skills/rowtide/SKILL.md")}

This is a copy that your package manager keeps, maybe of an older version. Once
@rowtide/sync is installed, read its own guides: node_modules/@rowtide/sync/`;

function init(folder, spec) {
  const out = path.resolve(folder);
  if (existsSync(out) && readdirSync(out).length) {
    throw new Error(`${out} isn't empty. Name a new folder. To add Rowtide to an application you have, read\n${path.join(here, "docs/existing-app.md")}`);
  }
  const name = path.basename(out).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "notes";
  mkdirSync(out, { recursive: true });
  cpSync(path.join(here, "starter"), out, { recursive: true });
  // npm leaves a .gitignore out of a package.
  renameSync(path.join(out, "gitignore"), path.join(out, ".gitignore"));
  for (const [from, to] of [
    ["notes/notes.ts", "notes/notes.ts"],
    ["notes/worker.ts", "notes/worker.ts"],
    ["notes/sync.ts", "notes/sync.ts"],
    ["notes/page.tsx", "notes/page.tsx"],
    ["sign-in/server.ts", "sign-in/server.ts"],
    ["sign-in/page.tsx", "sign-in/page.tsx"],
    ["example.css", "page.css"],
  ]) {
    mkdirSync(path.dirname(path.join(out, "src", to)), { recursive: true });
    cpSync(path.join(here, "examples", from), path.join(out, "src", to));
  }
  const edit = (file, change) => writeFileSync(path.join(out, file), change(readFileSync(path.join(out, file), "utf8")));
  // What marks the parts that the guides quote is of no use in the copy.
  for (const file of ["src/notes/notes.ts", "src/notes/worker.ts", "src/notes/sync.ts", "src/notes/page.tsx", "src/sign-in/server.ts", "src/sign-in/page.tsx", "test/two-people.mjs"])
    edit(file, (text) => text.replace(/^ *\/\/ #(end)?region\b.*\n/gm, ""));
  edit("package.json", (text) => text.replace('"rowtide-starter"', JSON.stringify(name)).replace('"@rowtide/sync": "next"', `"@rowtide/sync": ${JSON.stringify(spec)}`));
  edit("wrangler.jsonc", (text) => text.replace('"rowtide-starter"', JSON.stringify(name)));
  edit("src/notes/page.tsx", (text) => text.replace('app: "rowtide-notes"', `app: ${JSON.stringify(name)}`));
  // A secret of this copy's own: one that a guide prints is one that everybody has.
  writeFileSync(path.join(out, ".dev.vars"), `TOKEN_SECRET=${randomBytes(32).toString("hex")}\n`);

  const place = path.relative(process.cwd(), out) || ".";
  const [manager] = (process.env.npm_config_user_agent ?? "npm/").split("/");
  const run = manager === "npm" ? "npm run" : manager;
  console.log(`Made ${out}

  cd ${/\s/.test(place) ? JSON.stringify(place) : place}
  ${manager} install
  ${run} dev          builds and serves it, no Cloudflare account needed
  ${run} typecheck
  ${manager} test             two people in a browser (once before: npx playwright install chromium)

AGENTS.md there says what each file is. The sign-in believes any name: replace it before you deploy.`);
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    // `--package`: what the new application installs as @rowtide/sync, to try a build that isn't published.
    options: { package: { type: "string", default: version }, help: { type: "boolean", short: "h" } },
  });
  const [command, folder, ...rest] = positionals;
  if (values.help || !command) console.log(HELP);
  else if (command !== "init" || !folder || rest.length) throw new Error(`${command === "init" ? "Give one folder" : `No command called "${command}"`}.\n\n${HELP}`);
  else init(folder, values.package);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
