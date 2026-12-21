import { chromium, firefox, webkit } from "playwright";

/** The three engines the browser checks run in, picked with `--chromium`, `--webkit` and `--firefox` (default: all, one at a time). */

const TYPES = { chromium, webkit, firefox };

export function enginesFrom(argv) {
  const picked = Object.keys(TYPES).filter((name) => argv.includes(`--${name}`));
  return picked.length ? picked : Object.keys(TYPES);
}

/**
 * A browser with a profile directory of its own, so the private file system
 * and Web Locks last across tabs and across a relaunch on the same
 * directory. Chromium is its full build in new headless mode: the headless
 * shell lacks some worker features.
 */
export const launchPersistent = (engine, dir) => TYPES[engine].launchPersistentContext(dir, engine === "chromium" ? { channel: "chromium" } : {});

/** A browser without a profile directory: its contexts are private windows. */
export const launchPrivate = (engine) => TYPES[engine].launch(engine === "chromium" ? { channel: "chromium" } : {});

/** Waits until `done()` is truthy, for something no page can report (the fake object's side). */
export async function until(done, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Collects pass and fail lines, with timings. */
export function checks() {
  const results = [];
  return {
    results,
    async check(engine, name, run) {
      const started = Date.now();
      try {
        const note = await run();
        results.push({ engine, name, ok: true, ms: Date.now() - started, note });
        console.log(`  ✓ ${name}${note ? ` (${note})` : ""}`);
      } catch (error) {
        results.push({ engine, name, ok: false, ms: Date.now() - started, error });
        console.log(
          `  ✗ ${name}\n    ${String(error?.stack ?? error)
            .split("\n")
            .slice(0, 8)
            .join("\n    ")}`,
        );
      }
    },
  };
}
