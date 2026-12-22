import type { DeviceSync } from "@rowtide/sync/browser";
import { useReplicaStatus, useSyncState } from "@rowtide/sync/react";
import { useState, type FormEvent, type ReactNode } from "react";
import { USER_ID } from "../tokens";
import type { Replica } from "./react";
import type { Session } from "./session";

/** The parts of the page both examples share: signing in, and a line that says where sync stands. */

export function SignIn({ session, onSignedIn }: { session: Session; onSignedIn(person: string): void }) {
  const [user, setUser] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const name = user.trim().toLowerCase();
    if (!USER_ID.test(name)) return setProblem("Use 2 to 31 lowercase letters, digits or dashes, starting with a letter.");
    try {
      onSignedIn((await session.signIn(name)).sub);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Signing in failed.");
    }
  };
  return (
    <form className="card" onSubmit={submit}>
      <label htmlFor="user">Your name</label>
      <p className="hint">A demo sign-in: any name works, and each name is its own person.</p>
      <div className="row">
        <input id="user" data-testid="user" value={user} onChange={(event) => setUser(event.target.value)} autoComplete="off" autoFocus />
        <button type="submit" data-testid="sign-in">
          Sign in
        </button>
      </div>
      {problem ? (
        <p className="problem" role="alert">
          {problem}
        </p>
      ) : null}
    </form>
  );
}

const PHASES: Record<string, string> = {
  waiting: "Waiting for a tab to hold the replica",
  connecting: "Connecting",
  "catching-up": "Catching up",
  current: "Up to date",
  retrying: "Offline. Changes are kept and sent when the connection is back",
  stalled: "Reading from the server",
  forbidden: "No access",
  "schema-mismatch": "This page is out of date",
  "too-large": "Something here is too large to keep on this device",
  reload: "This page is out of date",
  "signed-out": "Signed out",
};

/** One line: the replica's phase, its version, waiting writes, and whether this tab holds the replicas. */
export function SyncStatus({ sync, replica }: { sync: DeviceSync | null; replica: Replica | null }) {
  const state = useSyncState(sync);
  const status = useReplicaStatus(replica?.reader ?? null);
  const phase = status?.phase ?? "waiting";
  return (
    <p
      className="status"
      data-testid="status"
      data-phase={phase}
      data-version={status?.version ?? ""}
      data-pending={state?.pendingWrites ?? 0}
      data-holding={state?.holding ? "yes" : "no"}
      data-saved={state?.saved ? "yes" : "no"}
    >
      <span className={`dot ${phase}`} aria-hidden="true" />
      {PHASES[phase] ?? phase}
      {state && state.pendingWrites > 0 ? ` · ${state.pendingWrites} waiting to send` : ""}
      {state?.lost ? " · The connection has been down too long. New changes aren't kept." : ""}
    </p>
  );
}

export function Page({ title, person, onSignOut, children }: { title: string; person: string | null; onSignOut(): void; children: ReactNode }) {
  return (
    <main>
      <header>
        <h1>{title}</h1>
        {person ? (
          <p className="who">
            Signed in as <strong data-testid="person">{person}</strong>{" "}
            <button type="button" className="quiet" data-testid="sign-out" onClick={onSignOut}>
              Sign out
            </button>
          </p>
        ) : null}
      </header>
      {children}
    </main>
  );
}
