// Makes the pictures in README.md, into .github/images/: node site/readme.mjs [header] [write] [demo]
//
//   header.jpg  the page's first screen. Needs a graphics card, as share.mjs does.
//   write.png   how one write travels, drawn here
//   demo.png    a board on demo.rowtide.dev, open on a laptop and on a phone that is offline
//
// The README names them by their address on GitHub, so that npm shows them too.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, devices } from "playwright";
import { serve } from "./serve.mjs";

const DEMO = process.env.DEMO ?? "https://demo.rowtide.dev";
const file = (name) => fileURLToPath(new URL("../.github/images/" + name, import.meta.url));
const asked = process.argv.slice(2);
const wanted = (name) => asked.length === 0 || asked.includes(name);
const data = (path, type) => `data:${type};base64,${readFileSync(new URL(path, import.meta.url)).toString("base64")}`;

/** The site's colours and typefaces, for the pictures drawn here. */
const LOOK = `
  @font-face { font-family: Geist; src: url("${data("./public/fonts/geist-latin.woff2", "font/woff2")}") format("woff2"); font-weight: 100 900; }
  @font-face { font-family: "Geist Mono"; src: url("${data("./public/fonts/geist-mono-latin.woff2", "font/woff2")}") format("woff2"); font-weight: 100 900; }
  :root { --ground: #121413; --panel: #242726; --ink: #f3f1ec; --quiet: #a9aca8; --owner: #ffb08f; --member: #8cc8ff; }
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; overflow: hidden; background: var(--ground); color: var(--ink); font: 19px/1.4 Geist; -webkit-font-smoothing: antialiased; }
`;

const browser = await chromium.launch({ args: [process.platform === "darwin" ? "--use-angle=metal" : "--use-angle=gl", "--ignore-gpu-blocklist"] });

async function header() {
  const site = await serve();
  const page = await browser.newPage({ viewport: { width: 1280, height: 460 }, deviceScaleFactor: 2, bypassCSP: true });
  await page.goto(site.url);
  await page.addStyleTag({
    content: "nav, .lead, #motion, .label { visibility: hidden } .hero { min-height: 0 } .hero h1 { font-size: 78px } .hero .wrap { padding-top: 92px } .wrap { padding-inline: 56px !important }",
  });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: file("header.jpg"), quality: 82 });
  site.close();
}

/** Documents as examples/workspace has them: a member gets the shared ones, without the note. */
const ROWS = [
  ["Travel policy", "Raise limit", true],
  ["Hiring plan", "Two people", false],
  ["Release notes", "Ask Mia", true],
];
const table = (who) => `<table><tr><th>title</th>${who === "member" ? "" : "<th>note</th>"}<th>shared</th></tr>${ROWS.map(([title, note, shared], at) =>
  who === "member" && !shared
    ? `<tr class="kept"><td colspan="2">not sent</td></tr>`
    : `<tr class="${at === 2 ? "new" : ""}"><td>${title}</td>${who === "member" ? "" : `<td>${note}</td>`}<td>${shared ? "yes" : "no"}</td></tr>`,
).join("")}</table>`;

