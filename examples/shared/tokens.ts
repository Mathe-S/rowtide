/**
 * Demo session tokens: `<payload>.<signature>`, both base64url. The payload
 * is JSON `{ sub, exp }` (`exp` in seconds). The Worker signs and verifies
 * them (server/auth.ts). A browser only reads the payload, to choose local
 * state: which person's replicas to open. The server checks every request.
 */
export type TokenPayload = { sub: string; exp: number };

export const USER_ID = /^[a-z][a-z0-9-]{1,30}$/;

export function fromBase64Url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The payload a token carries, unverified, or null when it can't be read. */
export function readToken(token: string): TokenPayload | null {
  try {
    const payload: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(token.split(".")[0] ?? "")));
    if (typeof payload !== "object" || payload === null) return null;
    const { sub, exp } = payload as Record<string, unknown>;
    return typeof sub === "string" && USER_ID.test(sub) && typeof exp === "number" ? { sub, exp } : null;
  } catch {
    return null;
  }
}

/** The person a request acts as. `identity` is the same ID here. Both must stay the same for a person, whichever way they signed in. */
export type Caller = { userId: string; identity: string; exp: number };

export const callerOf = (payload: TokenPayload): Caller => ({ userId: payload.sub, identity: payload.sub, exp: payload.exp });
