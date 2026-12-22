import { Backoff } from "./backoff.js";

/**
 * Handing the copies over between builds. After a deploy, tabs of two
 * builds are open, each build with its own shared worker, and one tab holds
 * the copies for its build alone (`holder-tab.ts`). The build whose page was
 * opened last should have them, since that is the one the server gives out
 * now: after a deploy the newer, after a rollback the older.
 *
 * - **Asking.** A tab whose hub has no holder while it waits for the lock
 *   asks over a broadcast channel, and again with a growing delay until its
 *   hub has one.
 * - **Letting go.** A tab of another hub, opened before the asking one,
 *   lets go: the holding tab at its hub's next idle moment (`holder-yield`),
 *   and a tab that only waits for the lock goes to the end of its queue, or
 *   the lock would pass to the older build's next tab.
 * - **Once.** A tab that heard a later page of another build ask never asks
 *   again itself, and no tab lets go for an earlier page, so two builds
 *   don't take the copies from each other in turn.
 *
 * Tabs of other builds read these messages: a field can be added, but none
 * renamed or given another meaning. A build without this module never
 * answers, and the asking tab reads from the object until those tabs close.
 */

type Ask = {
  t: "hand-over";
  /** The asking tab's hub, by the lock it holds for its life. */
  hub: string;
  /** When the asking tab's page was opened, in ms since the epoch. */
  openedAt: number;
};

export type HandOverOptions = {
  /** The same in every build, as the holder lock it is named after. */
  channel: string;
  /** When this tab's page was opened, in ms since the epoch. */
  openedAt: number;
  /** This tab's hub, or null while it isn't known. */
  hub(): string | null;
  /** A later page of another build waits for the copies. */
  onAsked(): void;
};

/** The channel for a holder lock: derived, so builds that share the lock share it too. */
export const handOverChannel = (holderLock: string) => `${holderLock}:hand-over`;

const isAsk = (data: unknown): data is Ask => {
  const ask = data as Partial<Ask> | null;
  return typeof ask === "object" && ask !== null && ask.t === "hand-over" && typeof ask.hub === "string" && typeof ask.openedAt === "number";
};

export class HandOver {
  readonly #options: HandOverOptions;
  readonly #channel: BroadcastChannel | null;
  readonly #backoff = new Backoff();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #waiting = false;
  /** A later page of another build has asked: that one should have the copies. */
  #passed = false;

  constructor(options: HandOverOptions) {
    this.#options = options;
    this.#channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(options.channel);
    if (this.#channel) this.#channel.onmessage = (event) => this.#heard(event.data);
  }

  /** Whether this tab waits for the holder lock while its hub has no holder. */
  set waiting(waiting: boolean) {
    if (waiting === this.#waiting) return;
    this.#waiting = waiting;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#backoff.reset();
    if (waiting) this.#askLater();
  }

  close() {
    this.waiting = false;
    this.#channel?.close();
  }

  #askLater() {
    if (!this.#channel || this.#passed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const hub = this.#options.hub();
      if (hub) this.#channel?.postMessage({ t: "hand-over", hub, openedAt: this.#options.openedAt } satisfies Ask);
      this.#askLater();
    }, this.#backoff.next());
  }

  #heard(data: unknown) {
    const hub = this.#options.hub();
    if (!isAsk(data) || !hub || data.hub === hub || data.openedAt <= this.#options.openedAt) return;
    this.#passed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#options.onAsked();
  }
}
