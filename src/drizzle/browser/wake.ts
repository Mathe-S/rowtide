/** Calls `listener` when the tab is looked at again, comes back from the browser's back-forward cache, or the network is back. */
export function onWake(listener: () => void): () => void {
  const visible = () => document.visibilityState === "visible" && listener();
  const shown = (event: PageTransitionEvent) => event.persisted && listener();
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pageshow", shown);
  window.addEventListener("online", listener);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("pageshow", shown);
    window.removeEventListener("online", listener);
  };
}
