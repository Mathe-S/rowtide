// #region read-token
import type { ReadToken } from "@rowtide/sync/drizzle/browser";

/** For a token such as "ada.1798761600.k3Jx": the person, when it runs out, and what your server checks. */
export const readToken: ReadToken = (token) => {
  const [userId, exp] = token.split(".");
  return userId && Number(exp) > 0 ? { userId, identity: userId, exp: Number(exp) } : null;
};
// #endregion read-token
