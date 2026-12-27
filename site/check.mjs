// Checks rowtide.dev's page before a deploy: what it says against the
// repository, then how it works in a browser.
//
//   node site/check.mjs [--chromium] [--webkit] [--firefox] [--shots <dir>]

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";
import { page as made, PAGES } from "./pages.mjs";
import { serve } from "./serve.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(path.join(repository, file), "utf8");
const html = read("site/public/index.html");

// The words.
const decoded = (text) => text.replace(/<[^>]+>/g, "").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
const command = decoded(/<code id="command"[^>]*>(.*?)<\/code>/s.exec(html)[1]);
assert.ok(read("docs/quickstart.md").includes(command), "The install command isn't the quickstart's: " + command);
const minor = JSON.parse(read("package.json")).version.split(".").slice(0, 2).join(".");
assert.ok(html.includes(`Start with the ${minor} beta`), `The page doesn't name version ${minor}`);

for (const [, file] of html.matchAll(/github\.com\/Mathe-S\/rowtide\/(?:blob|tree)\/main\/([^"#]+)/g)) {
  assert.ok(existsSync(path.join(repository, file)), "The page links to a file that isn't here: " + file);
}

// Layout and comments aside, the code on the page is the examples' code.
const bare = (code) => code.replace(/^\s*\/\/.*$/gm, "").replace(/\s+/g, "").replace(/,(?=[)}\]])/g, "");
const examples = ["workspace/workspace.ts", "notes/notes.ts", "notes/worker.ts"].map((file) => bare(read("examples/" + file))).join("");
const blocks = [...html.matchAll(/<pre[^>]*><code>(.*?)<\/code><\/pre>/gs)].map((block) => decoded(block[1]));
assert.equal(blocks.length, 3);
for (const block of blocks) assert.ok(examples.includes(bare(block).replace(/,$/, "")), "This isn't in the examples: " + block);

// The pages made from guides, and the numbers that the first page takes from one.
for (const one of PAGES) assert.equal(read("site/public/" + one.file), made(one), `${one.file} isn't what ${one.guide} says now. Run node site/pages.mjs`);
const plain = (text) => decoded(text).replace(/\s+/g, " ");
const proof = plain(/<section class="proof">.*?<\/section>/s.exec(html)[0]);
const measured = plain(read("docs/benchmarks.md"));
for (const [said, there] of [["391 times", "| 391 |"], ["6,517 writes", "| 6,517 |"], ["3 hours 26 minutes", "| 3 h 26 min |"], ["95 ms", "| 96 ms | 95 ms |"], ["2 ms", "| 2.0 ms | 2.0 ms |"]])
  assert.ok(proof.includes(said) && measured.includes(there), "The first page says what the benchmarks don't: " + said);
console.log("The pages' command, version, links, numbers and code match the repository.");

// The page.
const args = process.argv.slice(2);
const asked = ["chromium", "webkit", "firefox"].filter((name) => args.includes("--" + name));
const shots = args.includes("--shots") ? path.resolve(args[args.indexOf("--shots") + 1]) : null;
if (shots) mkdirSync(shots, { recursive: true });
const sizes = [[1440, 900], [1280, 640], [820, 1180], [390, 844], [320, 640], [844, 390], [667, 375]];
const noWebGl = () => {
  const real = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === "webgl2" ? null : real.call(this, kind, ...rest); };
};

