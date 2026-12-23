import type { DeviceSync } from "@rowtide/sync/browser";
import { createClient } from "@rowtide/sync/drizzle/react";
import { useEffect } from "react";
import { notes } from "../../notes/notes";

/** Compiled for docs/inspector.md. */

declare const sync: DeviceSync;
declare const options: Parameters<typeof createClient>[1];
const { useSync } = createClient(notes, options);

export async function open() {
  // #region open
  const { openInspector } = await import("@rowtide/sync/inspector");
  openInspector(sync);
  // #endregion open
}

// #region react
/** Ctrl, Shift and I open it. `useSync` is the client's (`createClient`), and null until sync has started. */
export function InspectorKey() {
  const sync = useSync();
  useEffect(() => {
    if (!sync) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.key.toLowerCase() !== "i") return;
      event.preventDefault();
      void import("@rowtide/sync/inspector").then(({ openInspector }) => openInspector(sync));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sync]);
  return null;
}
// #endregion react
