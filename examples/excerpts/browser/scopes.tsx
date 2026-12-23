import type { ReplicaReader } from "@rowtide/sync/react";
// #region use
import { useReplicaQuery, useScope } from "@rowtide/sync/react";
// #endregion use

/** Compiled for docs/scopes.md. */

type Task = { id: string; title: string };

// #region use

function Project({ replica, id }: { replica: ReplicaReader | null; id: string }) {
  const part = useScope(replica, "project", id);
  const tasks = useReplicaQuery<Task[]>(replica, "tasks.inProject", { projectId: id });
  if (part.refused) return <p role="alert">This project can't be opened.</p>;
  // Not local until the part is here: show what your server answers meanwhile.
  if (!tasks?.local || !("value" in tasks)) return <TasksFromTheServer projectId={id} />;
  return <TaskList tasks={tasks.value} />;
}
// #endregion use

// #region months
/** The months to hold for the last `count`, newest first: the same all month. */
function lastMonths(count: number, today = new Date()): string[] {
  return Array.from({ length: count }, (_, back) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1)).toISOString().slice(0, 7));
}

function Month({ replica, month }: { replica: ReplicaReader | null; month: string }) {
  useScope(replica, "doneIn", month);
  return null;
}

const History = ({ replica }: { replica: ReplicaReader | null }) => lastMonths(4).map((month) => <Month key={month} replica={replica} month={month} />);
// #endregion months

declare function TasksFromTheServer(props: { projectId: string }): React.ReactNode;
declare function TaskList(props: { tasks: Task[] }): React.ReactNode;
export { History, Project };
