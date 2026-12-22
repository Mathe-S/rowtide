import { acceptsPages, type Json, type WireError } from "@rowtide/sync/core";
import { issueToken } from "./auth";
import type { Answer, ObjectEnv, SyncObject } from "./sync-object";
import { USER_ID } from "./tokens";

/**
 * The examples' Worker routes. Everything else is a static asset.
 *
 * - `POST /api/login` `{ user }`: a demo sign-in. It signs a token for any
 *   name it is given. A real application verifies the person first.
 * - `GET /live/<kind>/<name>`: the object's WebSocket.
 * - `GET /live/<kind>/<name>/snapshot`, `POST …/catch-up`: a replica's
 *   whole content, and what a returning replica missed.
 * - `POST /api/<kind>/<name>/call`: one query or confirmed mutation.
 */

/** The object's methods this Worker calls. Typed here, so the stub's type doesn't expand the object's schema. */
type Stub = Pick<SyncObject<Record<string, unknown>>, "fetch" | "snapshot" | "catchUp" | "call">;
export type Kinds<E> = Readonly<Record<string, (env: E) => DurableObjectNamespace>>;

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HTTP: Partial<Record<WireError["code"], number>> = {
  unauthenticated: 401,
  token_expired: 401,
  forbidden: 403,
  not_found: 404,
  invalid_args: 400,
  bad_message: 400,
  conflict: 409,
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refused = (error: WireError) => json({ error }, HTTP[error.code] ?? 500);
const bearer = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? null;

export async function route<E extends ObjectEnv>(request: Request, env: E, kinds: Kinds<E>): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.pathname === "/api/login" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { user?: unknown } | null;
    if (typeof body?.user !== "string" || !USER_ID.test(body.user)) return refused({ code: "invalid_args" });
    return json({ token: await issueToken(env.TOKEN_SECRET, body.user) });
  }
  const [area, kind, rawName, action, extra] = parts;
  if ((area !== "live" && area !== "api") || !kind || !rawName || extra !== undefined) return new Response("Not found", { status: 404 });
  const name = decodeURIComponent(rawName);
  const namespace = Object.hasOwn(kinds, kind) ? kinds[kind]!(env) : null;
  if (!namespace || !NAME.test(name)) return new Response("Not found", { status: 404 });
  const stub = namespace.get(namespace.idFromName(name)) as unknown as Stub;
  if (area === "live" && action === undefined && request.method === "GET") return stub.fetch(request);
  if (area === "live" && action === "snapshot" && request.method === "GET") {
    const answer = await stub.snapshot(bearer(request), name, acceptsPages(request.headers.get("accept")));
    return answer.ok ? new Response(answer.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : refused(answer.error);
  }
  if (area === "live" && action === "catch-up" && request.method === "POST") {
    const answer = await stub.catchUp(bearer(request), name, await request.text(), `/live/${kind}/${rawName}`);
    return answer.ok ? new Response(answer.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : refused(answer.error);
  }
  if (area === "api" && action === "call" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { method?: unknown; args?: Json; mutationId?: unknown } | null;
    if (typeof body?.method !== "string") return refused({ code: "invalid_args" });
    const mutationId = typeof body.mutationId === "string" ? body.mutationId : undefined;
    const answer: Answer = await stub.call(bearer(request), name, { method: body.method, args: body.args ?? null, mutationId });
    return answer.ok ? json(answer) : refused(answer.error);
  }
  return new Response("Not found", { status: 404 });
}
