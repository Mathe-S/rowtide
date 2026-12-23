import { isExpired, Refusal, tokenOf, wireError, type Caller } from "../index.js";
import { refused, routeOf, saysTooLarge, TOO_LARGE } from "./routes.js";
import type { Verify } from "./sync-object.js";

/**
 * The Worker in front of the objects: it answers `/live/<kind>/<name>` and
 * hands everything else to the host's own `fetch`. It checks the token
 * before an object is reached, so a stranger wakes none; the object checks
 * it again.
 */

export type SyncWorkerOptions<Env> = {
  verify: Verify<Env>;
  /**
   * Whether this caller may reach an object of this name. An object comes to
   * be when it is first reached, so without a check anyone with a token can
   * make as many as they like. What they see in it is the object's to say.
   */
  allow?(object: { kind: string; name: string }, caller: Caller, env: Env): Promise<boolean> | boolean;
  /** The object's `maxCallBytes`, when it has one: the Worker refuses a larger call before it reaches an object. */
  maxCallBytes?: number;
  /** Everything that isn't an object's: sign-in, an API, pages. Not found when left out. */
  fetch?(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response;
};

/** The binding of each kind of object, by name. */
export type Bindings<Env> = Readonly<Record<string, keyof Env & string>>;

/** Names an object may have in an address. */
const NAME = /^[\w.~-]{1,200}$/;

const notFound = () => new Response("Not found", { status: 404 });

/** Answers a request for one of `kinds`, or null when it isn't for an object: for a Worker of the host's own. */
export async function routeSync<Env>(request: Request, env: Env, kinds: Bindings<Env>, { verify, allow, maxCallBytes }: Pick<SyncWorkerOptions<Env>, "verify" | "allow" | "maxCallBytes">): Promise<Response | null> {
  const route = routeOf(new URL(request.url).pathname);
  if (!route) return null;
  const { kind, name } = route;
  if (!Object.hasOwn(kinds, kind) || !NAME.test(name)) return notFound();
  if (saysTooLarge(request, route, maxCallBytes)) return refused(TOO_LARGE);
  let caller: Caller | null;
  try {
    const token = tokenOf(request.headers);
    caller = token ? await verify(token, env) : null;
    if (caller && isExpired(caller)) throw new Refusal("token_expired");
  } catch (error) {
    const wire = wireError(error);
    if (wire.code === "internal") console.error(`Checking a token failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return refused(wire);
  }
  if (!caller) return refused({ code: "unauthenticated" });
  if (allow && !(await allow({ kind, name }, caller, env))) return refused({ code: "forbidden" });
  const namespace = env[kinds[kind]!] as DurableObjectNamespace;
  return namespace.get(namespace.idFromName(name)).fetch(request);
}

/** The Worker's default export: `export default syncWorker<Env>({ board: "BOARD" }, { verify })`. */
export function syncWorker<Env>(kinds: Bindings<Env>, options: SyncWorkerOptions<Env>): { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> } {
  return {
    async fetch(request, env, ctx) {
      return (await routeSync(request, env, kinds, options)) ?? (await options.fetch?.(request, env, ctx)) ?? notFound();
    },
  };
}
