import { createClient, refusalText, type SyncStatus } from "@rowtide/sync/drizzle/react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { COLUMNS } from "./board";
import { offlineSwitch } from "./network";
import { lastPerson, nameOf, startBoard, visit } from "./visit";

type Column = (typeof COLUMNS)[number];
type Card = { id: string; title: string; column: Column; author: string };

const TITLES: Record<Column, string> = { todo: "To do", doing: "Doing", done: "Done" };
const ORDER = Object.keys(TITLES) as Column[];

const { SyncProvider, useQuery, useReplica, useStatus, useWrite } = createClient(() => import("./board").then((module) => module.board), {
  app: "rowtide-demo",
  async getToken() {
    const { person, token } = await visit();
    // The cookie is gone, so this browser is another visitor now.
    if (person !== shownPerson) return location.reload(), null;
    return token;
  },
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});
/** The person the page shows. */
let shownPerson = lastPerson();

function Board({ name, person }: { name: string; person: string }) {
  const board = useReplica(name);
  const { value: cards, error } = useQuery(board, "list");
  const status = useStatus(board);
  const [offline, setOffline] = useOffline();
  const [problem, setProblem] = useState("");
  const write = useWrite(board, (end) => {
    if (!end.ok) setProblem(end.undone ? `Your copy showed that at once. Then the server refused it, so it was undone: ${refusalText(end.error)}` : refusalText(end.error));
  });
  const late = useLateOutcomes(board.handle);
  // For the demo's checks (../verify/demo.mjs).
  useEffect(() => void Object.assign(window, { replica: board.handle }), [board]);

  if (status.phase === "forbidden" || error?.code === "forbidden")
    return (
      <Welcome>
        <p role="status">This board has ended, or its link isn&apos;t complete. A board lives for a day.</p>
      </Welcome>
    );
  return (
    <main className="board">
      <header>
        <h1>
          <a href="/">Rowtide demo</a>
        </h1>
        <p>
          You are <strong data-testid="me">{nameOf(person)}</strong>
        </p>
        <div className="actions">
          <button type="button" aria-pressed={offline} onClick={() => setOffline(!offline)}>
            {offline ? "Go online" : "Go offline"}
          </button>
          <button type="button" onClick={() => window.open(location.href, "_blank")}>
            Open a second tab
          </button>
          <CopyLink />
        </div>
      </header>
      <Status status={status} offline={offline} />
      <p className="problem" role="alert">
        {problem}
        {problem ? (
          <button type="button" onClick={() => setProblem("")}>
            OK
          </button>
        ) : null}
      </p>
      {late.outcomes.length ? (
        <p className="problem" role="status">
          {late.outcomes.length === 1 ? "1 change" : `${late.outcomes.length} changes`} from an earlier visit couldn&apos;t be saved.
          <button type="button" onClick={() => late.clear()}>
            OK
          </button>
        </p>
      ) : null}
      {error ? <p role="alert">The board can&apos;t be read: {refusalText(error)}</p> : null}
      {cards ? (
        <div className="columns">
          {ORDER.map((column, at) => (
            <section key={column} aria-labelledby={column}>
              <h2 id={column}>
                {TITLES[column]} <span>{cards.filter((card) => card.column === column).length}</span>
              </h2>
              <ul>
                {cards
                  .filter((card) => card.column === column)
                  .map((card) => (
                    <CardItem
                      key={card.id}
                      card={card}
                      person={person}
                      previous={ORDER[at - 1]}
                      next={ORDER[at + 1]}
                      change={(changed) => void write("change", { id: card.id, title: card.title, column, ...changed })}
                      remove={() => void write("remove", { id: card.id })}
                    />
                  ))}
              </ul>
              <NewCard column={column} add={(title) => void write("add", { id: crypto.randomUUID(), title, column })} />
            </section>
          ))}
        </div>
      ) : error ? null : (
        <p>Opening the board</p>
      )}
      <Footer />
    </main>
  );
}

const PHASES: Partial<Record<SyncStatus["phase"], string>> = {
  waiting: "Opening your copy",
  connecting: "Connecting",
  "catching-up": "Catching up",
  current: "Up to date",
  retrying: "Trying to reach the server",
  stalled: "Reading from the server",
};

