import { objectSpec, rowsOf } from "@rowtide/sync/drizzle";
import { appNames, hubApp, startSync, tokenSource } from "@rowtide/sync/drizzle/browser";
import { replicaTables } from "@rowtide/sync/tanstack-db";
import { createCollection } from "@tanstack/vue-db";
import { items, places, shelf } from "./shelf";

/** Yours: a token for the person signed in, or null when no one is. The other examples' sign-in, without React. */
async function getToken(): Promise<string | null> {
  const person = localStorage.getItem("person");
  if (!person) return null;
  const response = await fetch("/api/login", { method: "POST", body: person });
  if (response.ok) return response.text();
  throw new Error(`Signing in answered ${response.status}`);
}

// #region start
/** Sync for one person, their replica of the shelf, and its tables as collections. No framework is in this file. */
export function openShelf(person: string) {
  const names = appNames("rowtide-shelf"); // The application's name in the browser. Never change it.
  const tokens = tokenSource(getToken);
  const sync = startSync(
    names,
    {
      shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
      sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    },
    { person, viewAs: false, getToken: ({ forceRefresh }) => tokens.get({ force: forceRefresh }) },
    hubApp(names),
  );
  const handle = sync.open(objectSpec(shelf, "home"));

  const tables = replicaTables(handle);
  return {
    sync,
    handle,
    places: createCollection(tables.collection({ table: rowsOf(places), getKey: (place) => place.id })),
    items: createCollection(tables.collection({ table: rowsOf(items), getKey: (item) => item.id })),
  };
}
// #endregion start
