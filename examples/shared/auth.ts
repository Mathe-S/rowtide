import { callerOf, fromBase64Url, readToken, toBase64Url, USER_ID, type Caller } from "./tokens";

/** Signing and verifying the demo tokens with HMAC-SHA-256. Runs in the Worker and its objects only. */

const encoder = new TextEncoder();

const keyFor = (secret: string) => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export const TOKEN_SECONDS = 10 * 60;

export async function issueToken(secret: string, userId: string, now = Date.now()): Promise<string> {
  if (!USER_ID.test(userId)) throw new TokenError("invalid");
  const payload = toBase64Url(encoder.encode(JSON.stringify({ sub: userId, exp: Math.floor(now / 1000) + TOKEN_SECONDS })));
  const signature = await crypto.subtle.sign("HMAC", await keyFor(secret), encoder.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

export class TokenError extends Error {
  constructor(readonly reason: "invalid" | "expired") {
    super(reason);
  }
}

export async function verifyToken(secret: string, token: string | null | undefined, now = Date.now()): Promise<Caller> {
  const [payload, signature, extra] = (token ?? "").split(".");
  if (!payload || !signature || extra !== undefined) throw new TokenError("invalid");
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", await keyFor(secret), fromBase64Url(signature), encoder.encode(payload));
  } catch {
    valid = false;
  }
  const claims = valid ? readToken(payload) : null;
  if (!claims) throw new TokenError("invalid");
  if (claims.exp * 1000 <= now) throw new TokenError("expired");
  return callerOf(claims);
}

export const isExpired = (caller: Caller, now = Date.now()) => caller.exp * 1000 <= now;
