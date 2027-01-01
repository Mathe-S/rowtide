import initialize from "@sqlite.org/sqlite-wasm";
import { ADMIN, CARDS, identityOf, LISTS, NO_PART, PARTS, PEOPLE, RELEASES_BY_RULES, ROOT } from "./definition.mjs";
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
 * Nine things must hold:
 *
 * | Name        | What                                                                 | Looked at |
 * |-------------|----------------------------------------------------------------------|-----------|
 * | `replica`   | A replica that says it is current holds the rows its person may see, within the parts it holds | whenever nothing is on its way to it |
 * |             | A write that waits shows in the replica                               | every step |
 * | `shown`     | What a tab shows of a watched query is what the replica says, also when a change was told not to matter to it; and so are its TanStack DB collections and a live join of two | whenever nothing is on its way to it |
 * | `leak`      | No message holds a row, column or removed ID its person may not see, nor a row of a part the device didn't ask for | every message |
 * | `ran-twice`, `told` | A write runs once, or ended refused or expired, and someone was told which; none ends because the object's storage refused | every write |
 * | `schema`    | An object gets no write as another release of the application made it   | every write sent |
 * | `order`     | A write doesn't go out ahead of an older one that waits in the same replica | every write sent |
 * | `other-life` | A write made before the object started over doesn't run after it      | every write |
 * | `passes`    | A hub lets its replicas go for another of its tabs no more often than its tabs and objects change | every step |
 * | `stuck`     | Once nothing fails any more, every device is current with every part its tabs use and no write waiting; and with what a deploy has reached, before it has reached the rest | the end |
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How often a hub may let its replicas go for another of its tabs, after so many changes that can be a reason: a tab or an object opened or closed, an object deployed, a person's access. */
const mayPass = (changes) => 1 + changes / 2;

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
  // There, with a second object of the kind that changed, and one of a kind that both releases have the same. Each tab has some of them open, and the deploy reaches one after the other.
  const other12 = random(seed ^ 0x5be0c);
  if (setup.oneWorker && !setup.parts) {
    const some = () => {
      const opens = [0.6, 0.6, 0.4].flatMap((share, at) => (other12() < share ? [at] : []));
      return opens.length ? opens : [Math.floor(other12() * 2)];
    };
    const object = () => 1 + Math.floor(other12() * 2);
    setup.objects = 3;
    setup.rules = other12() < 0.3;
    setup.opens = devices.map(some);
    for (const step of steps) {
      if (step.do === "new-tab") step.opens = some();
      if (["write", "commit", "role", "sleep"].includes(step.do) && other12() < 0.5) step.object = object();
      if (step.last && other12() < 0.5) step.last.object = object();
    }
    const more12 = [{ do: "upgrade", object: 1 }, { do: "upgrade", object: 2 }];
    for (let left = Math.floor(other12() * 8); left > 0; left--)
      more12.push({ do: other12() < 0.5 ? "open" : "shut", device: Math.floor(other12() * devices.length), tab: Math.floor(other12() * 3), object: Math.floor(other12() * 3) });
    // Out of one of them alone, and in again.
    for (let left = Math.floor(other12() * 5); left > 0; left--) more12.push({ do: "role", person: pick(other12, devices), role: pick(other12, [null, "editor"]), object: Math.floor(other12() * 3) });
    // Long enough for one that no tab has open any more to close.
    for (let left = Math.floor(other12() * 4); left > 0; left--) more12.push({ do: "pass", ms: 10_000 + Math.round(other12() * 5_000) });
    for (const step of more12) steps.splice(Math.floor(other12() * steps.length), 0, step);
    // Someone loses the object the deploy has reached, beside a tab of the release before that has only one open which it hasn't: rare by chance alone.
    if (other12() < 0.1) {
      const some12 = (most) => Array.from({ length: Math.floor(other12() * most) }, () => ({ do: "run", at: Math.floor(other12() * 1000) / 1000, count: 1 + Math.floor(other12() * 6) }));
      const later = () => [...some12(80), { do: "pass", ms: Math.floor(other12() * 2_000) }];
      setup.opens[0] = [1];
      steps.unshift(...later(), { do: "site" }, { do: "upgrade" }, { do: "new-tab", device: 0, opens: [0] }, ...later(), ...later(), { do: "role", person: devices[0], role: null }, ...later(), { do: "cut", device: 0 }, ...later(), ...later());
    }
  }
  // The browser ends their shared worker and starts it again under the open tabs, which send the new hub what they made.
  const other13 = random(seed ^ 0x9b05688c);
  if (setup.oneWorker && !setup.parts && other13() < 0.4) {
    for (let left = 1 + Math.floor(other13() * 3); left > 0; left--) steps.splice(Math.floor(other13() * steps.length), 0, { do: "hub", device: Math.floor(other13() * devices.length) });
    // The replica has a write that only an earlier page knew of, and one made after it, when the tab with the replicas is of the next release: rare by chance alone.
    if (other13() < 0.4) {
      const some13 = (most) => Array.from({ length: Math.floor(other13() * most) }, () => ({ do: "run", at: Math.floor(other13() * 1000) / 1000, count: 1 + Math.floor(other13() * 6) }));
      const later = (most = 40) => [...some13(most), { do: "pass", ms: 500 + Math.floor(other13() * 1_500) }];
      const id = pick(other13, CARDS);
      const writes = (tab) => ({ do: "write", device: 0, tab, method: tab ? "cards.append" : "cards.create", args: { id, mark: `y${tab}` } });
      setup.opens[0] = [0];
      const beside = [{ do: "site" }, { do: "new-tab", device: 0, opens: [other13() < 0.5 ? 1 : 0] }, { do: "new-tab", device: 0, opens: [0], release: 1 }];
      steps.unshift(...later(80), ...later(80), ...beside, ...later(80), { do: "offline", device: 0, on: true }, writes(0), ...later(), writes(2), ...later(), { do: "close-tab", device: 0, tab: 0, leaves: other13() < 0.5 }, ...later(), { do: "hub", device: 0 }, ...some13(20), { do: "offline", device: 0, on: false }, ...later());
    }
  }
  // The object is past its account's limits for a while, from the middle of something on. The mutants' seeds are without it.
  const other14 = random(seed ^ 0x4652d1);
  for (let left = other14() < 0.15 ? 1 + Math.floor(other14() * 3) : 0; left > 0; left--) {
    const at = Math.floor(other14() * steps.length);
    const object = setup.objects ? { object: Math.floor(other14() * setup.objects) } : {};
    steps.splice(at, 0, { do: "refuse", writes: other14() < 0.5, after: Math.floor(other14() * 30), ...object });
    steps.splice(at + 1 + Math.floor(other14() * 80), 0, { do: "recover", ...object });
  }
  // A browser gives fewer files than the replicas of three objects take: two for one that is open, one for another. The mutants' seeds are without it too.
  const other15 = random(seed ^ 0xc68c89);
  if (setup.objects && other15() < 0.4) {
    setup.files = devices.map(() => 3 + Math.floor(other15() * 3));
    // One that no tab has open holds a write that waits, or that was refused with no tab to hear of it, when another needs the room: rare by chance alone.
    if (other15() < 0.5) {
      const later = (most = 60) => [...Array.from({ length: Math.floor(other15() * most) }, () => ({ do: "run", at: Math.floor(other15() * 1000) / 1000, count: 1 + Math.floor(other15() * 6) })), { do: "pass", ms: 500 + Math.floor(other15() * 1_500) }];
      const offline = (on) => ({ do: "offline", device: 0, on });
      const first = Math.floor(other15() * 3);
      const [written, next] = other15() < 0.5 ? [(first + 1) % 3, (first + 2) % 3] : [(first + 2) % 3, (first + 1) % 3];
      const write = (method, args) => ({ do: "write", device: 0, tab: 1, object: written, method, args: { id: pick(other15, CARDS), mark: "v1", ...args } });
      setup.opens[0] = [first];
      steps.unshift(
        ...[...later(), ...later(), { do: "new-tab", device: 0, opens: [written] }, ...later(), ...later(), offline(true)],
        ...(other15() < 0.5
          ? [write("cards.create"), ...later(), { do: "browser", device: 0 }]
          : [write("cards.append", { refuse: true }), ...later(), { do: "close-tab", device: 0, tab: 1, leaves: true }, offline(false), ...later(), ...later(), { do: "pass", ms: 11_000 }]),
        ...[...later(), { do: "new-tab", device: 0, opens: [next] }, ...later(), ...later(), offline(false), ...later()],
      );
    }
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
  const kept = steps.filter(({ do: name }) => !["wipe", "restore", "back-up", "days", "replace", "deploy", "update", "site", "upgrade", "reload", "use", "until-refused", "open", "shut", "hub", "refuse", "recover"].includes(name));
  // One object alone.
  for (const step of kept) {
    delete step.object;
    delete step.release;
    delete step.last?.object;
    delete step.opens;
  }
  // A sleep every so often, and all of the log pruned: which entries are old depends on the clock.
  const played = kept.flatMap((step, at) => [...(step.do === "prune" ? [{ do: "pass", ms: 1 }, { ...step, window: 0 }] : [step]), ...(at % 40 === 39 ? [{ do: "sleep" }] : [])]);
  const result = await simulate({ setup: { ...setup, faults, skew: 0, numbers: true, build: "now", builds: [], pages: null, limits: undefined, checks: 0, unsent: [], parts: undefined, objects: undefined, opens: undefined, files: undefined }, steps: played });
  if (result.problem) throw new Error(`Seed ${seed}: ${result.problem.join(": ")}`);
  return result.counts.expired ? null : { seed, steps: result.trace };
}

