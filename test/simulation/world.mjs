import { createHash } from "node:crypto";

/**
 * The world a simulated run happens in: a clock that moves only when told,
 * timers on it, random IDs from the seed, and lanes. Everything that goes
 * from one part to another (a socket's messages, a port's, a request) waits
 * in a lane, in order; the run decides which lane goes next. So one list of
 * steps always gives the same run.
 *
 * The engine reads the clock, sets timers and makes IDs through globals, and
 * the world replaces those in this process.
 */

const real = { Date, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, performance, crypto: globalThis.crypto };

/** A small seeded generator (mulberry32): numbers from 0 up to 1. */
export function random(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const START = Date.UTC(2030, 0, 1);

export class World {
  now = START;
  /** Added to the clock while the object's code runs. */
  #skew = 0;
  #timers = new Map();
  #next = 1;
  #random;
  lanes = [];
  /** Errors no one caught, which a run ends with. */
  errors = [];

  constructor(seed) {
    this.#random = random(seed ^ 0x5eed);
  }

  /** Puts the world's clock, timers and IDs in place of the platform's; returns what puts them back. */
  install() {
    const world = this;
    class WorldDate extends real.Date {
      constructor(...args) {
        if (args.length) super(...args);
        else super(world.now + world.#skew);
      }
      static now() {
        return world.now + world.#skew;
      }
    }
    const timer = (every) => (run, ms = 0, ...args) => {
      const id = this.#next++;
      const wait = Math.max(0, Number(ms) || 0);
      this.#timers.set(id, { at: this.now + wait, order: id, run: () => run(...args), every: every ? Math.max(1, wait) : null });
      return id;
    };
    const clear = (id) => void this.#timers.delete(id);
    const uuid = () => {
      const hex = Array.from({ length: 32 }, () => Math.floor(this.#random() * 16).toString(16)).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
    };
    const globals = {
      Date: WorldDate,
      setTimeout: timer(false),
      setInterval: timer(true),
      clearTimeout: clear,
      clearInterval: clear,
      performance: { timeOrigin: START, now: () => this.now - START },
      crypto: {
        randomUUID: uuid,
        getRandomValues: (array) => array.map(() => Math.floor(this.#random() * 256)),
        // The platform's answers from another thread, at a time of its own.
        subtle: { digest: async (_name, data) => createHash("sha256").update(data).digest().buffer.slice(0) },
      },
    };
    const before = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    const failed = (error) => this.errors.push(error);
    process.on("unhandledRejection", failed);
    return () => {
      process.off("unhandledRejection", failed);
      for (const [name, descriptor] of Object.entries(before)) Object.defineProperty(globalThis, name, descriptor);
    };
  }

  /** Runs the object's code by the object's clock. */
  bySkew(skew, run) {
    const before = this.#skew;
    this.#skew = skew;
    try {
      return run();
    } finally {
      this.#skew = before;
    }
  }

  /** Lets every promise that can go on do so. */
  settle() {
    return new Promise((resolve) => real.setImmediate(resolve));
  }

  lane(name, owner = null) {
    const lane = { name, owner, queue: [], open: true };
    this.lanes.push(lane);
    return lane;
  }

  send(lane, run) {
    if (lane.open) lane.queue.push(run);
  }

  close(lane) {
    lane.open = false;
    lane.queue.length = 0;
    const at = this.lanes.indexOf(lane);
    if (at >= 0) this.lanes.splice(at, 1);
  }

  /** The lanes with something in them, the due timers as one. */
  ready() {
    const lanes = this.lanes.filter((lane) => lane.queue.length);
    if (this.#due(this.now)) lanes.push({ name: "timers", timers: true });
    return lanes;
  }

  busy(owner) {
    return this.lanes.some((lane) => lane.owner === owner && lane.queue.length);
  }

  /** Runs up to `count` things from a lane. Between two, promises go on, as between two events in a browser. */
  async run(lane, count = 1) {
    for (let done = 0; done < count; done++) {
      if (lane.timers) {
        const due = this.#due(this.now);
        if (!due) return;
        this.#fire(due);
      } else {
        const run = lane.queue.shift();
        if (!run) return;
        run();
      }
      await this.settle();
    }
  }

  #due(until) {
    let first = null;
    for (const timer of this.#timers.values()) {
      if (timer.at > until) continue;
      if (!first || timer.at < first.at || (timer.at === first.at && timer.order < first.order)) first = timer;
    }
    return first;
  }

  #fire(timer) {
    if (timer.every === null) this.#timers.delete(timer.order);
    // One that came due many times over, while nothing ran, fires once.
    else timer.at = Math.max(timer.at, this.now - timer.every) + timer.every;
    timer.run();
  }

  /** Moves the clock on, running each timer at its time. */
  async pass(ms) {
    const until = this.now + ms;
    for (;;) {
      const due = this.#due(until);
      if (!due) break;
      this.now = Math.max(this.now, due.at);
      this.#fire(due);
      await this.settle();
    }
    this.now = until;
  }

  /** The clock has moved on while nothing ran, as over a laptop's sleep: every timer due in between is late. */
  jump(ms) {
    this.now += ms;
  }

  /** How long until the next timer, or null. */
  untilNext() {
    const due = this.#due(Infinity);
    return due && Math.max(0, due.at - this.now);
  }

  /** Two ends of a message channel, each way a lane. */
  channel(name, owner) {
    const end = () => ({ onmessage: null, postMessage: null });
    const one = end();
    const other = end();
    const wire = (from, to, lane) => {
      from.postMessage = (data, transfer = []) => {
        const replica = structuredClone(data);
        this.send(lane, () => to.onmessage?.({ data: replica, ports: [...transfer] }));
      };
    };
    const lanes = [this.lane(`${name} ->`, owner), this.lane(`${name} <-`, owner)];
    wire(one, other, lanes[0]);
    wire(other, one, lanes[1]);
    return { one, other, close: () => lanes.forEach((lane) => this.close(lane)) };
  }
}
