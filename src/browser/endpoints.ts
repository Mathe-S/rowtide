/**
 * Where a device reaches an object: its socket, and the snapshot and
 * catch-up paths the server names. A token goes only to a path the host
 * trusts on the page's own origin.
 */

/** The path of an object's socket under `prefix` (`/live` by default): `<prefix>/<kind>/<name>`. */
export function objectPath(object: { kind: string; name: string }, prefix = "/live"): string {
  return `${prefix}/${object.kind}/${encodeURIComponent(object.name)}`;
}

/**
 * The WebSocket URL of `path` for a page at `origin`: `ws:` for an `http:`
 * page, else `wss:`. `host` names another host the application trusts for
 * it, always over `wss:`.
 */
export function socketUrl(path: string, origin: string, host?: string): string {
  if (host !== undefined) return `wss://${host}${path}`;
  const page = new URL(origin);
  return `${page.protocol === "http:" ? "ws:" : "wss:"}//${page.host}${path}`;
}

/**
 * The absolute URL of a path the server named, or null unless it starts
 * with `prefix` and stays on the page's own origin, both as written and
 * once resolved (`/live/../api/x` is `/api/x`). Check every such path with
 * this before sending it a token.
 */
export function sameOriginUrl(path: string, origin: string, prefix = "/live/"): string | null {
  if (!path.startsWith(prefix)) return null;
  const url = new URL(path, origin);
  return url.origin === new URL(origin).origin && url.pathname.startsWith(prefix) ? url.toString() : null;
}

/** The key a hub and its tabs name an object by: `<kind>/<name>`. */
export const objectKeyOf = (object: { kind: string; name: string }) => `${object.kind}/${object.name}`;
