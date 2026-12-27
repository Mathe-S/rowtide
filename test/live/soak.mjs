import { pause } from "./client.mjs";
import { LiveDevice } from "./device.mjs";

/**
 * Devices that write, lose their connections and are put to sleep with the
 * server, for as long as asked. Every few minutes they rest, and then:
 *
 * - each replica holds exactly the rows of a new snapshot for its person;
 * - each write was told its result once, and is on the server once when it
 *   was saved, and not at all when it was refused.
 *
 * Only the devices are on trial, on a laptop that sleeps and changes networks.
 * The minutes asked for are minutes awake with an answering server, and the
 * deploys come by the same clock. After a sleep or an outage the script's own
 * questions are asked again, and the devices get their three minutes anew.
 */

const PEOPLE = ["editor-1", "editor-2", "reader-1", "reader-2"];
/** How long the server may answer with errors before the run fails. No answer at all is the network's, and is waited for. */
const ERRORS_MS = 10 * 60_000;
/** A timer of a second that comes this late has slept with the machine. */
const ASLEEP_MS = 10_000;
/** After a deploy that failed, as it does without a network. */
const DEPLOY_AGAIN_MS = 5 * 60_000;

/** The time that counts: `ran` stands still while the machine sleeps, or between `hold` and `go`. */
function stopwatch() {
  let last = Date.now();
  let held = false;
  const clock = { ran: 0, slept: 0, sleeps: 0, hold: () => (held = true), go: () => (held = false), stop: () => clearInterval(timer) };
  const timer = setInterval(() => {
    const gap = Math.max(0, Date.now() - last);
    last = Date.now();
    if (gap > ASLEEP_MS) {
      clock.slept += gap;
      clock.sleeps++;
    } else if (!held) clock.ran += gap;
  }, 1_000);
  return clock;
}

const unanswered = (error) => error instanceof TypeError && error.cause !== undefined;
const hours = (ms) => Number((ms / 3_600_000).toFixed(2));

/** `deploy`: `{ everyMs, run }`, where `run` answers whether it went through. */
export async function soak({ client, object, say, minutes, everyMs, restMs, random = Math.random, left, deploy = null }) {
  const devices = PEOPLE.map((user) => new LiveDevice(client, object, user));
  const clock = stopwatch();
  const over = () => clock.ran >= minutes * 60_000;
  const problems = [];
  const builds = new Set();
  const instances = new Set();
  const counts = { writes: 0, saved: 0, refused: 0, notRun: 0, cuts: 0, rests: 0, deploys: 0, outages: 0 };
  let made = 0;

  /** The answer, once there is one. */
  const ask = async (question) => {
    for (let [asked, errors] = [0, 0]; ; asked++) {
      try {
        const answer = await question();
        if (asked) say(`${new Date().toISOString()} The server answers again.`);
        clock.go();
        return answer;
      } catch (error) {
        if (!unanswered(error) && (errors += 5_000) > ERRORS_MS) throw error;
        if (!asked) {
          counts.outages++;
          say(`${new Date().toISOString()} Waiting for an answer: ${error.message}`);
        }
        clock.hold();
        await pause(5_000);
      }
    }
  };
  const stats = () => client.control(object, "stats");

  const settle = async (what) => {
    for (let waited = 0; !devices.every((device) => device.quiet); waited += 200) {
      if (waited % 10_000 === 9_800) {
        const before = counts.outages + clock.sleeps;
        await ask(stats);
        if (counts.outages + clock.sleeps > before) waited = 0;
      }
      if (waited > 180_000) {
        for (const device of devices) if (!device.quiet) problems.push(`${what}: ${device.user} isn't current after three minutes (${device.status?.phase}, ${device.waiting} waiting)`);
        return false;
      }
      await pause(200);
    }
    // What the last write sent the others may still be on its way.
    await pause(2_000);
    return true;
  };

  const compare = async () => {
    const all = new Map();
    for (const device of devices) {
      const snapshot = await ask(async () => {
        const response = await client.snapshot(object, await client.signIn(device.user));
        if (!response.ok) throw new Error(`the snapshot answered ${response.status}`);
        return response.json();
      });
      const table = snapshot.tables.find(({ table }) => table === "rows");
      const at = ["id", "owner", "body"].map((name) => table.columns.indexOf(name));
      const want = table.rows.map((row) => at.map((index) => row[index]));
      if (device.user === "editor-1") for (const [id, , body] of want) all.set(id, body.split("+"));
      const [held, wanted] = [device.rows().sort(), want.map((row) => JSON.stringify(row)).sort()];
      if (held.join("\n") !== wanted.join("\n")) problems.push(`${device.user} holds ${held.length} rows that aren't the ${wanted.length} of a new snapshot`);
    }
    for (const device of devices) {
      problems.push(...device.problems.splice(0).map((problem) => `${device.user}: ${problem}`));
      for (const write of device.writes.values()) {
        const times = all.get(write.args.id)?.filter((mark) => mark === write.args.mark).length ?? 0;
        const end = write.heard?.outcome;
        const wanted = end === "confirmed" ? times === 1 : end === "refused" || end === "expired" ? times === 0 : times <= 1;
        if (!wanted) problems.push(`${device.user}'s ${write.args.mark} is there ${times} times after ${JSON.stringify(write.heard)}`);
        counts[end === "confirmed" ? "saved" : write.notRun ? "notRun" : "refused"]++;
      }
      // Looked at once: a day of them would fill the memory.
      device.writes.clear();
    }
  };

  let deployAt = deploy ? deploy.everyMs : Infinity;
  const deployNow = async () => {
    deployAt = Infinity;
    const through = await deploy.run();
    if (through) counts.deploys++;
    deployAt = clock.ran + (through ? deploy.everyMs : DEPLOY_AGAIN_MS);
  };

  try {
    if (!(await settle("the start"))) return { counts, problems };
    let restAt = Date.now() + restMs;
    while (!over() && problems.length === 0) {
      if (clock.ran >= deployAt) void deployNow();
      for (const device of devices) {
        if (random() < 0.05) {
          device.cut();
          counts.cuts++;
        }
        if (random() < 0.8) {
          const own = device.user.startsWith("reader");
          made++;
          counts.writes++;
          device.write({ id: own ? `${device.user}-${Math.floor(made / 80)}` : `all-${Math.floor(made / 80)}`, mark: `m${made}`, ...(random() < 0.05 ? { refuse: true } : {}) });
        }
      }
      await pause(everyMs * (0.5 + random()));
      if (Date.now() < restAt && !over()) continue;
      if (!(await settle(`rest ${counts.rests + 1}`))) break;
      await compare();
      counts.rests++;
      const now = await ask(stats);
      const rowsLeft = left(now);
      builds.add(now.build);
      instances.add(now.instance);
      say(`${new Date().toISOString()} ${JSON.stringify({ hours: hours(clock.ran), slept: hours(clock.slept), ...counts, written: now.written, starts: instances.size, builds: builds.size, problems: problems.length })}`);
      if (rowsLeft <= 0) {
        say("The run's own cap on rows is used up: stopping.");
        break;
      }
      // Now and then long enough for the object to sleep.
      if (random() < 0.3) await pause(20_000);
      restAt = Date.now() + restMs;
    }
  } finally {
    clock.stop();
    for (const device of devices) device.close();
  }
  return { hours: hours(clock.ran), slept: hours(clock.slept), sleeps: clock.sleeps, counts, starts: instances.size, builds: builds.size, problems };
}
