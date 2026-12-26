import { eq, lt } from "drizzle-orm";
import { Refusal } from "@rowtide/sync/drizzle";
import { routeSync, signedTokens, syncObject, syncWorker, type Verify } from "@rowtide/sync/drizzle/cloudflare";
import { notes } from "../../notes/notes";
import { planner } from "./kit-object";

/** Compiled for docs/kit.md: the kit's server parts, each alone. */

type Env = { TOKEN_SECRET: string; ISSUER: string; NOTES: DurableObjectNamespace<NotesObject>; PLANNER: DurableObjectNamespace };

const { notes: table } = notes.schema;
const DAY = 24 * 60 * 60_000;

// What stands for the application's own code.
declare function userOfSession(request: Request, env: Env): Promise<{ id: string } | null>;
declare function mayOpen(env: Env, userId: string, name: string): Promise<boolean>;
declare function myRoutes(request: Request, env: Env): Promise<Response>;
declare const keys: unknown;
declare function jwtVerify(token: string, keys: unknown, options: { issuer: string }): Promise<{ payload: { sub?: string; exp?: number } }>;

// #region signed-tokens
export const verify: Verify<Env> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

/** A route of your own. `userOfSession` is your sign-in: a cookie, say. */
export async function token(request: Request, env: Env): Promise<Response> {
  const user = await userOfSession(request, env);
  if (!user) return new Response(null, { status: 401 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(user.id));
}
// #endregion signed-tokens

// #region other-jwt
/** With the library `jose`: `jwtVerify`, and `keys` from `createRemoteJWKSet`. */
export const verifyJwt: Verify<Env> = async (token, env) => {
  try {
    const { payload } = await jwtVerify(token, keys, { issuer: env.ISSUER });
    if (!payload.sub || !payload.exp) return null;
    return { userId: payload.sub, identity: payload.sub, exp: payload.exp };
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_JWT_EXPIRED") throw new Refusal("token_expired");
    return null;
  }
};
// #endregion other-jwt

// #region subclass
export class NotesObject extends syncObject(notes, { verify }) {
  /** For the Worker, over RPC: `env.NOTES.get(id).removeBefore(time)`. */
  removeBefore(time: number): number {
    return this.write((db) => db.delete(table).where(lt(table.createdAt, time)).returning().all().length);
  }
}
// #endregion subclass

// #region alarm
export class TidyNotesObject extends syncObject(notes, { verify }) {
  override async alarm() {
    const prune = this.prune(); // Prunes the change log; how long until it is due again, or null.
    this.write((db) => db.delete(table).where(lt(table.createdAt, Date.now() - 90 * DAY)).run());
    await this.ctx.storage.setAlarm(Date.now() + Math.min(DAY, prune ?? DAY));
  }
}
// #endregion alarm

// #region guard
export const LimitedNotesObject = syncObject(notes, {
  verify,
  guard({ db, caller }, { method }) {
    if (method !== "add") return;
    const mine = db.select().from(table).where(eq(table.author, caller.userId)).all().length;
    if (mine >= 200) throw new Refusal("conflict", "You have 200 notes. Remove one first.");
  },
});
// #endregion guard

export const PlannerObject = syncObject(planner, { verify });

// #region route
export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const kinds = { notes: "NOTES", planner: "PLANNER" } as const;
    const answer = await routeSync(request, env, kinds, {
      verify,
      // Without `allow`, anyone with a token can make an object of any name.
      allow: ({ name }, caller, env) => mayOpen(env, caller.userId, name),
    });
    return answer ?? myRoutes(request, env);
  },
};
// #endregion route

export const short = syncWorker<Env>({ notes: "NOTES", planner: "PLANNER" }, { verify, fetch: myRoutes });

// #region explain
export class ExplainedPlanner extends syncObject(planner, { verify }) {
  /** For the Worker, over RPC. It checks that a person of support asks: the object can't know. */
  why(person: string, table: string, id: string): string {
    return this.explainRow({ userId: person, identity: person }, table, id).text;
  }
}
// #endregion explain
