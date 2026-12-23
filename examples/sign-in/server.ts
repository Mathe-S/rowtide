import { signedTokens, type Verify } from "@rowtide/sync/drizzle/cloudflare";

/**
 * The examples' sign-in, for a demo only: anyone is who they say they are.
 * An application has its own, and gives a token to the person its session
 * names. The rest is the same.
 */

export type SignInEnv = { TOKEN_SECRET: string };

export const verify: Verify<SignInEnv> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

/** `POST /api/login` with a name: a token for them. */
export async function login(request: Request, env: SignInEnv): Promise<Response> {
  const person = await request.text();
  if (new URL(request.url).pathname !== "/api/login" || !/^[a-z][a-z0-9-]{1,30}$/.test(person)) return new Response(null, { status: 400 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(person));
}
