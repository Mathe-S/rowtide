// The quickstart's page (docs/quickstart.md, step 9): a shorter board than the notes example's own.
// The guide joins these regions with two of examples/notes/src/main.tsx into one main.tsx.

// #region quickstart-imports
import { StrictMode, useState, type FormEvent } from "react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { refusalText, signOut, useLiveQuery, useReplica, useSync, write } from "../../shared/browser/react";
import { Page, SignIn, SyncStatus } from "../../shared/browser/shell";
// #endregion quickstart-imports
import type { Note } from "../../notes/definition";
import { app } from "../../notes/src/app";

const BOARD = { kind: "notes" as const, name: "board" };

// #region quickstart-list
function Board({ person }: { person: string }) {
  const sync = useSync(app, person); // starts sync in an effect, by dynamic import
  const replica = useReplica(app, sync, BOARD.kind, BOARD.name); // sync.open(spec), replicaReader(handle)
  const notes = useLiveQuery<Note[]>(app.session, BOARD, replica, "list", {});
  const late = useLateOutcomes(replica?.handle ?? null); // writes from an earlier visit that weren't applied
  const [body, setBody] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const args = { id: crypto.randomUUID(), body: body.trim() };
    if (!args.body) return;
    setProblem(null);
    const outcome = await write(app.session, BOARD, replica, "add", args, () => setBody(""));
    if (!outcome.ok) setProblem(refusalText(outcome.error));
    else if (!outcome.instant) setBody("");
  };

  return (
    <>
      <SyncStatus sync={sync} replica={replica} />
      <form className="row" onSubmit={add}>
        <input aria-label="New note" value={body} onChange={(event) => setBody(event.target.value)} />
        <button type="submit">Add</button>
      </form>
      {problem ? <p role="alert">{problem}</p> : null}
      {late.outcomes.length ? (
        <p role="status">
          Changes from an earlier visit that could not be saved: {late.outcomes.length}{" "}
          <button type="button" onClick={() => late.clear()}>
            Dismiss
          </button>
        </p>
      ) : null}
      {notes.error ? <p role="alert">{refusalText(notes.error)}</p> : null}
      <ul>
        {(notes.value ?? []).map((note) => (
          <li key={note.id}>
            {note.author}: {note.body}
          </li>
        ))}
      </ul>
    </>
  );
}
// #endregion quickstart-list

/** Only so this file compiles as a page of its own. */
export function QuickstartPage() {
  const [person, setPerson] = useState<string | null>(null);
  return (
    <StrictMode>
      <Page title="Notes" person={person} onSignOut={() => setPerson(null)}>
        {person ? <Board person={person} /> : <SignIn session={app.session} onSignedIn={setPerson} />}
      </Page>
    </StrictMode>
  );
}
