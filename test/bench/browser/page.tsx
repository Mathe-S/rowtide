import { createClient } from "@rowtide/sync/drizzle/react";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { bench } from "./items";

const person = new URLSearchParams(location.search).get("person");
const { SyncProvider, useQuery, useReplica, useStatus, useWrite } = createClient(bench, {
  app: "rowtide-bench",
  getToken: async () => (await fetch("/api/login", { method: "POST", body: person })).text(),
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});

function List() {
  const replica = useReplica("list");
  const { value: list, from } = useQuery(replica, "first");
  const write = useWrite(replica);
  const { phase, waiting } = useStatus(replica);
  useEffect(() => void Object.assign(window, { replica: replica.handle, write }), [replica, write]);
  return (
    <ul data-from={from} data-phase={phase} data-waiting={waiting}>
      {list?.map(({ id, title, done }) => (
        <li key={id} id={id} data-done={done}>
          <button onClick={() => void write("tick", { id, done: !done })}>{title}</button>
        </li>
      ))}
    </ul>
  );
}

createRoot(document.getElementById("root")!).render(
  <SyncProvider person={person}>
    <List />
  </SyncProvider>,
);
