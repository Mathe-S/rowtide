import { readToken, type TokenPayload } from "../tokens";
import type { AppNames } from "./names";

/**
 * The demo session: a token in `localStorage`, shared by the origin's tabs.
 * It is renewed by signing in again under the same name, which only a demo
 * may do. A real application renews through its own session.
 */

const RENEW_BEFORE_MS = 60_000;

export type Session = {
  person(): TokenPayload | null;
  signIn(user: string): Promise<TokenPayload>;
  forget(): void;
  /** The token source Rowtide asks: a kept token while it has a minute left, else a new one. */
  token(options: { forceRefresh: boolean }): Promise<string | null>;
};

export function createSession(names: AppNames): Session {
  const stored = () => {
    try {
      return localStorage.getItem(names.tokenKey);
    } catch {
      return null;
    }
  };
  const issue = async (user: string): Promise<string> => {
    const response = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user }) });
    if (!response.ok) throw new Error("That name can't sign in.");
    const { token } = (await response.json()) as { token: string };
    localStorage.setItem(names.tokenKey, token);
    return token;
  };
  return {
    person: () => {
      const token = stored();
      return token ? readToken(token) : null;
    },
    signIn: async (user) => readToken(await issue(user))!,
    forget: () => localStorage.removeItem(names.tokenKey),
    token: async ({ forceRefresh }) => {
      const token = stored();
      const payload = token ? readToken(token) : null;
      // Signed out in this or another tab.
      if (!token || !payload) return null;
      if (!forceRefresh && payload.exp * 1000 - Date.now() > RENEW_BEFORE_MS) return token;
      return issue(payload.sub);
    },
  };
}