function Status({ status, offline }: { status: SyncStatus; offline: boolean }) {
  const waiting = status.waiting === 1 ? "1 change waits here" : `${status.waiting} changes wait here`;
  return (
    <p className="status" role="status" data-testid="status" data-status={JSON.stringify(status)}>
      <span className={`dot ${offline ? "offline" : status.phase}`} aria-hidden="true" />
      <strong>{offline ? "Offline" : (PHASES[status.phase] ?? "Reload this page")}</strong>
      <span>
        {offline ? (status.waiting ? `${waiting} until you are back.` : "Everything still works, on the copy in this browser.") : status.waiting ? `${waiting} for the server.` : "Everything is saved on the server."}{" "}
        {status.holding ? "This tab keeps the copy for all your tabs." : "Another tab of yours keeps the copy."}
        {status.saved ? "" : " This browser can't save it, so it goes when you close the tab."}
      </span>
    </p>
  );
}

type CardProps = { card: Card; person: string; previous?: Column; next?: Column; change(changed: Partial<Pick<Card, "title" | "column">>): void; remove(): void };

function CardItem({ card, person, previous, next, change, remove }: CardProps) {
  const [editing, setEditing] = useState(false);
  const rename = (form: FormData) => {
    const title = String(form.get("title")).trim();
    setEditing(false);
    if (title && title !== card.title) change({ title });
  };
  return (
    <li data-card={card.title}>
      {editing ? (
        <form action={rename} onKeyDown={(event) => event.key === "Escape" && setEditing(false)}>
          <input name="title" aria-label="Title" defaultValue={card.title} maxLength={60} autoFocus required />
          <button type="submit">Save</button>
        </form>
      ) : (
        <p>{card.title}</p>
      )}
      <footer>
        <span>{card.author === person ? "you" : nameOf(card.author)}</span>
        {previous ? <IconButton label={`Move to ${TITLES[previous]}`} icon="←" press={() => change({ column: previous })} /> : null}
        {next ? <IconButton label={`Move to ${TITLES[next]}`} icon="→" press={() => change({ column: next })} /> : null}
        <IconButton label="Rename" icon="✎" press={() => setEditing(!editing)} />
        <IconButton label="Remove" icon="×" press={remove} />
      </footer>
    </li>
  );
}

const IconButton = ({ label, icon, press }: { label: string; icon: string; press(): void }) => (
  <button type="button" className="icon" aria-label={label} title={label} onClick={press}>
    {icon}
  </button>
);

function NewCard({ column, add }: { column: Column; add(title: string): void }) {
  const submit = (form: FormData) => {
    const title = String(form.get("title")).trim();
    if (title) add(title);
  };
  return (
    <form action={submit} className="new">
      <input name="title" aria-label={`New card in ${TITLES[column]}`} placeholder="New card" maxLength={60} autoComplete="off" />
      <button type="submit">Add</button>
    </form>
  );
}

function CopyLink() {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard.writeText(location.href).then(() => setCopied(true));
  return (
    <button type="button" onClick={copy}>
      {copied ? "Link copied" : "Copy the link"}
    </button>
  );
}

function useOffline(): [boolean, (offline: boolean) => void] {
  const [offline, setOffline] = useState(false);
  const network = useRef<ReturnType<typeof offlineSwitch> | null>(null);
  useEffect(() => {
    const made = offlineSwitch(setOffline);
    network.current = made;
    return made.stop;
  }, []);
  return [offline, (next) => network.current?.set(next)];
}

function Welcome({ children }: { children?: React.ReactNode }) {
  const [problem, setProblem] = useState("");
  const [starting, setStarting] = useState(false);
  const start = async () => {
    setStarting(true);
    try {
      location.assign(`/b/${await startBoard()}`);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "The demo can't be reached.");
      setStarting(false);
    }
  };
  return (
    <main className="welcome">
      <h1>A shared board that works offline</h1>
      {children}
      <p>
        Each browser keeps its own copy of the board&apos;s rows in SQLite. A change shows at once, waits while you are offline, and reaches everyone with the link when you are back.
      </p>
      <button type="button" className="main" disabled={starting} onClick={() => void start()}>
        Start a board
      </button>
      <p role="alert" className="problem">
        {problem}
      </p>
      <Footer />
    </main>
  );
}

const Footer = () => (
  <footer className="about">
    Made-up data only: anyone with a board&apos;s link can read and change it, and it is deleted a day after it was made. Built with{" "}
    <a href="https://github.com/Mathe-S/rowtide">Rowtide</a>.
  </footer>
);

function App() {
  const name = /^\/b\/([^/]+)$/.exec(location.pathname)?.[1];
  const [person, setPerson] = useState(shownPerson);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!name || person) return;
    visit().then(
      (session) => setPerson((shownPerson = session.person)),
      (error: Error) => setProblem(error.message),
    );
  }, [name, person]);
  if (!name) return <Welcome />;
  if (!person) return <main className="welcome">{problem ? <p role="alert">{problem}</p> : <p>Opening the board</p>}</main>;
  return (
    <SyncProvider person={person}>
      <Board name={name} person={person} />
    </SyncProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
