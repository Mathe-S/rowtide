import { createClient } from "@rowtide/sync/drizzle/react";
import type { Column } from "./parts";
import { lastPerson, visit } from "./visit";

export type Card = { id: string; title: string; column: Column; author: string; priority: number };

/** The person the page shows. */
export const shown = { person: lastPerson() };

// The board's description, and Drizzle with it, loads after the page is up.
export const { SyncProvider, useQuery, useReplica, useStatus, useSync, useWrite } = createClient(() => import("./board").then((module) => module.board), {
  app: "rowtide-demo",
  async getToken() {
    const { person, token } = await visit();
    // The cookie is gone, so this browser is another visitor now.
    if (person !== shown.person) return location.reload(), null;
    return token;
  },
  workers: {
    shared: (name) => new SharedWorker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
    sqlite: (name) => new Worker(new URL("./sync.ts", import.meta.url), { type: "module", name }),
  },
});
