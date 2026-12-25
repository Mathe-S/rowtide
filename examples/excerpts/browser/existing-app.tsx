import { useState } from "react";
import { createClient, refusalText } from "@rowtide/sync/drizzle/react";
import { notes as team } from "../../notes/notes";

/** Compiled for docs/existing-app.md. The notes example stands for its object, which only a Worker's build has the types of. */

// #region page
const { SyncProvider, signOut, useQuery, useReplica, useWrite } = createClient(team, {
  app: "my-app", // Names the files in the browser. Never change it.
  async getToken() {
    const answer = await fetch("/api/sync-token", { method: "POST" });
    if (answer.status === 401) return null; // Signed out. It deletes the replicas, so anything else must throw.
    if (!answer.ok) throw new Error(`/api/sync-token answered ${answer.status}`);
    return answer.text();
  },
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});
// #endregion page

export function List({ teamId }: { teamId: string }) {
  const [problem, setProblem] = useState("");
  // #region list
  const replica = useReplica(teamId);
  const { value: tasks } = useQuery(replica, "list"); // Was: useState, and a fetch in an effect.
  const write = useWrite(replica, (end) => setProblem(end.ok ? "" : refusalText(end.error))); // Was: a fetch, then a reload of the list.
  // #endregion list
  return <button onClick={() => void write("add", { id: crypto.randomUUID(), body: "Paint the fence" })}>{tasks?.length} {problem}</button>;
}

export const App = ({ me }: { me: { userId: string; teamId: string } | null }) => (
  // #region provider
  <SyncProvider person={me?.userId ?? null}>{me && <List teamId={me.teamId} />}</SyncProvider>
  // #endregion provider
);

export const leave = () => signOut({ confirm: (waiting) => window.confirm(`${waiting} changes aren't saved yet. Sign out and lose them?`) });
