import type { WireError } from "../../core/index.js";

/** An object's addresses: `/live/<kind>/<name>`, and what is under it. */

export type Route = {
  kind: string;
  name: string;
  action: "socket" | "snapshot" | "catch-up" | "call";
  /** The socket's path, which the others are under. */
  path: string;
};

const ACTIONS = new Set(["snapshot", "catch-up", "call"]);

/** What a path asks of which object, or null for a path that isn't an object's. */
export function routeOf(pathname: string): Route | null {
  const [root, area, kind, rawName, action, extra] = pathname.split("/");
  if (root !== "" || area !== "live" || !kind || !rawName || extra !== undefined) return null;
  if (action !== undefined && !ACTIONS.has(action)) return null;
  let name: string;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  return { kind, name, action: (action ?? "socket") as Route["action"], path: `/live/${kind}/${rawName}` };
}

/** Whether a request came to a server on the developer's own machine: no site is served under these names. */
export const isLocal = ({ hostname }: URL): boolean => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");

const HTTP: Partial<Record<WireError["code"], number>> = {
  unauthenticated: 401,
  token_expired: 401,
  forbidden: 403,
  not_found: 404,
  unknown_method: 404,
  invalid_args: 400,
  bad_message: 400,
  conflict: 409,
  too_large: 413,
};

export const refused = (error: WireError, ran?: false): Response => Response.json({ error, ...(ran === undefined ? {} : { ran }) }, { status: HTTP[error.code] ?? 500, headers: { "cache-control": "no-store" } });

export const answered = (answer: { ok: true; body: string | ReadableStream<Uint8Array> } | { ok: false; error: WireError }): Response =>
  answer.ok ? new Response(answer.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : refused(answer.error);

/** What a call may take, over HTTP and on the socket: its method, arguments and ID as JSON. Twice what a page's waiting write may (`DEFAULT_MAX_WRITE_BYTES`). */
export const MAX_CALL_BYTES = 1024 * 1024;
/** A catch-up asks with a version and at most `MAX_SCOPES` scopes. */
export const MAX_CATCH_UP_BYTES = 64 * 1024;

export const TOO_LARGE: WireError = { code: "too_large" };

/** Whether a request says that its body is larger than its route takes. One that doesn't say is counted where it is read. */
export const saysTooLarge = (request: Request, { action }: Route, maxCallBytes: number = MAX_CALL_BYTES): boolean =>
  request.method === "POST" && Number(request.headers.get("content-length") ?? 0) > (action === "catch-up" ? MAX_CATCH_UP_BYTES : maxCallBytes);

/** A request's body as text, or null once it is larger than `max` bytes: the rest isn't read. */
export async function textWithin(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const decoder = new TextDecoder();
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}
