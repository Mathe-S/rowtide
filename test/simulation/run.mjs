import initialize from "@sqlite.org/sqlite-wasm";
import { ADMIN, CARDS, identityOf, NO_PART, PARTS, PEOPLE, ROOT } from "./definition.mjs";
import { SimDevice } from "./device.mjs";
import { SimObject } from "./object.mjs";
import { random, World } from "./world.mjs";

/**
 * One simulated run. `plan(seed, steps)` makes it as data: who takes part
 * and a list of steps. `simulate(plan)` runs the steps and says what went
 * wrong, if anything did. A step names no more than it needs, so any part of
 * the list can be left out and the rest still runs: that is how a failure is
 * shortened (shrink.mjs).
 *
 * Seven things must hold:
 *
 * | Name        | What                                                                 | Looked at |
 * |-------------|----------------------------------------------------------------------|-----------|
 * | `replica`   | A replica that says it is current holds the rows its person may see, within the parts it holds | whenever nothing is on its way to it |
 * |             | A write that waits shows in the replica                               | every step |
 * | `shown`     | What a tab shows of a watched query is what the replica says, also when a change was told not to matter to it; and so are its TanStack DB collections and a live join of two | whenever nothing is on its way to it |
 * | `leak`      | No message holds a row, column or removed ID its person may not see, nor a row of a part the device didn't ask for | every message |
 * | `ran-twice`, `told` | A write runs once, or ended refused or expired, and someone was told which | every write |
 * | `schema`    | An object gets no write as another release of the application made it   | every write sent |
 * | `other-life` | A write made before the object started over doesn't run after it      | every write |
 * | `stuck`     | Once nothing fails any more, every device is current with every part its tabs use and no write waiting | the end |
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** What may go wrong in a run. Each run has some of them, so that one doesn't always hide another. */
export const FAULTS = ["cut", "silent", "tabs", "browser", "disk", "requests", "offline", "sleep", "prune", "wipe", "restore", "roles", "days", "replace"];

const pick = (r, list) => list[Math.floor(r() * list.length)];

