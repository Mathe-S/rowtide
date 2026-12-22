import { StrictMode, useEffect, useState, type FormEvent } from "react";
// #region quickstart-board
import { createRoot } from "react-dom/client";
// #endregion quickstart-board
import { useLateOutcomes } from "@rowtide/sync/react";
import { refusalText, signOut, useLiveQuery, useReplica, useSync, write, type Replica } from "../../shared/browser/react";
import { Page, SignIn, SyncStatus } from "../../shared/browser/shell";
// #region quickstart-board
import type { Note } from "../definition";
import { app } from "./app";

const BOARD = { kind: "notes" as const, name: "board" };
// #endregion quickstart-board

function NoteRow({ note, me, replica, report }: { note: Note; me: string; replica: Replica | null; report(problem: string | null): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const run = async (method: string, args: Record<string, string>) => {
    report(null);
    const outcome = await write(app.session, BOARD, replica, method, args);
    // A refusal after the replica showed the change: the replica has undone it.
    if (!outcome.ok) report(outcome.undone ? `The server refused that, so it was undone: ${refusalText(outcome.error)}` : refusalText(outcome.error));
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    const body = (draft ?? "").trim();
    setDraft(null);
    if (body && body !== note.body) void run("edit", { id: note.id, body });
  };
  return (
    <li className="card" data-testid="note" data-id={note.id}>
      {draft === null ? (
        <div className="row">
          <span className="grow" data-testid="note-body">
            {note.body}
          </span>
          <button type="button" data-testid="edit" onClick={() => setDraft(note.body)}>
            Edit
          </button>
          <button type="button" data-testid="remove" onClick={() => void run("remove", { id: note.id })}>
            Remove
          </button>
        </div>
      ) : (
        <form className="row" onSubmit={save}>
          <input aria-label="Note" data-testid="edit-body" value={draft} onChange={(event) => setDraft(event.target.value)} autoFocus />
          <button type="submit" data-testid="save">
            Save
          </button>
          <button type="button" onClick={() => setDraft(null)}>
            Cancel
          </button>
        </form>
      )}
      <p className="meta">
        By <span data-testid="note-author">{note.author === me ? "you" : note.author}</span>
      </p>
    </li>
  );
}

function Board({ person }: { person: string }) {
  const sync = useSync(app, person);
  const replica = useReplica(app, sync, BOARD.kind, BOARD.name);
  const notes = useLiveQuery<Note[]>(app.session, BOARD, replica, "list", {});
  const [body, setBody] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  // Writes a closed browser left waiting, which ended on a later visit without being applied.
  const late = useLateOutcomes(replica?.handle ?? null);

  // For the example's own checks (verify/run.mjs): what the replica holds, not what the page shows.
  useEffect(() => {
    Object.assign(window, {
      rowtide: {
        inspect: () => replica?.handle.inspect() ?? null,
        state: () => sync?.state ?? null,
        query: (method: string, args: never) => replica?.handle.query(method, args) ?? null,
      },
    });
  }, [replica, sync]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const text = body.trim();
    if (!text) return;
    setProblem(null);
    const outcome = await write(app.session, BOARD, replica, "add", { id: crypto.randomUUID(), body: text }, () => setBody(""));
    // A confirmed write clears the field once the server has it, unless something else was typed meanwhile.
    if (outcome.ok && !outcome.instant) setBody((now) => (now.trim() === text ? "" : now));
    if (!outcome.ok) setProblem(outcome.undone ? `The server refused that, so it was undone: ${refusalText(outcome.error)}` : refusalText(outcome.error));
  };

  return (
    <>
      <SyncStatus sync={sync} replica={replica} />
      <form className="card" onSubmit={add}>
        <label htmlFor="new-note">New note</label>
        <div className="row">
          <input id="new-note" data-testid="new-note" value={body} onChange={(event) => setBody(event.target.value)} autoComplete="off" />
          <button type="submit" data-testid="add">
            Add
          </button>
        </div>
      </form>
      {problem ? (
        <p className="problem" role="alert" data-testid="problem">
          {problem}
        </p>
      ) : null}
      {late.outcomes.length ? (
        <p className="problem" role="status" data-testid="late" data-count={late.outcomes.length}>
          {late.outcomes.length === 1 ? "1 change" : `${late.outcomes.length} changes`} from an earlier visit could not be saved.{" "}
          <button type="button" data-testid="late-dismiss" onClick={() => late.clear()}>
            Dismiss
          </button>
        </p>
      ) : null}
      {notes.error ? (
        <p className="problem" role="alert">
          The notes can&apos;t be read: {refusalText(notes.error)}
        </p>
      ) : notes.value === undefined ? (
        <p className="hint" data-testid="loading">
          Loading the board
        </p>
      ) : notes.value.length === 0 ? (
        <p className="hint" data-testid="empty">
          No notes yet. Add the first one above.
        </p>
      ) : (
        <ul data-testid="notes" data-from={notes.from}>
          {notes.value.map((note) => (
            <NoteRow key={note.id} note={note} me={person} replica={replica} report={setProblem} />
          ))}
        </ul>
      )}
    </>
  );
}

// #region quickstart-page
function App() {
  const [person, setPerson] = useState(() => app.session.person()?.sub ?? null);
  const leave = async () => {
    if (person && (await signOut(app, person))) setPerson(null);
  };
  return (
    <Page title="Notes" person={person} onSignOut={() => void leave()}>
      {person ? <Board person={person} /> : <SignIn session={app.session} onSignedIn={setPerson} />}
    </Page>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
// #endregion quickstart-page
