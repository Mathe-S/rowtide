import { createClient, createSync, type LiveReplica } from "@rowtide/sync/drizzle/react";
import { refusalText } from "@rowtide/sync/drizzle";
import { useLeaveWarning, useSyncState } from "@rowtide/sync/react";
import { useState } from "react";
import { notes } from "../../notes/notes";
import { planner } from "../worker/kit-object";
import { readToken } from "./kit-token";

/** Compiled for docs/kit.md: the kit in a page. */

// #region token
/** Null when no one is signed in. Anything else that goes wrong must throw: null deletes the person's replicas. */
async function getToken(): Promise<string | null> {
  const response = await fetch("/token", { method: "POST" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`/token answered ${response.status}`);
  return response.text();
}
// #endregion token

// #region several
export const sync = createSync({
  app: "my-app", // Names the files and locks in the browser. Never change it.
  getToken,
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

export const board = createClient(notes, sync);
// Loaded when a component first needs it.
export const plan = createClient(() => import("../../workspace/workspace").then((module) => module.workspace), sync);
// #endregion several

export const planning = createClient(planner, sync);

// #region page
const { useQuery, useReplica, useWrite } = board;

function Board() {
  const replica = useReplica("team");
  const { value: list, error } = useQuery(replica, "list");
  const [problem, setProblem] = useState("");
  const write = useWrite(replica, (end) => setProblem(end.ok ? "" : refusalText(end.error)));
  if (!list) return <p>{error ? refusalText(error) : "Loading"}</p>;
  return (
    <>
      <button onClick={() => void write("add", { id: crypto.randomUUID(), body: "Buy milk" })}>Add</button>
      <p role="alert">{problem}</p>
      <ul>
        {list.map((note) => (
          <li key={note.id}>{note.body}</li>
        ))}
      </ul>
    </>
  );
}

export const App = ({ person }: { person: string | null }) => (
  <sync.SyncProvider person={person}>{person ? <Board /> : <p>Sign in first.</p>}</sync.SyncProvider>
);
// #endregion page

// #region scope
function Project({ replica, projectId }: { replica: LiveReplica; projectId: string }) {
  const part = planning.useScope(replica, "project", projectId);
  const tasks = planning.useQuery(replica, "inProject", { projectId });
  if (part.refused) return <p role="alert">This project can't be opened.</p>;
  return <ul>{tasks.value?.map((task) => <li key={task.id}>{task.title}</li>)}</ul>;
}
// #endregion scope

// #region leave
function LeaveWarning() {
  const state = useSyncState(sync.useSync());
  useLeaveWarning(state !== null && state.pendingWrites > 0 && !state.saved && state.lastTab);
  return null;
}
// #endregion leave

// #region read-token-page
export const opaque = createSync({
  app: "my-app",
  getToken,
  hub: { readToken },
  // #hide
  workers: {} as never,
  // #endhide
});
// #endregion read-token-page

export { LeaveWarning, Project };
