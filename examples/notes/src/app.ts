// #region quickstart-app
import { appNames } from "../../shared/browser/names";
import type { SyncApp } from "../../shared/browser/react";
import { createSession } from "../../shared/browser/session";
import { loaders } from "./device";

/** The notes example in a browser: its names, its two worker files and its device code. */
export const names = appNames("rowtide-notes");

export const app: SyncApp<"notes"> = {
  names,
  loaders,
  session: createSession(names),
  // Named here, as `new URL(…, import.meta.url)`, so the bundler emits each worker as its own file.
  workers: {
    // With the schema versions in its name, pages of two versions never share a hub.
    shared: (schemas) => new SharedWorker(new URL("./shared-worker.ts", import.meta.url), { type: "module", name: `${names.sharedWorker}-${schemas}` }),
    sqlite: () => new Worker(new URL("./sqlite-worker.ts", import.meta.url), { type: "module", name: names.sqliteWorker }),
  },
};
// #endregion quickstart-app
