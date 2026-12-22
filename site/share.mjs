// Makes the two pictures other sites show: share.jpg, from the page's first
// screen, and apple-touch-icon.png, from icon.svg. Run it on a machine with a
// graphics card after changing either: node site/share.mjs

import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { serve } from "./serve.mjs";

const file = (name) => fileURLToPath(new URL("./public/" + name, import.meta.url));
const site = await serve();
const browser = await chromium.launch({ args: [process.platform === "darwin" ? "--use-angle=metal" : "--use-angle=gl", "--ignore-gpu-blocklist"] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, bypassCSP: true });
  await page.goto(site.url);
  await page.addStyleTag({ content: "nav, .lead, #motion { visibility: hidden } .hero h1 { font-size: 96px } .hero .wrap { padding-top: 118px }" });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: file("share.jpg"), quality: 86 });

  const icon = await browser.newPage({ viewport: { width: 180, height: 180 } });
  await icon.goto(site.url + "icon.svg");
  await icon.screenshot({ path: file("apple-touch-icon.png") });
} finally {
  await browser.close();
  site.close();
}
