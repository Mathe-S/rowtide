/**
 * Shortens a failing plan: leaves out ever smaller parts of its steps, then
 * makes those left simpler, as long as the same invariant still breaks.
 * `run(plan)` gives what `simulate` does.
 */
export async function shrink(plan, run, { turns = 3_000 } = {}) {
  const first = await run(plan);
  if (!first.problem) throw new Error("The plan doesn't fail");
  const [kind] = first.problem;
  let left = turns;
  let best = { plan: { setup: plan.setup, steps: plan.steps.slice(0, first.at + 1) }, result: first };
  const attempt = async (setup, steps) => {
    if (left-- <= 0) return false;
    const next = { setup, steps };
    const result = await run(next).catch(() => ({ problem: null }));
    if (result.problem?.[0] !== kind) return false;
    best = { plan: { setup, steps: steps.slice(0, result.at + 1) }, result };
    return true;
  };
  await attempt(best.plan.setup, best.plan.steps);

  const cut = async () => {
    for (let size = Math.ceil(best.plan.steps.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let from = 0; from < best.plan.steps.length; ) {
        const { setup, steps } = best.plan;
        if (!(await attempt(setup, [...steps.slice(0, from), ...steps.slice(from + size)]))) from += size;
      }
    }
  };
  const simpler = async () => {
    const { setup } = best.plan;
    for (let count = 1; count < setup.devices.length; count++) if (await attempt({ ...setup, devices: setup.devices.slice(0, count) }, best.plan.steps)) break;
    if (best.plan.setup.skew) await attempt({ ...best.plan.setup, skew: 0 }, best.plan.steps);
    if (best.plan.setup.pages) await attempt({ ...best.plan.setup, pages: null }, best.plan.steps);
    if (best.plan.setup.builds?.includes("before")) await attempt({ ...best.plan.setup, builds: [] }, best.plan.steps);
    if (best.plan.setup.build === "before") await attempt({ ...best.plan.setup, build: "now" }, best.plan.steps);
    if (!best.plan.setup.numbers) await attempt({ ...best.plan.setup, numbers: true }, best.plan.steps);
    for (let at = 0; at < best.plan.steps.length; at++) {
      const change = async (fields) => {
        const { setup: now, steps } = best.plan;
        if (at < steps.length) await attempt(now, steps.with(at, { ...steps[at], ...fields }));
      };
      const step = best.plan.steps[at];
      if (step.do === "run" && step.count > 1) await change({ count: 1 });
      if (step.do === "run" && step.at > 0) await change({ at: 0 });
      if (step.do === "pass" && step.ms > 1_000) await change({ ms: 1_000 });
    }
  };
  for (let before = Infinity; best.plan.steps.length < before && left > 0; ) {
    before = best.plan.steps.length;
    await cut();
    await simpler();
  }
  return best;
}
