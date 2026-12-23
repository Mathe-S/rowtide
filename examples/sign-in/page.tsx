import { useState, type FormEvent, type ReactNode } from "react";

/** The page's half of the examples' sign-in (server.ts): this browser remembers a name, and asks for tokens under it. */

const person = (): string | null => localStorage.getItem("person");

export async function getToken(): Promise<string | null> {
  const name = person();
  if (!name) return null;
  const response = await fetch("/api/login", { method: "POST", body: name });
  if (response.ok) return response.text();
  throw new Error(`Signing in answered ${response.status}`);
}

type Props = {
  title: string;
  Sync(props: { person: string | null; children?: ReactNode }): ReactNode;
  /** Takes the person's rows off the device; false when they would rather stay. */
  signOut(options: { confirm(waiting: number): boolean }): Promise<boolean>;
  children: ReactNode | ((person: string) => ReactNode);
};

/** The page around an example: a form for a name, then the example for that person. */
export function SignedIn({ title, Sync, signOut, children }: Props) {
  const [name, setName] = useState(person);
  const [problem, setProblem] = useState("");
  const enter = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const user = String(new FormData(event.currentTarget).get("user")).trim().toLowerCase();
    localStorage.setItem("person", user);
    try {
      await getToken();
      setName(user);
    } catch {
      localStorage.removeItem("person");
      setProblem("Use 2 to 31 letters, digits or dashes, starting with a letter.");
    }
  };
  const leave = async () => {
    if (!(await signOut({ confirm: (waiting) => window.confirm(`${waiting === 1 ? "1 change isn't" : `${waiting} changes aren't`} saved on the server yet. Sign out and lose them?`) }))) return;
    localStorage.removeItem("person");
    setName(null);
  };
  return (
    <main>
      <header>
        <h1>{title}</h1>
        {name ? (
          <p className="who">
            Signed in as <strong data-testid="person">{name}</strong>{" "}
            <button type="button" className="quiet" data-testid="sign-out" onClick={() => void leave()}>
              Sign out
            </button>
          </p>
        ) : null}
      </header>
      {name ? null : (
        <form className="card" onSubmit={(event) => void enter(event)}>
          <label htmlFor="user">Your name</label>
          <p className="hint">A demo sign-in: any name of 2 letters or more works, and each is its own person.</p>
          <div className="row">
            <input id="user" name="user" data-testid="user" autoComplete="off" autoFocus />
            <button type="submit" data-testid="sign-in">
              Sign in
            </button>
          </div>
          <p role="alert">{problem}</p>
        </form>
      )}
      <Sync person={name}>{name === null ? null : typeof children === "function" ? children(name) : children}</Sync>
    </main>
  );
}
