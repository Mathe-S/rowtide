import { chromium, firefox, webkit } from "playwright";
import { freePort, profiles } from "./harness.mjs";
import { verifyDemo } from "./demo.mjs";
import { verifyNotes } from "./notes.mjs";
import { verifyShelf } from "./shelf.mjs";
import { verifyWorkspace } from "./workspace.mjs";

/**
 * Runs the examples' browser checks: `node verify/run.mjs [notes] [workspace] [shelf] [demo] [--browser <names>]`.
 * Build the pages first (`pnpm build`).
 *
 * `--browser` (or `ROWTIDE_BROWSER`) names the engines, separated by commas:
 * `chromium` (the default), `webkit`, `firefox`, or `all`. They run one after
 * another, each person in a browser profile of their own.
 * `ROWTIDE_EXAMPLES_PORT` fixes the ports (it, the next three, and it
 * plus 50 and 53 for two proxies); by default each server gets a free port.
 */

const TYPES = { chromium, webkit, firefox };
const args = process.argv.slice(2);
const flag = args.findIndex((arg) => arg === "--browser" || arg.startsWith("--browser="));
const named = (flag === -1 ? process.env.ROWTIDE_BROWSER : args[flag].includes("=") ? args[flag].split("=")[1] : args[flag + 1]) || "chromium";
const engines = named === "all" ? Object.keys(TYPES) : named.split(",").map((name) => name.trim());
for (const engine of engines) if (!Object.hasOwn(TYPES, engine)) throw new Error(`No browser called "${engine}": use chromium, webkit, firefox or all`);
const wanted = args.filter((arg, index) => !arg.startsWith("--") && (flag === -1 || index !== flag + 1));

const fixed = process.env.ROWTIDE_EXAMPLES_PORT ? Number(process.env.ROWTIDE_EXAMPLES_PORT) : null;
const port = async (offset) => (fixed === null ? freePort() : fixed + offset);
const suites = {
  notes: async (browser, engine) => verifyNotes(browser, await port(0), await port(50), engine),
  workspace: async (browser, engine) => verifyWorkspace(browser, await port(1), engine),
  shelf: async (browser) => verifyShelf(browser, await port(3), await port(53)),
  demo: async (browser) => verifyDemo(browser, await port(2)),
};

let ok = true;
for (const engine of engines) {
  const started = Date.now();
  console.log(`\n${engine}`);
  const browser = profiles(TYPES[engine]);
  try {
    for (const [name, run] of Object.entries(suites)) {
      if (wanted.length && !wanted.includes(name)) continue;
      console.log(name);
      ok = (await run(browser, engine)) && ok;
    }
  } finally {
    await browser.close();
  }
  console.log(`${engine}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
process.exit(ok ? 0 : 1);
