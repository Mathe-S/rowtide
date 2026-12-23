import { isExpired, readJwt, Refusal, type Caller } from "../index.js";

/**
 * Short-lived tokens for a host that knows its people by its own session
 * and has no service that gives it JWTs: JWTs signed with HMAC-SHA-256.
 *
 * ```ts
 * const tokens = signedTokens(env.TOKEN_SECRET);
 * // In a route that has checked who is asking (your session cookie, say):
 * return Response.json({ token: await tokens.issue(user.id) });
 * // For syncObject and syncWorker:
 * verify: (token, env) => signedTokens(env.TOKEN_SECRET).verify(token)
 * ```
 *
 * It says nothing about who a person is: `issue` signs any ID it is given.
 */

const encoder = new TextEncoder();
const HEADER = { alg: "HS256", typ: "JWT" };
const SHORTEST_SECRET = 16;

function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));

export type SignedTokens = {
  /** A token for `userId`, whom the host has authenticated. */
  issue(userId: string, now?: number): Promise<string>;
  /** The caller of a token this secret signed; null for any other. Refuses one that ran out (`token_expired`). */
  verify(token: string, now?: number): Promise<Caller | null>;
};

export function signedTokens(secret: string, { seconds = 600 }: { seconds?: number } = {}): SignedTokens {
  if (typeof secret !== "string" || secret.length < SHORTEST_SECRET) throw new Error(`The secret that signs tokens must be at least ${SHORTEST_SECRET} characters`);
  const key = () => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return {
    async issue(userId, now = Date.now()) {
      if (!userId) throw new Error("A token needs a user ID");
      const claims = { sub: userId, exp: Math.floor(now / 1000) + seconds };
      const signed = [HEADER, claims].map((part) => toBase64Url(encoder.encode(JSON.stringify(part)))).join(".");
      return `${signed}.${toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await key(), encoder.encode(signed))))}`;
    },
    async verify(token, now = Date.now()) {
      const [header, payload, signature, extra] = token.split(".");
      if (!header || !payload || !signature || extra !== undefined) return null;
      try {
        // Whatever algorithm the header names, only this one is checked; one that names another isn't ours.
        if ((JSON.parse(new TextDecoder().decode(fromBase64Url(header))) as { alg?: unknown } | null)?.alg !== HEADER.alg) return null;
        if (!(await crypto.subtle.verify("HMAC", await key(), fromBase64Url(signature), encoder.encode(`${header}.${payload}`)))) return null;
      } catch {
        return null;
      }
      const caller = readJwt(token);
      if (caller && isExpired(caller, now)) throw new Refusal("token_expired");
      return caller;
    },
  };
}
