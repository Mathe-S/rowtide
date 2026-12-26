import { Backoff } from "./backoff.js";

/**
 * Handing the replicas over between builds. After a deploy that changed the
 * shared worker's URL, tabs of two builds are open, each build with its own
 * worker, and one tab holds the replicas for its build alone
 * (`holder-tab.ts`; builds that share a worker: `hub.ts`). The build whose page was
 * opened last should have them, since that is the one the server gives out
 * now: after a deploy the newer, after a rollback the older.
 *
 * - **Asking.** A tab asks over a broadcast channel once as it joins the
 *   lock's queue, so older builds' tabs step behind it, and again with a
 *   growing delay while its hub has no holder.
 * - **Letting go.** A tab of another hub, opened before the asking one,
 *   lets go: the holding tab at its hub's next idle moment (`holder-yield`),
 *   and then the tabs of its hub that wait for the lock go to the end of its
 *   queue, or the lock would pass to the older build's next tab.
 * - **Once.** A tab that heard a later page of another build ask never asks
 *   again itself, and no tab lets go for an earlier page, so two builds
 *   don't take the replicas from each other in turn.
 *
 * - **Signing out.** The build that has the replicas may not be the one the
 *   person signs out in, so a sign-out is told over the channel too: a tab of
 *   another hub passes it on to its hub.
 *
 * Tabs of other builds read these messages: a field can be added, but none
 * renamed or given another meaning, and a tab ignores a message it doesn't
 * know. A build without this module never
 * answers, and the asking tab reads from the object until those tabs close.
 */

type Ask = {
  t: "hand-over";
  /** The asking tab's hub, by the lock it holds for its life. */
  hub: string;
  /** When the asking tab's page was opened, in ms since the epoch. */
  openedAt: number;
};

/** The person signed out in a tab of `hub`. */
type SignedOut = { t: "sign-out"; hub: string | null; person: string };

export type HandOverOptions = {
  /** The same in every build, as the holder lock it is named after. */
  channel: string;
  /** When this tab's page was opened, in ms since the epoch. */
  openedAt: number;
  /** This tab's hub, or null while it isn't known. */
  hub(): string | null;
  /** A later page of another build is there and should have the replicas. */
  onAsked(): void;
  /** This person signed out in a tab of another hub. */
  onSignOut(person: string): void;
};

/** The channel for a holder lock: derived, so builds that share the lock share it too. */
export const handOverChannel = (holderLock: string) => `${holderLock}:hand-over`;

const isAsk = (data: unknown): data is Ask => {
  const ask = data as Partial<Ask> | null;
  return typeof ask === "object" && ask !== null && ask.t === "hand-over" && typeof ask.hub === "string" && typeof ask.openedAt === "number";
};

const isSignOut = (data: unknown): data is SignedOut => {
  const told = data as Partial<SignedOut> | null;
  return typeof told === "object" && told !== null && told.t === "sign-out" && typeof told.person === "string";
};

export class HandOver {
  readonly #options: HandOverOptions;
  readonly #channel: BroadcastChannel | null;
  readonly #backoff = new Backoff();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #waiting = false;
  /** A later page of another build has asked: that one should have the replicas. */
  #passed = false;
  /** `announce` waits to know the hub. */
  #announcing = false;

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

  /** This tab joined the lock's queue: other builds' tabs hear of it, once the hub is known. */
  announce() {
    this.#announcing = !this.#ask();
  }

  hubKnown() {
    if (this.#announcing) this.announce();
  }

  /** The person signs out here: the hubs of other builds end their sessions too. */
  signOut(person: string) {
    this.#channel?.postMessage({ t: "sign-out", hub: this.#options.hub(), person } satisfies SignedOut);
  }

  close() {
    this.waiting = false;
    this.#announcing = false;
    this.#channel?.close();
  }

  #askLater() {
    if (!this.#channel || this.#passed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#ask();
      this.#askLater();
    }, this.#backoff.next());
  }

  /** False while the hub isn't known. */
  #ask(): boolean {
    const hub = this.#options.hub();
    if (!hub) return false;
    this.#channel?.postMessage({ t: "hand-over", hub, openedAt: this.#options.openedAt } satisfies Ask);
    return true;
  }

  #heard(data: unknown) {
    const hub = this.#options.hub();
    if (isSignOut(data)) {
      if (!hub || data.hub !== hub) this.#options.onSignOut(data.person);
      return;
    }
    if (!isAsk(data) || !hub || data.hub === hub || data.openedAt <= this.#options.openedAt) return;
    this.#passed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#options.onAsked();
  }
}