/** Runs a plan. `problem` is `[invariant, text]` or null; `at` the step it showed at (the number of steps when only at the end). */
export async function simulate({ setup, steps }, { log = null } = {}) {
  const sqlite3 = await loadSqlite();
  const counts = Object.fromEntries(
    ["commits", "accepted", "refused", "repeated", "checked", "compared", "snapshots", "requests", "failedRequests", "failedStatements", "sockets", "holders", "expired", "checksums", "unsent", "paged", "pages", "otherLife", "protocol1", "protocol2", "releases", "kept", "late", "unfit", "cancelled", "unknown", "followed", "unfollowed", "refusedParts", "reran", "spared", "reread", "fed", "refed", "outages", "beside", "passed", "refusedStatements", "triedLater", "crowded", "madeRoom"].map(
      (name) => [name, 0],
    ),
  );
  const done = {};
  const world = new World(setup.seed);
  const restore = world.install();
  let objects = [];
  let devices = [];
  try {
    const object = new SimObject(world, sqlite3, { ...setup, parts: Boolean(setup.parts), counts, ...(setup.rules ? { releases: RELEASES_BY_RULES } : {}) });
    objects = [object];
    if (setup.objects) objects.push(new SimObject(world, sqlite3, { ...setup, releases: object.releases, name: "annex", counts }), new SimObject(world, sqlite3, { ...setup, releases: LISTS, counts }));
    let ids = 0;
    const nextId = (kind) => `${kind}-${++ids}`;
    for (const each of objects) {
      each.mutate(ADMIN, "members.set", { identity: ROOT.identity, role: "editor" }, nextId("role"));
      for (const person of PEOPLE)
        each.mutate(ADMIN, "members.set", { identity: identityOf(person), role: person === "ann" ? "editor" : "reader" }, nextId("role"));
    }
    devices = setup.devices.map((person, index) => new SimDevice(world, sqlite3, objects, index, person, counts, setup.builds?.[index], setup.parts?.[index] ? { ...setup.parts[index] } : null, setup.opens?.[index]));
    for (const device of devices) device.oneWorker = setup.oneWorker === true;
    for (const [index, most] of (setup.files ?? []).entries()) devices[index].disk.given.most = most;
    if (log) for (const device of devices) device.log = (text) => log(text, world);
    for (const device of devices) device.start();

    // The build before ends every write that waits when a replica stops, also one that ran and whose answer was on its way.
    // It also calls one `expired` without asking whether it had run, and one refused that its next page sends again.
    const lost = (device, write) =>
      ("ok" in (write.heard ?? {}) && ["forbidden", "unavailable"].includes(write.heard?.error?.code)) || (device.wasBefore && write.late?.outcome === "expired") || (write.unrecorded && write.heard.outcome === "refused") || write.unmarked;
    /** The object ran the build before for a while. */
    const olderObject = setup.build === "before" || steps.some((step) => step.do === "deploy");
    /** As access ended the object was asked, whatever the replica had saved. */
    const asked = (device, told) => device.build === "now" && !device.wasBefore && told.outcome === "refused" && told.error?.code === "forbidden" && !olderObject;
    /** Who had no access to an object at some time. */
    const noAccess = new Map(objects.map((each) => [each, new Set()]));
    const mayNotSay = olderObject || setup.faults.includes("days");
    const compared = new Map();
    const problem = () => {
      for (const each of objects) if (each.problems.length) return each.problems[0];
      if (world.errors.length) return ["error", String(world.errors[0]?.stack ?? world.errors[0])];
      for (const device of devices) {
        if (device.problems.length) return device.problems[0];
        if (device.passes > mayPass(device.changes)) return ["passes", `${device.name} let its replicas go ${device.passes} times after ${device.changes} changes`];
        for (const write of device.writes.values()) {
          const { object } = write;
          if (write.heard?.outcome === "confirmed" && !object.ran.has(write.id) && !write.undone) return ["told", `${write.method} ${write.id} was confirmed and never ran`];
          // No method here is broken: it is the storage that failed.
          if ([write.heard, write.late].some((told) => told?.error?.code === "internal")) return ["told", `${write.method} ${write.id} ended because the object's storage refused`];
          if (write.life && object.ranIn.has(write.id) && object.ranIn.get(write.id) !== write.life)
            return ["other-life", `${write.method} ${write.id} was made over rows that are gone, and ran`];
          for (const told of [write.heard, write.late]) {
            if (!["refused", "expired"].includes(told?.outcome) || !object.ran.has(write.id) || object.tooOld.has(write.id) || (lost(device, write) && !asked(device, told))) continue;
            return ["told", `${write.method} ${write.id} ran, and its person heard ${JSON.stringify(told)}`];
          }
          // An object of this build, asked in time, always knows.
          if ([write.heard, write.late].some((told) => told?.outcome === "unknown") && device.build === "now" && !write.undone && !noAccess.get(object).has(device.person) && !mayNotSay)
            return ["told", `${write.method} ${write.id} may have run, its person heard, and the object was there to ask`];
          if (write.cancelled && object.everRan.has(write.id) && !write.unmarked && !write.resent) return ["told", `${write.method} ${write.id} was taken back, and ran`];
        }
        // A write that failed to run again for the disk's sake shows at the next rebase.
        for (const place of device.places) {
          const { object, replica } = place;
          const [unseen] = setup.faults.includes("disk") ? [] : device.unseen(place);
          if (unseen) return ["replica", `${device.name} doesn't show ${unseen.method} ${unseen.id}, which waits`];
          if (!device.quiet(place) || replica.version !== object.version) continue;
          const key = `${object.life} ${object.version} ${replica.version} ${counts.checked} ${counts.snapshots}`;
          if (compared.get(place) === key) continue;
          compared.set(place, key);
          counts.compared++;
          const found = device.differences(place);
          if (found.length) return ["replica", `${device.name} says it is current at ${replica.version} of ${place.key}: ${found.join("; ")}`];
        }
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
    const begun = objects.some(({ release }) => release === 2) || devices.some((device) => device.site === 2);
    if (begun) for (const device of devices) device.site = 2;
    // Before it has reached every object, its tabs have what it did reach. With rules alone changed, neither release is known to be the newer.
    let reached = begun && Boolean(setup.objects) && !setup.rules && objects.some(({ release }) => release !== 2);
    if (begun && !reached) finish();
    for (const each of objects) each.recover();
    const every = objects.map((_, at) => at);
    const forbidden = (device) => device.tabs.some((tab) => [...tab.statuses.values()].some(({ phase }) => phase === "forbidden"));
    for (const device of devices) {
      device.opens = every;
      device.online = true;
      device.failAfter = null;
      device.failRequests = 0;
      // No more than every object's replica takes while it is open.
      if (setup.files) device.disk.given.most = 2 * objects.length;
      if (!device.hub) device.start();
      // Access that came back is seen by a tab opened after it.
      if (forbidden(device)) {
        device.stop();
        device.start();
      }
      // A tab with everything open, beside those that stay.
      if (!device.tabs.some((tab) => tab.opens.size === every.length && (!setup.objects || tab.release === device.site))) device.newTab();
      if (!device.tabs.some((tab) => tab.holder)) device.hold();
    }
    const until = world.now + 30 * MINUTE;
    let turns = 0;
    const ended = (device) => {
      if (device.reload()) return false;
      return device.places.every((place) => {
        const { object, replica, key, code } = place;
        if (reached && object.schemaVersion !== code[2].spec.schemaVersion) return true;
        // Beside a tab of the other release, which only asks the server, another says so.
        const statuses = device.tabs.flatMap((tab) => tab.statuses.get(key) ?? []);
        const refused = statuses.some(({ phase }) => phase === "forbidden");
        const mayRead = object.callerOf(device.caller());
        if (refused && mayRead) {
          device.stop();
          device.start();
          return false;
        }
        if (!mayRead) return !statuses.length || refused;
        return device.quiet(place) && replica.version === object.version && device.complete;
      });
    };
    let rested = false;
    for (;;) {
      if (devices.every(ended) && !world.ready().length) {
        // A hub may still have the last write of a tab that closed, and wait this long for a token (`CALLER_WAIT_MS`).
        if (!rested) {
          rested = true;
          await world.pass(1_000);
          continue;
        }
        if (!reached) break;
        rested = reached = false;
        finish();
      }
      const ready = world.ready();
      if (ready.length) for (const lane of ready) await world.run(lane, 20);
      else await world.pass(world.untilNext() ?? MINUTE);
      const found = problem() ?? (await outdated());
      if (found) return { problem: found, at: steps.length, counts, done };
      if (world.now > until || ++turns > 20_000) {
        const say = (device) =>
          `${device.name} ${JSON.stringify(device.tabs.map((tab) => [tab.release, Boolean(tab.holder), Object.fromEntries(tab.statuses)]))}, at ${device.places.map(({ replica, object }) => `${replica?.version} of ${object.version}`)}, writes ${JSON.stringify(device.places.map(({ replica }) => (replica && !replica.closed ? replica.undo.writes() : null)))}${device.complete ? "" : `, holds ${[...device.replica.scopes].join(" ")}`}`;
        return { problem: ["stuck", devices.filter((device) => !ended(device)).map(say).join("; ") || "work without end"], at: steps.length, counts, done };
      }
    }
    // What a person made and the replica took: run, or its end told or kept to be told.
    for (const device of devices) {
      for (const write of device.writes.values()) {
        const { object } = write;
        if (!(write.accepted || write.left) || object.ran.has(write.id) || write.undone || write.cancelled || write.cancelling) continue;
        // One on its way to a tab that closed is the tab's to have shown (docs/limitations.md).
        const left = device.tabs.includes(write.tab) ? (write.heard?.outcome !== "kept" && write.heard) || write.late : ((write.heard?.outcome !== "kept" && write.heard) || write.late || device.posted.has(write.id));
        // What someone without access is told lasts as long as the browser is open (docs/limitations.md).
        if (!left && object.callerOf(device.caller()) && !noAccess.get(object).has(device.person))
          return { problem: ["told", `${write.method} ${write.id} never ran, and no one was told`], at: steps.length, counts, done };
      }
    }
    return { problem: null, at: steps.length, counts, done, trace: object.trace };

    /** The deploy reaches the rest. */
    function finish() {
      for (const each of objects) upgrade(each);
    }

    /** The deploy reaches an object. */
    function upgrade(each) {
      if (!each.upgrade()) return false;
      for (const device of devices) device.changes++;
      return true;
    }

    /** An object starts over in a new run of it, later than its last commit. */
    async function takesTime() {
      await world.pass(1_000);
    }

    /** Does one step; false when there was nothing to do it to. */
    async function take(step) {
      const device = step.device === undefined ? null : devices[step.device % devices.length];
      const object = objects[step.object ?? 0] ?? objects[0];
      switch (step.do) {
        case "run": {
          const ready = world.ready();
          if (!ready.length) return false;
          await world.run(ready[Math.floor(step.at * ready.length)], step.count);
          return true;
        }
        case "arrive":
          // All that is on its way, and what comes of it. Only a written plan has this (mutants.mjs): a seed's leaves it to chance.
          for (let turns = 0; turns < 1_000 && world.ready().length; turns++) for (const lane of world.ready()) await world.run(lane, 20);
          return true;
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
          device.write(step.tab, step.method, step.args, nextId("write"), step.object);
          return true;
        case "commit":
          object.mutate(ROOT, step.method, step.args, nextId("commit"));
          return true;
        case "refuse":
          return object.refuse({ writes: step.writes, after: step.after });
        case "recover":
          return object.recover();
        case "replace":
          if (object.refusing) return false;
          object.write("INSERT OR REPLACE INTO cards (id, owner, body, archived) VALUES (?, ?, 'replaced', 0)", step.card, identityOf(step.owner));
          return true;
        case "role":
          if (object.refusing) return false;
          object.mutate(ADMIN, "members.set", { identity: identityOf(step.person), role: step.role }, nextId("role"));
          if (step.role === null) noAccess.get(object).add(step.person);
          for (const each of devices) if (each.person === step.person) each.changes++;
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
          device.newTab(step.opens, step.release);
          return true;
        case "hub":
          return device.restartHub();
        case "open":
        case "shut":
          return Boolean(device.hub && device.look(step.tab, step.object, step.do === "open"));
        case "close-tab": {
          if (!device.hub || device.tabs.length < 2) return false;
          if (step.last) device.write(step.tab, "cards.append", { id: step.last.id, mark: step.last.mark }, nextId("write"), step.last.object);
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
          if (object.refusing) return false;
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
          return upgrade(object);
        case "reload":
          return device.reload();
        case "cancel":
          return device.cancel(step.at);
        case "use":
          return Boolean(device.hub && device.parts && device.use(step.tab, step.used));
        case "wipe":
          await takesTime();
          object.wipe();
          for (const each of devices) for (const write of each.writes.values()) if (write.object === object) write.undone = true;
          return true;
        case "back-up":
          object.backUp();
          return true;
        case "restore": {
          await takesTime();
          if (!object.restore()) return false;
          for (const each of devices) for (const write of each.writes.values()) if (write.object === object) write.undone = true;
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
    for (const object of objects) object.db.close();
    await world.settle();
    restore();
  }
}
