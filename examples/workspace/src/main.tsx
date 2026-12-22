import { useReplicaStatus } from "@rowtide/sync/react";
import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { callServer, refusalText, signOut, useLiveQuery, useReplica, useSync, write, type Replica } from "../../shared/browser/react";
import { Page, SignIn, SyncStatus } from "../../shared/browser/shell";
import type { Document, Member, Task } from "../definition";
import { app } from "./app";

const WORKSPACE = { kind: "workspace" as const, name: "team" };

type Run = (method: string, args: Record<string, string | boolean>) => Promise<void>;

function Members({ members, isOwner, me, run }: { members: Member[]; isOwner: boolean; me: string; run: Run }) {
  const [name, setName] = useState("");
  const add = (event: FormEvent) => {
    event.preventDefault();
    const user = name.trim().toLowerCase();
    if (!user) return;
    setName("");
    void run("addMember", { user });
  };
  return (
    <section aria-labelledby="members">
      <h2 id="members">Members</h2>
      <ul data-testid="members">
        {members.map((member) => (
          <li key={member.userId} className="row card" data-testid="member" data-user={member.userId}>
            <span className="grow">
              {member.userId}
              {member.userId === me ? " (you)" : ""} · {member.role}
            </span>
            {isOwner && member.role !== "owner" ? (
              <button type="button" data-testid="remove-member" onClick={() => void run("removeMember", { user: member.userId })}>
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {isOwner ? (
        <form className="row" onSubmit={add}>
          <input aria-label="New member's name" data-testid="member-name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />
          <button type="submit" data-testid="add-member">
            Add member
          </button>
        </form>
      ) : null}
    </section>
  );
}

function Documents({ documents, isOwner, run }: { documents: Document[]; isOwner: boolean; run: Run }) {
  return (
    <section aria-labelledby="documents">
      <h2 id="documents">Documents</h2>
      {documents.length === 0 ? <p className="hint">{isOwner ? "No documents yet. Plan the first one below." : "Nothing is shared with you yet."}</p> : null}
      <ul data-testid="documents">
        {documents.map((document) => (
          <li key={document.id} className="card" data-testid="document" data-id={document.id}>
            <div className="row">
              <strong className="grow" data-testid="document-title">
                {document.title}
              </strong>
              <span className="meta">{document.shared ? "Shared" : "Private"}</span>
              {/* Shown to members too: the replica itself refuses, as the server would. */}
              <button
                type="button"
                data-testid="rename"
                onClick={() => void run("renameDocument", { documentId: document.id, title: `${document.title} (renamed)` })}
              >
                Rename
              </button>
              {isOwner ? (
                <button type="button" data-testid="toggle-shared" onClick={() => void run("setShared", { documentId: document.id, shared: !document.shared })}>
                  {document.shared ? "Make private" : "Share"}
                </button>
              ) : null}
            </div>
            {document.ownerNote ? (
              <p className="meta" data-testid="owner-note">
                Owner&apos;s note: {document.ownerNote}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Tasks({ tasks, members, isOwner, run }: { tasks: Task[]; members: Member[]; isOwner: boolean; run: Run }) {
  return (
    <section aria-labelledby="tasks">
      <h2 id="tasks">Tasks</h2>
      {tasks.length === 0 ? <p className="hint">{isOwner ? "No tasks yet." : "No tasks are assigned to you."}</p> : null}
      <ul data-testid="tasks">
        {tasks.map((task) => (
          <li key={task.id} className="row card" data-testid="task" data-id={task.id}>
            <label className="grow">
              <input
                type="checkbox"
                data-testid="done"
                checked={task.done}
                onChange={(event) => void run("setDone", { taskId: task.id, done: event.target.checked })}
              />{" "}
              <span data-testid="task-title">{task.title}</span>
            </label>
            {isOwner ? (
              <select
                aria-label={`Who does ${task.title}`}
                data-testid="assignee"
                value={task.assignees[0] ?? ""}
                onChange={(event) => void run("assign", { taskId: task.id, user: event.target.value })}
              >
                {members.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.userId}
                  </option>
                ))}
              </select>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Plan({ members, run }: { members: Member[]; run: Run }) {
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [shared, setShared] = useState(true);
  const [taskTitle, setTaskTitle] = useState("");
  const [assignee, setAssignee] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !taskTitle.trim()) return;
    void run("plan", {
      documentId: crypto.randomUUID(),
      taskId: crypto.randomUUID(),
      title: title.trim(),
      ownerNote: note.trim(),
      shared,
      taskTitle: taskTitle.trim(),
      assignee: assignee || members[0]!.userId,
    });
    setTitle("");
    setNote("");
    setTaskTitle("");
  };
  return (
    <section aria-labelledby="plan">
      <h2 id="plan">Plan work</h2>
      <p className="hint">A document, its first task and who does it are written in one transaction.</p>
      <form className="card" onSubmit={submit}>
        <div className="row">
          <input
            aria-label="Document title"
            placeholder="Document title"
            data-testid="plan-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <input
            aria-label="Owner's note"
            placeholder="Owner's note (only you see it)"
            data-testid="plan-note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <div className="row">
          <input
            aria-label="First task"
            placeholder="First task"
            data-testid="plan-task"
            value={taskTitle}
            onChange={(event) => setTaskTitle(event.target.value)}
          />
          <select
            aria-label="Who does it"
            data-testid="plan-assignee"
            value={assignee || (members[0]?.userId ?? "")}
            onChange={(event) => setAssignee(event.target.value)}
          >
            {members.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.userId}
              </option>
            ))}
          </select>
          <label>
            <input type="checkbox" data-testid="plan-shared" checked={shared} onChange={(event) => setShared(event.target.checked)} /> Shared with members
          </label>
          <button type="submit" data-testid="plan-submit">
            Plan
          </button>
        </div>
      </form>
    </section>
  );
}

function Team({ person }: { person: string }) {
  const sync = useSync(app, person);
  // Opened again after access changes: a replica refused as `forbidden` stays stopped.
  const [opened, setOpened] = useState(0);
  const replica = useReplica(app, sync, WORKSPACE.kind, `${WORKSPACE.name}`, opened);
  const status = useReplicaStatus(replica?.reader ?? null);
  const members = useLiveQuery<Member[]>(app.session, WORKSPACE, replica, "members", {});
  const documents = useLiveQuery<Document[]>(app.session, WORKSPACE, replica, "documents", {});
  const tasks = useLiveQuery<Task[]>(app.session, WORKSPACE, replica, "tasks", {});
  const [problem, setProblem] = useState<string | null>(null);

  // For the example's own checks (verify/workspace.mjs): what this replica holds.
  useEffect(() => {
    Object.assign(window, {
      rowtide: { inspect: () => replica?.handle.inspect() ?? null, query: (method: string, args: never) => replica?.handle.query(method, args) ?? null },
    });
  }, [replica]);

  const run: Run = async (method, args) => {
    setProblem(null);
    const outcome = await write(app.session, WORKSPACE, replica, method, args);
    if (!outcome.ok) setProblem(outcome.undone ? `The server refused that, so it was undone: ${refusalText(outcome.error)}` : refusalText(outcome.error));
  };

  const create = async () => {
    setProblem(null);
    const answer = await callServer(app.session, WORKSPACE, "create", {}, crypto.randomUUID());
    if (!answer.ok) return setProblem(refusalText(answer.error));
    setOpened((count) => count + 1);
  };

  const noAccess = status?.phase === "forbidden" || members.error?.code === "forbidden";
  const isOwner = members.value?.find((member) => member.userId === person)?.role === "owner";

  return (
    <>
      <SyncStatus sync={sync} replica={replica} />
      {problem ? (
        <p className="problem" role="alert" data-testid="problem">
          {problem}
        </p>
      ) : null}
      {noAccess ? (
        <section className="card" data-testid="no-access">
          <p>You aren&apos;t a member of this workspace. Ask its owner to add you.</p>
          <p className="hint">If nobody has opened it yet, you can create it and become its owner.</p>
          <button type="button" data-testid="create" onClick={() => void create()}>
            Create the workspace
          </button>
        </section>
      ) : !members.value || !documents.value || !tasks.value ? (
        <p className="hint" data-testid="loading">
          Loading the workspace
        </p>
      ) : (
        <div data-testid="workspace" data-role={isOwner ? "owner" : "member"}>
          <Members members={members.value} isOwner={isOwner} me={person} run={run} />
          <Documents documents={documents.value} isOwner={isOwner} run={run} />
          <Tasks tasks={tasks.value} members={members.value} isOwner={isOwner} run={run} />
          {isOwner ? <Plan members={members.value} run={run} /> : null}
        </div>
      )}
    </>
  );
}

function App() {
  const [person, setPerson] = useState(() => app.session.person()?.sub ?? null);
  const leave = async () => {
    if (person && (await signOut(app, person))) setPerson(null);
  };
  return (
    <Page title="Workspace" person={person} onSignOut={() => void leave()}>
      {person ? <Team person={person} /> : <SignIn session={app.session} onSignedIn={setPerson} />}
    </Page>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
