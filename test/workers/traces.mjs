import { buildSimulation } from "../simulation/build.mjs";

/** How many simulated runs a real object goes through; `TRACES=1000 pnpm test:workers` for more. */
const TRACES = Number(process.env.TRACES ?? 100);
const STEPS = 160;

export default async function setup(project) {
  const { trace } = await import(await buildSimulation("traces"));
  const traces = [];
  for (let seed = 1; traces.length < TRACES; seed++) {
    const made = await trace(seed, STEPS);
    if (made) traces.push(made);
  }
  // The simulated people have an identity apart from their user ID; the examples' callers don't.
  project.provide("traces", JSON.stringify(traces).replaceAll("test|", ""));
}
