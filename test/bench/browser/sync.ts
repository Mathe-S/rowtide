import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ bench: () => import("./items").then((module) => module.bench) });
