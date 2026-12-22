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
 * A deploy during the run is another process's: `--deploy` in run.mjs.
 */

const PEOPLE = ["editor-1", "editor-2", "reader-1", "reader-2"];

export async function soak({ client, object, say, minutes, everyMs, restMs, random = Math.random, left }) {
  const devices = PEOPLE.map((user) => new LiveDevice(client, object, user));
  const until = Date.now() + minutes * 60_000;
  const problems = [];
  const builds = new Set();
  const instances = new Set();
  const counts = { writes: 0, saved: 0, refused: 0, notRun: 0, cuts: 0, rests: 0 };
  let made = 0;

  const settle = async (what) => {
    for (let waited = 0; !devices.every((device) => device.quiet); waited += 200) {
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
      const snapshot = await (await client.snapshot(object, await client.signIn(device.user))).json();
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

  try {
    if (!(await settle("the start"))) return { counts, problems };
    let restAt = Date.now() + restMs;
    while (Date.now() < until && problems.length === 0) {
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
      if (Date.now() < restAt && Date.now() < until) continue;
      if (!(await settle(`rest ${counts.rests + 1}`))) break;
      await compare();
      counts.rests++;
      const stats = await client.control(object, "stats");
      builds.add(stats.build);
      instances.add(stats.instance);
      say(`${new Date().toISOString()} ${JSON.stringify({ ...counts, written: stats.written, starts: instances.size, builds: builds.size, problems: problems.length })}`);
      if (left(stats) <= 0) {
        say("The run's own cap on rows is used up: stopping.");
        break;
      }
      // Now and then long enough for the object to sleep.
      if (random() < 0.3) await pause(20_000);
      restAt = Date.now() + restMs;
    }
  } finally {
    for (const device of devices) device.close();
  }
  return { counts, starts: instances.size, builds: builds.size, problems };
}
