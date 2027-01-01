import type { SyncIdentity } from "../core/index.js";

/**
 * The person a request acts as, as the host's `verify` returns them.
 * Both `userId` and `identity` must stay the same for a person, whichever way
 * they signed in; one ID does for both. `exp` is when the token runs out, in
 * seconds since the epoch, as in a JWT.
 */
export type Caller = SyncIdentity & { exp: number };

export const isExpired = (caller: Caller, now: number = Date.now()): boolean => caller.exp * 1000 <= now;

/** The socket's protocol around Rowtide's sync messages: its name, keepalive text and close codes. */
export const SOCKET_PROTOCOL = "rowtide.v1";
/** The token rides in a second subprotocol, never in the URL. */
export const TOKEN_PROTOCOL_PREFIX = "token.";
export const PING = "ping";
export const PONG = "pong";
export const CLOSE_NO_KEEPALIVE = 4000;
export const CLOSE_TOKEN_EXPIRED = 4001;
export const CLOSE_OTHER_PERSON = 4002;
/** The object can't do anything now, past a spending limit, say: its device keeps what it has and connects again. */
export const CLOSE_TRY_LATER = 4003;

/** The subprotocols a socket is opened with. A subprotocol takes few characters, so any other in the token is escaped. */
export const socketProtocols = (token: string): string[] => [
  SOCKET_PROTOCOL,
  TOKEN_PROTOCOL_PREFIX + encodeURIComponent(token).replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`),
];

/** The token of a request: a socket's from its subprotocols, any other's from `Authorization: Bearer`. Null for none. */
export function tokenOf(headers: { get(name: string): string | null }, prefix: string = TOKEN_PROTOCOL_PREFIX): string | null {
  const offered = (headers.get("sec-websocket-protocol") ?? "").split(",").map((value) => value.trim());
  const carried = offered.find((value) => value.startsWith(prefix))?.slice(prefix.length);
  if (carried === undefined) return /^Bearer (\S+)$/i.exec(headers.get("authorization") ?? "")?.[1] ?? null;
  try {
    return decodeURIComponent(carried) || null;
  } catch {
    return null;
  }
}

function claimsOf(token: string): Record<string, unknown> | null {
  try {
    const text = atob((token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/"));
    const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(text, (char) => char.charCodeAt(0))));
    return typeof claims === "object" && claims !== null ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The caller a JWT names (`sub`, `exp`), **without checking its signature**,
 * or null when it can't be read. A device uses it to choose local state:
 * whose replicas to open, and who a method runs as there. The server
 * verifies every token itself.
 */
export function readJwt(token: string): Caller | null {
  const { sub, exp } = claimsOf(token) ?? {};
  return typeof sub === "string" && sub !== "" && typeof exp === "number" ? { userId: sub, identity: sub, exp } : null;
}
