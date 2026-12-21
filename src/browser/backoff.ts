/**
 * Retry delays: 0.5 s doubling to 30 s, each with ±20% jitter so tabs and
 * devices don't retry together after a deploy.
 */

export const FIRST_RETRY_MS = 500;
export const LAST_RETRY_MS = 30_000;

export class Backoff {
  readonly #first: number;
  readonly #last: number;
  readonly #random: () => number;
  #next: number;

  constructor({ first = FIRST_RETRY_MS, last = LAST_RETRY_MS, random = Math.random }: { first?: number; last?: number; random?: () => number } = {}) {
    this.#first = first;
    this.#last = last;
    this.#random = random;
    this.#next = first;
  }

  /** The next delay; each call doubles the one after, up to the last. */
  next(): number {
    const delay = this.#next * (0.8 + this.#random() * 0.4);
    this.#next = Math.min(this.#next * 2, this.#last);
    return delay;
  }

  reset() {
    this.#next = this.#first;
  }
}
