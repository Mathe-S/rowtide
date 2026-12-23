import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ notes: () => import("./notes").then((module) => module.notes) });