async function write() {
  const page = await browser.newPage({ viewport: { width: 1200, height: 468 }, deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><style>${LOOK}
    body { height: 468px; padding: 40px; }
    .row { display: grid; grid-template-columns: 356px 1fr 356px 1fr 268px; }
    .place { position: relative; overflow: hidden; padding: 22px 16px 16px; border-radius: 12px; background: var(--panel); }
    .place h2, .place p { padding-left: 8px; } .place h2 { font-size: 21px; font-weight: 600; letter-spacing: -.02em; }
    .place p { color: var(--quiet); font-size: 16px; }
    .place::before { content: ""; position: absolute; inset: 0 0 auto; height: 5px; background: var(--ink); }
    .owner::before { background: var(--owner); } .member::before { background: var(--member); }
    table { width: 100%; margin-top: 14px; border-collapse: collapse; font: 14px/1.3 "Geist Mono"; }
    th { color: var(--quiet); font-weight: 400; text-align: left; } th, td { padding: 8px 0; border-top: 1px solid #3a3e3c; white-space: nowrap; }
    td, th { padding-inline: 8px !important; }
    .kept td { color: var(--quiet); background: repeating-linear-gradient(135deg, transparent 0 6px, #2f3331 6px 12px); }
    .new td { background: var(--ink); color: var(--ground); font-weight: 500; }
    .owner .new td { background: var(--owner); } .member .new td { background: var(--member); }
    .way { align-self: end; height: 40px; margin: 0 14px 13px; }
    .way svg { width: 100%; height: 40px; overflow: visible; }
    ol { display: grid; grid-template-columns: repeat(3, 1fr); gap: 44px; margin: 36px 0 0; padding: 0; list-style: none; }
    li b { display: block; margin-bottom: 4px; font-size: 24px; font-weight: 600; letter-spacing: -.03em; line-height: 1.2; }
    li { color: var(--quiet); font-size: 18px; } li b { color: var(--ink); }
    li i { display: inline-block; width: 30px; height: 30px; margin-right: 10px; border-radius: 6px; background: var(--ink); color: var(--ground); font: 600 18px/30px Geist; text-align: center; vertical-align: 2px; }
    li:first-child i { background: var(--owner); } li:last-child i { background: var(--member); }
  </style>
  <div class="row">
    <section class="place owner"><h2>Owner’s browser</h2><p>SQLite replica</p>${table("owner")}</section>
    <div class="way"><svg viewBox="0 0 80 40" preserveAspectRatio="none"><path d="M0 20H74M62 9l12 11-12 11" fill="none" stroke="#ffb08f" stroke-width="3" vector-effect="non-scaling-stroke"/></svg></div>
    <section class="place"><h2>Durable Object</h2><p>Every row, and the last word</p>${table("object")}</section>
    <div class="way"><svg viewBox="0 0 80 40" preserveAspectRatio="none"><path d="M0 20H74M62 9l12 11-12 11" fill="none" stroke="#8cc8ff" stroke-width="3" vector-effect="non-scaling-stroke"/></svg></div>
    <section class="place member"><h2>Member’s browser</h2><p>SQLite replica</p>${table("member")}</section>
  </div>
  <ol>
    <li><b><i>1</i>It shows at once</b>Your method runs in the browser’s own SQLite. Offline too: then the write waits.</li>
    <li><b><i>2</i>The server decides</b>The same method runs again in the Durable Object. A refusal undoes it on the device.</li>
    <li><b><i>3</i>Each role gets its rows</b>The rule for a role says which rows and columns are sent. The rest never leaves the server.</li>
  </ol>`);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: file("write.png") });
}

async function demo() {
  const open = async (options) => {
    const context = await browser.newContext({ colorScheme: "light", ...options });
    return context.newPage();
  };
  const cards = (page) => page.locator("[data-card]");
  const add = async (page, column, titles) => {
    await page.getByRole("button", { name: `New card in ${column}` }).click();
    const field = page.getByRole("textbox", { name: `New card in ${column}` });
    for (const title of titles) {
      await field.fill(title);
      await page.keyboard.press("Enter");
    }
    await page.keyboard.press("Escape");
  };
  const laptop = await open({ viewport: { width: 940, height: 600 }, deviceScaleFactor: 2 });
  await laptop.goto(DEMO);
  await laptop.getByRole("button", { name: "Start a board", exact: true }).click();
  await cards(laptop).first().waitFor();
  await add(laptop, "Doing", ["Write the release notes", "Test with two people"]);
  await add(laptop, "Done", ["Pick a date"]);
  const { defaultBrowserType: _, ...phoneOf } = devices["Pixel 7"];
  const phone = await open({ ...phoneOf, viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 });
  await phone.goto(laptop.url());
  await phone.locator('[data-card="Pick a date"]').waitFor({ state: "attached" });
  await add(phone, "To do", ["Call the printer"]);
  await laptop.locator('[data-card="Call the printer"]').waitFor();
  await phone.getByRole("button", { name: "Go offline" }).click();
  await add(phone, "To do", ["Order the badges"]);
  await phone.waitForTimeout(1200);
  await laptop.mouse.move(0, 0);
  const shot = async (page) => `data:image/png;base64,${(await page.screenshot()).toString("base64")}`;
  const [wide, narrow] = [await shot(laptop), await shot(phone)];
  const page = await browser.newPage({ viewport: { width: 1200, height: 650 }, deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><style>${LOOK}
    body { position: relative; height: 650px; }
    img { display: block; width: 100%; }
    .shot { position: absolute; overflow: hidden; background: #f3f5f4; }
    .laptop { left: 40px; top: 84px; width: 822px; border-radius: 12px; }
    .phone { right: 40px; top: 84px; width: 270px; border: 6px solid #3a3e3c; border-radius: 30px; }
    h2 { position: absolute; top: 34px; font-size: 24px; font-weight: 600; letter-spacing: -.03em; line-height: 1.2; }
  </style>
  <h2 style="left:40px">A laptop, online</h2><h2 style="left:890px">A phone, offline</h2>
  <div class="shot laptop"><img src="${wide}"></div><div class="shot phone"><img src="${narrow}"></div>`);
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
  await page.screenshot({ path: file("demo.png") });
}

try {
  if (wanted("header")) await header();
  if (wanted("write")) await write();
  if (wanted("demo")) await demo();
} finally {
  await browser.close();
}