export function plan(seed, length = 300) {
  const r = random(seed);
  const faults = FAULTS.filter(() => r() < 0.4);
  const has = (name) => faults.includes(name);
  // The second person twice: two devices of one person.
  const devices = PEOPLE.concat("bob").slice(0, 1 + Math.floor(r() * 4));
  const setup = { seed, devices, faults, skew: r() < 0.3 ? Math.round((r() - 0.5) * 6 * MINUTE) : 0, numbers: r() < 0.8 };
  // From numbers of its own, so that what a seed's steps are stays as it was.
  const more = random(seed ^ 0x11317);
  setup.limits = more() < 0.5 ? { deltaRows: 1 + Math.floor(more() * 4), deltaSize: 20 + Math.floor(more() * 200), catchUpRows: 2 + Math.floor(more() * 12) } : undefined;
  setup.checks = more() < 0.5 ? 1 : 0;
  setup.unsent = more() < 0.4 ? Array.from({ length: 4 }, () => 1 + Math.floor(more() * 120)) : [];
  setup.pages = more() < 0.7 ? { rows: 1 + Math.floor(more() * 3) } : null;
  // The release before this one, at either end, and changed for this one or back while they work.
  setup.build = !setup.numbers || more() < 0.15 ? "before" : "now";
  setup.builds = devices.map(() => (more() < 0.2 ? "before" : "now"));
  const other = () => (more() < 0.65 ? "now" : "before");
  const releases = [
    ...(more() < 0.35 ? Array.from({ length: 1 + Math.floor(more() * 3) }, () => ({ do: "deploy", build: other() })) : []),
    ...(more() < 0.35 ? Array.from({ length: 1 + Math.floor(more() * 3) }, () => ({ do: "update", device: Math.floor(more() * devices.length), build: other() })) : []),
  ];
  // The application's own next release, with another schema: the site and the object change, one before the other, and the pages when they load again.
  const other3 = random(seed ^ 0x6a09e);
  const some = (most, make) => Array.from({ length: Math.floor(other3() * (most + 1)) }, make);
  const upgrade = other3() < 0.4;
  if (upgrade) releases.push({ do: "site" }, { do: "upgrade" }, ...some(6, () => ({ do: "reload", device: Math.floor(other3() * devices.length) })));
  if (other3() < 0.5) releases.push(...some(8, () => ({ do: "cancel", device: Math.floor(other3() * devices.length), at: other3() })));
  const steps = [];
  let marks = 0;
  const device = () => Math.floor(r() * devices.length);
  // Half the closed tabs crash. The others leave, most of them right after a write.
  const leaving = () => (more() < 0.5 ? {} : { leaves: true, ...(more() < 0.7 ? { last: { id: pick(more, CARDS), mark: `l${++marks}` } } : {}) });
  const fault = {
    cut: () => ({ do: "cut", device: device() }),
    silent: () => ({ do: "silent", device: device() }),
    tabs: () => pick(r, [() => ({ do: "close-tab", device: device(), tab: Math.floor(r() * 2), ...leaving() }), () => ({ do: "new-tab", device: device() })])(),
    browser: () => ({ do: "browser", device: device() }),
    disk: () => ({ do: "disk", device: device(), after: Math.floor(r() * 40) }),
    requests: () => ({ do: "requests", device: device(), fail: 1 + Math.floor(r() * 2) }),
    offline: () => ({ do: "offline", device: device(), on: r() < 0.4 }),
    sleep: () => ({ do: "sleep" }),
    prune: () => ({ do: "prune", window: pick(r, [0, 1_000, MINUTE]) }),
    wipe: () => ({ do: "wipe" }),
    restore: () => ({ do: r() < 0.5 ? "back-up" : "restore" }),
    roles: () => ({ do: "role", person: pick(r, PEOPLE), role: pick(r, ["editor", "reader", "reader", null]) }),
    days: () => ({ do: "days", ms: Math.round(r() * 9 * DAY) }),
    replace: () => ({ do: "replace", card: pick(r, CARDS), owner: pick(r, PEOPLE) }),
  };
  const commit = () =>
    pick(r, [
      () => ["cards.add", { id: pick(r, CARDS), body: "x", owner: identityOf(pick(r, PEOPLE)), hint: "only editors", tags: [pick(r, ["p", "q"])] }],
      () => ["cards.retag", { id: pick(r, CARDS), tags: r() < 0.5 ? ["p"] : ["q", "z"] }],
      () => ["cards.update", { id: pick(r, CARDS), owner: identityOf(pick(r, PEOPLE)) }],
      () => ["cards.update", { id: pick(r, CARDS), archived: r() < 0.5 }],
      () => ["cards.rename", { from: pick(r, CARDS), to: pick(r, CARDS) }],
      () => ["cards.remove", { id: pick(r, CARDS) }],
      () => ["comments.add", { cardId: pick(r, CARDS), body: "k" }],
      () => ["cards.append", { id: pick(r, CARDS), mark: `s${++marks}` }],
    ])();
  while (steps.length < length) {
    const x = r();
    if (x < 0.66) steps.push({ do: "run", at: Math.floor(r() * 1000) / 1000, count: 1 + Math.floor(r() * 6) });
    else if (x < 0.74) steps.push({ do: "pass", ms: Math.round(r() < 0.8 ? r() * 1_000 : r() * (r() < 0.8 ? 20_000 : 11 * MINUTE)) });
    else if (x < 0.83)
      steps.push(
        r() < 0.8
          ? { do: "write", device: device(), tab: Math.floor(r() * 2), method: "cards.append", args: { id: pick(r, CARDS), mark: `w${++marks}`, refuse: r() < 0.1 } }
          : { do: "write", device: device(), tab: Math.floor(r() * 2), method: "cards.create", args: { id: pick(r, CARDS), mark: `n${++marks}` } },
      );
    else if (x < 0.94) {
      const [method, args] = commit();
      steps.push({ do: "commit", method, args });
    } else if (faults.length) {
      const name = pick(r, faults);
      // Some that would leave little else to see are rarer.
      if (["wipe", "days", "browser", "restore", "silent"].includes(name) && r() < 0.5) continue;
      if (has(name)) steps.push(fault[name]());
    }
  }
  if (upgrade) for (const step of steps) if (step.do === "write" && other3() < 0.2) step.args.gone = true;
  // The rows in parts. The build before knows of none.
  const other7 = random(seed ^ 0x3c6ef);
  if (other7() < 0.45) {
    const parts = () => [...PARTS.filter(() => other7() < 0.25), ...(other7() < 0.05 ? [NO_PART] : [])];
    setup.parts = devices.map(() => ({ used: parts(), keepMs: pick(other7, [0, 5_000, 2 * MINUTE, 7 * DAY]) }));
    setup.build = "now";
    setup.builds = devices.map(() => "now");
    setup.numbers = true;
    for (let at = releases.length - 1; at >= 0; at--) if (releases[at].build === "before") releases.splice(at, 1);
    for (let left = 1 + Math.floor(other7() * 20); left > 0; left--)
      steps.splice(Math.floor(other7() * steps.length), 0, { do: "use", device: Math.floor(other7() * devices.length), tab: Math.floor(other7() * 2), used: parts() });
    // Long enough for one that isn't used to go.
    for (let left = Math.floor(other7() * 8); left > 0; left--) steps.splice(Math.floor(other7() * steps.length), 0, { do: "pass", ms: 5_000 + Math.round(other7() * 70_000) });
  }
  // Half the times nothing gets through, the server is down and the device doesn't know.
  const other10 = random(seed ^ 0x2d0e5);
  for (const step of steps) if (step.do === "offline" && step.on && other10() < 0.5) step.server = true;
  // The next release leaves the shared worker's file as it was: tabs opened from then on join the hub of those before them. The build before knows of no such tabs.
  const other11 = random(seed ^ 0x1f83d);
  const besides = [];
  if (upgrade && other11() < 0.5) {
    setup.oneWorker = true;
    setup.builds = devices.map(() => "now");
    for (let at = releases.length - 1; at >= 0; at--) if (releases[at].do === "update") releases.splice(at, 1);
    for (let left = 2 + Math.floor(other11() * 8); left > 0; left--)
      besides.push(other11() < 0.7 ? { do: "new-tab", device: Math.floor(other11() * devices.length) } : { do: "close-tab", device: Math.floor(other11() * devices.length), tab: Math.floor(other11() * 3), leaves: true });
  }
  for (const step of releases) steps.splice(Math.floor(more() * steps.length), 0, step);
  const from = steps.findIndex((step) => step.do === "site");
  for (const step of besides) steps.splice(from + 1 + Math.floor(other11() * (steps.length - from)), 0, step);
  // The holding tab closes around the refusal of another's write, and then the browser: rare by chance alone.
  const other9 = random(seed ^ 0x510e5);
  const some9 = (most) => ({ do: "run", at: Math.floor(other9() * 1000) / 1000, count: 1 + Math.floor(other9() * most) });
  for (let left = other9() < 0.15 ? 4 : 0; left > 0; left--) {
    const at = Math.floor(other9() * devices.length);
    const refused = { do: "write", device: at, tab: 1, method: "cards.append", args: { id: pick(other9, CARDS), mark: `z${left}`, refuse: true } };
    steps.push({ do: "new-tab", device: at }, some9(200), { do: "pass", ms: 1_000 }, refused, { do: "until-refused", device: at, at: other9() }, { do: "close-tab", device: at, tab: 0, leaves: true }, { do: "until-refused", device: at, at: other9(), read: true }, some9(6), { do: "browser", device: at });
  }
  return { setup, steps };
}

