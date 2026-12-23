import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ shelf: () => import("./shelf").then((module) => module.shelf) });
