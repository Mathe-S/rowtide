import { chromium } from "playwright";
import { verifyNotes } from "./notes.mjs";
import { verifyWorkspace } from "./workspace.mjs";

/** Runs the examples' browser checks: `node verify/run.mjs [notes] [workspace]`. Build the pages first (`pnpm build`). */

const wanted = process.argv.slice(2);
const suites = { notes: (browser) => verifyNotes(browser, 8811), workspace: (browser) => verifyWorkspace(browser, 8812) };
const browser = await chromium.launch();
let ok = true;
try {
  for (const [name, run] of Object.entries(suites)) {
    if (wanted.length && !wanted.includes(name)) continue;
    console.log(name);
    ok = (await run(browser)) && ok;
  }
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