let sqlite;
const loadSqlite = () =>
  (sqlite ??= initialize().then((sqlite3) => {
    // Every refused statement would be a line; the run keeps what matters.
    sqlite3.config.warn = sqlite3.config.error = () => undefined;
    return sqlite3;
  }));

/** What a real object can be put through too: no made-up days, no backup, nothing written past its methods. */
const REPLAYED = ["cut", "silent", "tabs", "browser", "disk", "requests", "offline", "sleep", "prune", "roles"];

/** What the object of a run was asked and what it sent (object.mjs), or null when a token ran out, which a real clock wouldn't show. */
export async function trace(seed, length) {
  const { setup, steps } = plan(seed, length);
  const faults = setup.faults.filter((name) => REPLAYED.includes(name)).concat("sleep");
  const kept = steps.filter(({ do: name }) => !["wipe", "restore", "back-up", "days", "replace", "deploy", "update", "site", "upgrade", "reload", "use", "until-refused"].includes(name));
  // A sleep every so often, and all of the log pruned: which entries are old depends on the clock.
  const played = kept.flatMap((step, at) => [...(step.do === "prune" ? [{ do: "pass", ms: 1 }, { ...step, window: 0 }] : [step]), ...(at % 40 === 39 ? [{ do: "sleep" }] : [])]);
  const result = await simulate({ setup: { ...setup, faults, skew: 0, numbers: true, build: "now", builds: [], pages: null, limits: undefined, checks: 0, unsent: [], parts: undefined }, steps: played });
  if (result.problem) throw new Error(`Seed ${seed}: ${result.problem.join(": ")}`);
  return result.counts.expired ? null : { seed, steps: result.trace };
}

