import { serveSync } from "@rowtide/sync/drizzle/browser";
import { readToken } from "./kit-token";

/** Compiled for docs/kit.md: the worker file. */

export function twoKinds() {
  // #region several
  serveSync({
    notes: () => import("../../notes/notes").then((module) => module.notes),
    workspace: () => import("../../workspace/workspace").then((module) => module.workspace),
  });
  // #endregion several
}

export function withReadToken() {
  // #region read-token
  serveSync({ notes: () => import("../../notes/notes").then((module) => module.notes) }, { readToken });
  // #endregion read-token
}