async function checkIn(name, url) {
  // Real graphics where there are any: software WebGL is too slow to show the page as people see it.
  const browser = await playwright[name].launch({ args: name === "chromium" ? ["--use-angle=" + (process.platform === "darwin" ? "metal" : "gl"), "--ignore-gpu-blocklist"] : [] });
  const problems = [];
  let pictures = 0;
  const open = async (options = {}, before) => {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options })).newPage();
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
    page.on("response", (response) => response.status() >= 400 && problems.push(response.status() + " " + response.url()));
    if (before) await page.addInitScript(before);
    await page.goto(url, { waitUntil: "load" });
    return page;
  };
  const goTo = (page, id, screens) => page.evaluate(([to, more]) => scrollTo({ top: (to ? document.getElementById(to).offsetTop : 0) + more * innerHeight, behavior: "instant" }), [id, screens]);
  const picture = (page, options) => { pictures++; return page.screenshot(options); };
  const shot = async (page, label) => { if (shots) await picture(page, { path: path.join(shots, `${name}-${label}.png`) }); };
  try {
    const drawn = await Promise.all(sizes.map(async ([width, height]) => {
      const page = await open({ viewport: { width, height } });
      const flat = await page.locator("body").evaluate((body) => body.classList.contains("flat"));
      for (const [label, id, screens] of [["top", null, 0], ["object", "object", 0.3], ["rule", "rule", 0.6], ["offline", "offline", 0.3], ["online", "offline", 1.1], ["rest", "rest", 0], ["end", "rest", 99]]) {
        await goTo(page, id, screens);
        await page.waitForTimeout(shots ? 1500 : 150);
        await shot(page, `${width}-${label}`);
      }
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(wide <= 0, `${name} at ${width}: the page is ${wide}px too wide`);
      if (!flat) {
        await goTo(page, "rule", 0.6);
        const box = await page.locator("#remove").boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= height, `${name} at ${width}: the buttons are off the screen`);
        await page.locator("#share").click();
        assert.equal(await page.locator("#share").innerText(), "Make it private");
        assert.match(await page.locator("#happened").innerText(), /now in the member/);
        await page.waitForTimeout(shots ? 2000 : 0);
        await shot(page, `${width}-shared`);
        await page.locator("#remove").click();
        assert.match(await page.locator("#happened").innerText(), /replica is deleted/);
        await page.locator("#motion").click();
        assert.equal(await page.locator("#motion").innerText(), "Play motion");
      }
      return !flat;
    }));

    const still = await open({ reducedMotion: "reduce" });
    if (drawn[0]) {
      await still.waitForTimeout(800);
      const first = await picture(still);
      await still.waitForTimeout(500);
      assert.ok(first.equals(await picture(still)), name + ": the page moves for someone who asked for less motion");
    }
    assert.equal(await still.locator("#motion").isVisible(), false);

    for (const [label, page] of [["no-webgl", await open({}, noWebGl)], ["no-script", await open({ javaScriptEnabled: false })]]) {
      assert.equal(await page.locator("#share").isVisible(), false, label + ": a button that can do nothing");
      assert.equal(await page.locator("h2:visible").count(), 8);
      const tallest = await page.locator(".step").evaluateAll((steps) => Math.max(...steps.map((step) => step.offsetHeight)));
      assert.ok(tallest < 700, `${label}: a section keeps ${tallest}px for a picture that isn't there`);
      if (shots) await picture(page, { path: path.join(shots, `${name}-${label}.png`), fullPage: true });
    }

    for (const { file } of PAGES) {
      for (const [width, height] of [[1440, 900], [820, 1180], [390, 844], [320, 640]]) {
        const page = await open({ viewport: { width, height } });
        assert.equal((await page.goto(url + file.replace(".html", ""))).status(), 200);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(wide <= 0, `${name} at ${width}: ${file} is ${wide}px too wide`);
        if (shots) await picture(page, { path: path.join(shots, `${name}-${width}-${file.replace(".html", "")}.png`), fullPage: true });
        await page.close();
      }
    }

    const missing = await browser.newPage();
    assert.equal((await missing.goto(url + "nothing/here")).status(), 404);
    await shot(missing, "missing");
    // Playwright adds an inline style for each picture it takes in WebKit, which the page's policy refuses once each.
    const itsOwn = problems.filter((text) => name === "webkit" && text.startsWith("Refused to apply a stylesheet"));
    assert.ok(itsOwn.length <= pictures, `${name}: ${itsOwn.length} styles refused, ${pictures} pictures taken`);
    assert.deepEqual(problems.filter((text) => !itsOwn.includes(text)), [], name + " reported problems");
    console.log(`${name}: passed at ${sizes.map(([width]) => width).join(", ")}, ${drawn[0] ? "with the picture" : "without the picture (no WebGL 2 here)"}.`);
  } finally {
    await browser.close();
  }
}

const site = await serve();
try {
  for (const name of asked.length ? asked : ["chromium"]) await checkIn(name, site.url);
} finally {
  site.close();
}
