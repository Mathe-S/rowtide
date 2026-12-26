import { serveSync } from "@rowtide/sync/drizzle/browser";

serveSync({ workspace: () => import("./workspace").then((module) => module.workspace) });
