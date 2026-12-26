import { useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { shown, SyncProvider } from "./client";
import { ColumnIcon, Mark } from "./icons";
import { COLUMNS } from "./parts";
import { CardFace, Project, TITLES } from "./project";
import { startBoard, visit } from "./visit";

/** The demo's two pages: one that starts a board, and the board (project.tsx). */

const PICTURED = [
  ["Book the hall", "todo", 1, "visitor-000026"],
  ["Ask Otto about the lights", "todo", 3, "visitor-000049"],
  ["Print the programme", "todo", 0, "visitor-000026"],
  ["Order chairs", "doing", 2, "visitor-000049"],
  ["Paint the backdrop", "doing", 3, "visitor-00000a"],
  ["Choose a date", "done", 2, "visitor-00000a"],
] as const;

/** A board as it looks in use. */
const Picture = () => (
  <div className="picture" aria-hidden="true">
    {COLUMNS.map((column) => (
      <section key={column}>
        <h2>
          <ColumnIcon column={column} />
          {TITLES[column]}
        </h2>
        {PICTURED.filter((card) => card[1] === column).map(([title, column, priority, author]) => (
          <div key={title} className="card">
            <CardFace card={{ title, column, priority, author }} person={null} />
          </div>
        ))}
      </section>
    ))}
  </div>
);

function Welcome({ children }: { children?: ReactNode }) {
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
      <header>
        <a href="https://rowtide.dev">
          <Mark /> Rowtide
        </a>
      </header>
      <div className="lead">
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
        <p className="about">
          Made-up data only: anyone with a board&apos;s link can read and change it, and it is deleted a day after it was made. <a href="https://github.com/Mathe-S/rowtide/tree/next/examples/demo">How it is built</a>
        </p>
      </div>
      <Picture />
    </main>
  );
}

function App() {
  const name = /^\/b\/([^/]+)$/.exec(location.pathname)?.[1];
  const [person, setPerson] = useState(shown.person);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!name || person) return;
    visit().then(
      (session) => setPerson((shown.person = session.person)),
      (error: Error) => setProblem(error.message),
    );
  }, [name, person]);
  if (!name) return <Welcome />;
  if (!person)
    return (
      <main className="project">
        <p className="opening" role={problem ? "alert" : undefined}>
          {problem || "Opening the board"}
        </p>
      </main>
    );
  return (
    <SyncProvider person={person}>
      <Project
        name={name}
        person={person}
        ended={
          <Welcome>
            <p role="status">This board has ended, or its link isn&apos;t complete. A board lives for a day.</p>
          </Welcome>
        }
      />
    </SyncProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