/** Runs a plan. `problem` is `[invariant, text]` or null; `at` the step it showed at (the number of steps when only at the end). */
export async function simulate({ setup, steps }, { log = null } = {}) {
  const sqlite3 = await loadSqlite();
  const counts = Object.fromEntries(
    ["commits", "accepted", "refused", "repeated", "checked", "compared", "snapshots", "requests", "failedRequests", "failedStatements", "sockets", "holders", "expired", "checksums", "unsent", "paged", "pages", "otherLife", "protocol1", "protocol2", "releases", "kept", "late", "unfit", "cancelled", "unknown", "followed", "unfollowed", "refusedParts", "reran", "spared", "reread", "fed", "refed", "outages", "beside", "passed"].map(
      (name) => [name, 0],
    ),
  );
  const done = {};
  const world = new World(setup.seed);
  const restore = world.install();
  let object;
  let devices = [];
  try {
    object = new SimObject(world, sqlite3, { ...setup, parts: Boolean(setup.parts), counts });
    let ids = 0;
    const nextId = (kind) => `${kind}-${++ids}`;
    object.mutate(ADMIN, "members.set", { identity: ROOT.identity, role: "editor" }, nextId("role"));
    for (const person of PEOPLE)
      object.mutate(ADMIN, "members.set", { identity: identityOf(person), role: person === "ann" ? "editor" : "reader" }, nextId("role"));
    devices = setup.devices.map((person, index) => new SimDevice(world, sqlite3, object, index, person, counts, setup.builds?.[index], setup.parts?.[index] ? { ...setup.parts[index] } : null));
    for (const device of devices) device.oneWorker = setup.oneWorker === true;
    if (log) for (const device of devices) device.log = (text) => log(text, world);
    for (const device of devices) device.start();

    // The build before ends every write that waits when a replica stops, also one that ran and whose answer was on its way.
    // It also calls one `expired` without asking whether it had run, and one refused that its next page sends again.
    const lost = (device, write) =>
      ("ok" in (write.heard ?? {}) && ["forbidden", "unavailable"].includes(write.heard?.error?.code)) || (device.wasBefore && write.late?.outcome === "expired") || (write.unrecorded && write.heard.outcome === "refused");
    const noAccess = new Set();
    const mayNotSay = setup.build === "before" || setup.faults.includes("days") || steps.some((step) => step.do === "deploy");
    const compared = new Map();
    const problem = () => {
      if (object.problems.length) return object.problems[0];
      if (world.errors.length) return ["error", String(world.errors[0]?.stack ?? world.errors[0])];
      for (const device of devices) {
        if (device.problems.length) return device.problems[0];
        for (const write of device.writes.values()) {
          if (write.heard?.outcome === "confirmed" && !object.ran.has(write.id) && !write.undone) return ["told", `${write.method} ${write.id} was confirmed and never ran`];
          if (write.life && object.ranIn.has(write.id) && object.ranIn.get(write.id) !== write.life)
            return ["other-life", `${write.method} ${write.id} was made over rows that are gone, and ran`];
          for (const told of [write.heard, write.late]) {
            if (!["refused", "expired"].includes(told?.outcome) || !object.ran.has(write.id) || object.tooOld.has(write.id) || lost(device, write)) continue;
            return ["told", `${write.method} ${write.id} ran, and its person heard ${JSON.stringify(told)}`];
          }
          // An object of this build, asked in time, always knows.
          if ([write.heard, write.late].some((told) => told?.outcome === "unknown") && device.build === "now" && !write.undone && !noAccess.has(device.person) && !mayNotSay)
            return ["told", `${write.method} ${write.id} may have run, its person heard, and the object was there to ask`];
          if (write.cancelled && object.everRan.has(write.id)) return ["told", `${write.method} ${write.id} was taken back, and ran`];
        }
        // A write that failed to run again for the disk's sake shows at the next rebase.
        const [unseen] = setup.faults.includes("disk") ? [] : device.unseen();
        if (unseen) return ["replica", `${device.name} doesn't show ${unseen.method} ${unseen.id}, which waits`];
        if (!device.quiet || device.replica.version !== object.version) continue;
        const key = `${object.life} ${object.version} ${device.replica.version} ${counts.checked} ${counts.snapshots}`;
        if (compared.get(device) === key) continue;
        compared.set(device, key);
        counts.compared++;
        const found = device.differences();
        if (found.length) return ["replica", `${device.name} says it is current at ${device.replica.version}: ${found.join("; ")}`];
      }
      return null;
    };

    const outdated = async () => {
      for (const device of devices) {
        const found = await device.outdated();
        if (found) return ["shown", found];
      }
      return null;
    };

    for (let at = 0; at < steps.length; at++) {
      const step = steps[at];
      if (log && step.do !== "run") log(`${at} ${JSON.stringify(step)}`, world);
      if (await take(step)) done[step.do] = (done[step.do] ?? 0) + 1;
      await world.settle();
      const found = problem() ?? (await outdated());
      if (found) return { problem: found, at, counts, done };
    }

    // Nothing fails from here on: every device gets current, and every write ends. A release that began is finished.
    if (object.release === 2 || devices.some((device) => device.site === 2)) {
      object.upgrade();
      for (const device of devices) device.site = 2;
    }
    for (const device of devices) {
      device.online = true;
      device.failAfter = null;
      device.failRequests = 0;
      if (!device.hub) device.start();
      // Access that came back is seen by a tab opened after it.
      if (device.tabs.some((tab) => tab.status?.phase === "forbidden")) {
        device.stop();
        device.start();
      }
      if (!device.tabs.length) device.newTab();
      if (!device.tabs.some((tab) => tab.holder)) device.hold();
    }
    const until = world.now + 30 * MINUTE;
    let turns = 0;
    const ended = (device) => {
      if (device.reload()) return false;
      // Beside a tab of the other release, which only asks the server, another says so.
      const refused = device.tabs.some((tab) => tab.status?.phase === "forbidden");
      if (refused && object.callerOf(device.caller())) {
        device.stop();
        device.start();
        return false;
      }
      if (!object.callerOf(device.caller())) return !device.tabs[0].status || refused;
      return device.quiet && device.replica.version === object.version && device.complete;
    };
    while (!(devices.every(ended) && !world.ready().length)) {
      const ready = world.ready();
      if (ready.length) for (const lane of ready) await world.run(lane, 20);
      else await world.pass(world.untilNext() ?? MINUTE);
      const found = problem() ?? (await outdated());
      if (found) return { problem: found, at: steps.length, counts, done };
      if (world.now > until || ++turns > 20_000) {
        const say = (device) =>
          `${device.name} ${JSON.stringify(device.tabs[0]?.status)}, at ${device.replica?.version} of ${object.version}, writes ${JSON.stringify(device.replica && !device.replica.closed ? device.replica.undo.writes() : null)}${device.complete ? "" : `, holds ${[...device.replica.scopes].join(" ")}`}`;
        return { problem: ["stuck", devices.filter((device) => !ended(device)).map(say).join("; ") || "work without end"], at: steps.length, counts, done };
      }
    }
    // What a person made and the replica took: run, or its end told or kept to be told.
    for (const device of devices) {
      for (const write of device.writes.values()) {
        if (!(write.accepted || write.left) || object.ran.has(write.id) || write.undone || write.cancelled || write.cancelling) continue;
        // One on its way to a tab that closed is the tab's to have shown (docs/limitations.md).
        const left = device.tabs.includes(write.tab) ? (write.heard?.outcome !== "kept" && write.heard) || write.late : ((write.heard?.outcome !== "kept" && write.heard) || write.late || device.posted.has(write.id));
        // What someone without access is told lasts as long as the browser is open (docs/limitations.md).
        if (!left && object.callerOf(device.caller()) && !noAccess.has(device.person))
          return { problem: ["told", `${write.method} ${write.id} never ran, and no one was told`], at: steps.length, counts, done };
      }
    }
    return { problem: null, at: steps.length, counts, done, trace: object.trace };

    /** An object starts over in a new run of it, later than its last commit. */
    async function takesTime() {
      await world.pass(1_000);
    }

    /** Does one step; false when there was nothing to do it to. */
    async function take(step) {
      const device = step.device === undefined ? null : devices[step.device % devices.length];
      switch (step.do) {
        case "run": {
          const ready = world.ready();
          if (!ready.length) return false;
          await world.run(ready[Math.floor(step.at * ready.length)], step.count);
          return true;
        }
        case "until-refused": {
          // The object has said no, and the device hasn't read it. Or it has (`read`), and the next holder hasn't begun.
          const heard = () => (step.read ? device.refusalsRead : device.refusalsSent);
          const before = heard();
          for (let turn = 0; turn < 200 && heard() === before; turn++) {
            const ready = world.ready().filter(({ name }) => !step.read || !name.includes("holder"));
            if (!ready.length) return turn > 0;
            await world.run(ready[Math.floor(((step.at * 997 * (turn + 1)) % 1) * ready.length)], 1);
          }
          return true;
        }
        case "pass":
          await world.pass(step.ms);
          return true;
        case "days":
          world.jump(step.ms);
          return true;
        case "write":
          if (!device.hub || !device.tabs.length) return false;
          device.write(step.tab, step.method, step.args, nextId("write"));
          return true;
        case "commit":
          object.mutate(ROOT, step.method, step.args, nextId("commit"));
          return true;
        case "replace":
          object.write("INSERT OR REPLACE INTO cards (id, owner, body, archived) VALUES (?, ?, 'replaced', 0)", step.card, identityOf(step.owner));
          return true;
        case "role":
          object.mutate(ADMIN, "members.set", { identity: identityOf(step.person), role: step.role }, nextId("role"));
          if (step.role === null) noAccess.add(step.person);
          return true;
        case "cut":
          if (!device.connected) return false;
          device.cut();
          return true;
        case "silent":
          if (!device.connected) return false;
          device.cut(false);
          return true;
        case "offline":
          if (device.online === !step.on) return false;
          device.online = !step.on;
          device.serverDown = step.on && step.server === true;
          if (device.serverDown) counts.outages++;
          if (step.on) device.cut();
          return true;
        case "new-tab":
          if (!device.hub || device.tabs.length > 2) return false;
          device.newTab();
          return true;
        case "close-tab": {
          if (!device.hub || device.tabs.length < 2) return false;
          if (step.last) device.write(step.tab, "cards.append", step.last, nextId("write"));
          if (device.closeTab(step.tab % device.tabs.length, step.leaves)) device.hold();
          return true;
        }
        case "browser":
          device.stop();
          device.start();
          return true;
        case "disk":
          device.failAfter = step.after;
          return true;
        case "requests":
          device.failRequests = step.fail;
          return true;
        case "sleep":
          object.sleep();
          return true;
        case "prune":
          object.prune(step.window);
          return true;
        case "deploy":
          return object.deploy(step.build);
        case "update":
          return device.update(step.build);
        case "site":
          for (const each of devices) each.site = 2;
          return true;
        case "upgrade":
          return object.upgrade();
        case "reload":
          return device.reload();
        case "cancel":
          return device.cancel(step.at);
        case "use":
          return Boolean(device.hub && device.parts && device.use(step.tab, step.used));
        case "wipe":
          await takesTime();
          object.wipe();
          for (const each of devices) for (const write of each.writes.values()) write.undone = true;
          return true;
        case "back-up":
          object.backUp();
          return true;
        case "restore": {
          await takesTime();
          if (!object.restore()) return false;
          for (const each of devices) for (const write of each.writes.values()) write.undone = true;
          return true;
        }
      }
      throw new Error(`Unknown step ${step.do}`);
    }
  } finally {
    for (const device of devices) {
      try {
        if (device.hub) device.stop();
      } catch {
        // The run's problem is what matters.
      }
    }
    object?.db.close();
    await world.settle();
    restore();
  }
}
