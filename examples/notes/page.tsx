import { createClient, refusalText } from "@rowtide/sync/drizzle/react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getToken, SignedIn } from "../sign-in/page";
import { notes } from "./notes";

const { SyncProvider, signOut, useQuery, useReplica, useStatus, useWrite } = createClient(notes, {
  app: "rowtide-notes",
  getToken,
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

function Board() {
  const board = useReplica("board");
  const { value: list, error, from } = useQuery(board, "list");
  const [problem, setProblem] = useState("");
  const write = useWrite(board, (end) => setProblem(end.ok ? "" : `${refusalText(end.error)}${end.undone ? " It was undone." : ""}`));
  const late = useLateOutcomes(board.handle); // Writes left waiting by an earlier visit, which the server then refused.
  const status = useStatus(board);
  useEffect(() => void Object.assign(window, { replica: board.handle }), [board]); // To look at it from the console.
  return (
    <>
      <p className="status" data-testid="status" data-status={JSON.stringify(status)} children={status.phase === "reload" ? "There is a newer version. Reload the page." : `${status.phase}, ${status.waiting} waiting to send`} />
      <Field label="New note" button="Add" run={(body) => write("add", { id: crypto.randomUUID(), body })} />
      <p role="alert">{problem || (error && refusalText(error))}</p>
      {late.outcomes.length > 0 && <button onClick={() => late.clear()}>{late.outcomes.length} from an earlier visit not saved. Dismiss</button>}
      <ul data-from={from}>
        {list?.map(({ id, author, body }) => (
          <li key={id} className="card row" data-note={body}>
            <Field label={`Note by ${author}`} text={body} button="Save" run={(changed) => write("edit", { id, body: changed })} />
            <button onClick={() => write("remove", { id })}>Remove</button>
          </li>
        ))}
      </ul>
    </>
  );
}

function Field({ label, text, button, run }: { label: string; text?: string; button: string; run(typed: string): void }) {
  return (
    <form action={(form) => run(String(form.get("text")).trim())} className="row grow">
      <input key={text} name="text" aria-label={label} placeholder={label} defaultValue={text} required />
      <button>{button}</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <SignedIn title="Notes" Sync={SyncProvider} signOut={signOut}>
    <Board />
  </SignedIn>,
);
