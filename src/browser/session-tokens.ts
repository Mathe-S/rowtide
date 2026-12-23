/**
 * A session's token on the device: one kept for every connection, asked
 * for once however many want it, and sent again before it runs out.
 *
 * Rowtide never reads a token. The host says when one expires (`expiryOf`)
 * and what it means. What a device reads from a token chooses only its own
 * local state: the server verifies every token and decides access.
 */

/** Asks the host for a token: null when signed out. `forceRefresh` asks for a newly issued one. */
export type TokenAsk = (forceRefresh: boolean) => Promise<string | null>;

export type TokenClock = {
  now: () => number;
  /** When the token expires on this device's clock, in ms, or null when it can't be read. */
  expiryOf: (token: string) => number | null;
  /** A newly issued token arrived at `receivedAt`: the host may set its clock offset from it. */
  fresh?: (token: string, receivedAt: number) => void;
};

/** A kept token is reused while it has this long left; connections refresh a minute before expiry. */
export const REUSE_TOKEN_WHILE_LEFT_MS = 90_000;

/**
 * One token for every connection: kept, and asked for once however many
 * want it at a time. A forced ask has the host fetch a new token, which
 * `fresh` hears; the first ask is forced for that, since the host's kept
 * token may be minutes old.
 */
export class TokenSource {
  readonly #ask: TokenAsk;
  readonly #clock: TokenClock;
  readonly #reuseWhileLeftMs: number;
  #kept: { token: string; expiresAt: number | null } | null = null;
  #inFlight: Promise<string | null> | null = null;
  #clockSet = false;

  constructor(ask: TokenAsk, clock: TokenClock, reuseWhileLeftMs = REUSE_TOKEN_WHILE_LEFT_MS) {
    this.#ask = ask;
    this.#clock = clock;
    this.#reuseWhileLeftMs = reuseWhileLeftMs;
  }

  /**
   * A token, or null when signed out. `force` asks the host even when the
   * kept one is good (after the server closed for an expired token).
   * `newerThan` reuses a kept token that expires later than that one
   * (another connection already refreshed).
   */
  get({ force = false, newerThan }: { force?: boolean; newerThan?: string } = {}): Promise<string | null> {
    const kept = this.#kept;
    const { expiryOf, now } = this.#clock;
    if (kept && newerThan !== undefined && kept.token !== newerThan && (kept.expiresAt ?? 0) > (expiryOf(newerThan) ?? 0)) return Promise.resolve(kept.token);
    if (!force && newerThan === undefined && kept && kept.expiresAt !== null && kept.expiresAt - now() > this.#reuseWhileLeftMs)
      return Promise.resolve(kept.token);
    const fresh = force || newerThan !== undefined || !this.#clockSet;
    if (this.#inFlight) return this.#inFlight;
    const asked: Promise<string | null> = this.#ask(fresh)
      .then((token) => {
        // Forgotten meanwhile: only those who asked before hear it.
        if (this.#inFlight !== asked) return token;
        if (token && fresh) {
          this.#clock.fresh?.(token, now());
          this.#clockSet = true;
        }
        this.#kept = token ? { token, expiresAt: expiryOf(token) } : null;
        return token;
      })
      .finally(() => {
        if (this.#inFlight === asked) this.#inFlight = null;
      });
    this.#inFlight = asked;
    return asked;
  }

  /** Keeps no token, nor the answer to an ask still out: the next `get` asks anew. */
  forget() {
    this.#kept = null;
    this.#inFlight = null;
  }
}

/** The longest `setTimeout` can wait, about 24.8 days: with more it runs at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export type TokenRefreshHost = {
  expiryOf: (token: string) => number | null;
  /** A token that expires later than `token`, or null when signed out. Rejects while no one can answer. */
  newer: (token: string) => Promise<string | null>;
  /** Whether the connection the token is for is still open. */
  open: () => boolean;
  /** Sends the fresh token on the connection. */
  send: (token: string) => void;
  signedOut: () => void;
  /** How long before expiry a fresh token is sent. */
  beforeExpiryMs: number;
  /** The shortest pause between refreshes: a clock minutes fast reads every token as about to expire. */
  atLeastAfterMs: number;
};

/** Sends a connection a fresh token before the one it holds runs out. */
export class TokenRefresh {
  readonly #host: TokenRefreshHost;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: TokenRefreshHost) {
    this.#host = host;
  }

  /** Schedules the refresh of `token`, replacing any already scheduled. Nothing for a token whose expiry can't be read. */
  schedule(token: string, atLeastMs = 0) {
    this.clear();
    const host = this.#host;
    const expiresAt = host.expiryOf(token);
    if (expiresAt === null) return;
    const wait = Math.max(atLeastMs, expiresAt - Date.now() - host.beforeExpiryMs);
    this.#timer = setTimeout(
      async () => {
        this.#timer = null;
        // Woken before its time: the rest is still to wait.
        if (wait > MAX_TIMEOUT_MS) return this.schedule(token);
        let fresh: string | null;
        try {
          fresh = await host.newer(token);
        } catch {
          // No one answered (frozen in the background, offline): ask again
          // shortly. If the token runs out first, the server closes the
          // connection and the host reconnects.
          if (host.open()) this.schedule(token, host.atLeastAfterMs);
          return;
        }
        if (!host.open()) return;
        if (!fresh) return host.signedOut();
        host.send(fresh);
        this.schedule(fresh, host.atLeastAfterMs);
      },
      Math.min(wait, MAX_TIMEOUT_MS),
    );
  }

  clear() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
