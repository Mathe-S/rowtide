import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

/** `rowtide init`: what it makes and what it refuses. `pnpm verify:examples` installs and runs the result. */

const root = fileURLToPath(new URL("../", import.meta.url));
const command = path.join(root, "bin/rowtide.mjs");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
let dir;
beforeEach(() => void (dir = mkdtempSync(path.join(tmpdir(), "rowtide-init-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const rowtide = (...args) => spawnSync(process.execPath, [command, ...args], { cwd: dir, encoding: "utf8" });
const made = (file) => readFileSync(path.join(dir, file), "utf8");

it("makes an application with a name and a secret of its own, on this version", () => {
  expect(rowtide("init", "My Board")).toMatchObject({ status: 0, stderr: "" });
  expect(rowtide("init", "other").status).toBe(0);
  expect(json(path.join(dir, "My Board/package.json"))).toMatchObject({ name: "my-board", dependencies: { "@rowtide/sync": json(path.join(root, "package.json")).version } });
  expect(made("My Board/wrangler.jsonc")).toContain('"name": "my-board"');
  expect(made("My Board/src/notes/page.tsx")).toContain('app: "my-board"');
  const secrets = ["My Board", "other"].map((name) => made(`${name}/.dev.vars`));
  for (const secret of secrets) expect(secret).toMatch(/^TOKEN_SECRET=[0-9a-f]{64}\n$/);
  expect(secrets[0]).not.toBe(secrets[1]);
  // Git must not take the secret, and nothing of the repository's own marks is left.
  execFileSync("git", ["init", "--quiet"], { cwd: path.join(dir, "other") });
  const kept = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: path.join(dir, "other"), encoding: "utf8" }).trim().split("\n");
  expect(kept).toContain("AGENTS.md");
  expect(kept).not.toContain(".dev.vars");
  for (const file of kept) expect(made(`other/${file}`), file).not.toMatch(/#region|rowtide-starter|TOKEN_SECRET"?[:=] ?"/);
});

it("pins the versions that the examples are checked with", () => {
  const starter = json(path.join(root, "starter/package.json"));
  const examples = json(path.join(root, "examples/package.json"));
  const [asked, checked] = [starter, examples].map(({ dependencies, devDependencies }) => ({ ...dependencies, ...devDependencies }));
  delete asked["@rowtide/sync"];
  for (const [name, version] of Object.entries(asked)) expect(`${name} ${version}`).toBe(`${name} ${checked[name]}`);
});

it("points to files that are there", () => {
  const text = rowtide("--help").stdout + readFileSync(path.join(root, "starter/AGENTS.md"), "utf8").replaceAll("node_modules/@rowtide/sync/", root);
  const files = [...text.matchAll(/(\/[^\s`:]+\.md)/g)].map(([, file]) => file);
  expect(files.length).toBeGreaterThan(2);
  for (const file of files) expect(existsSync(file), file).toBe(true);
});

it("leaves a folder with something in it alone", () => {
  mkdirSync(path.join(dir, "app"));
  writeFileSync(path.join(dir, "app/package.json"), "{}");
  const { status, stderr } = rowtide("init", "app");
  expect(status).toBe(1);
  expect(stderr).toContain("existing-app.md");
  expect(readdirSync(path.join(dir, "app"))).toEqual(["package.json"]);
});

it("says what it takes when it is asked for something else", () => {
  for (const args of [["init"], ["init", "a", "b"], ["add"], ["init", "a", "--force"]]) expect(rowtide(...args)).toMatchObject({ status: 1 });
  expect(readdirSync(dir)).toEqual([]);
});
