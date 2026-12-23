// #region paths
import { objectPath, sameOriginUrl, socketUrl, type HubApp } from "@rowtide/sync/browser";
// #endregion paths
import type { Caller } from "@rowtide/sync/drizzle";

/** Compiled for docs/auth-and-visibility.md. */

declare const rest: Omit<HubApp<Caller>, "socketUrl" | "snapshotUrl">;

// #region paths
const app: HubApp<Caller> = {
  socketUrl: (object, origin) => socketUrl(objectPath(object), origin),
  // A token goes only to this page's own origin.
  snapshotUrl: (path, origin) => sameOriginUrl(path, origin),
  // #hide
  ...rest,
  // #endhide
};
// #endregion paths

export { app };
