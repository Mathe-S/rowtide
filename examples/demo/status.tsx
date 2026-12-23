import type { SyncStatus } from "@rowtide/sync/drizzle/react";

const PHASES: Partial<Record<SyncStatus["phase"], string>> = {
  waiting: "Opening your copy",
  connecting: "Connecting",
  "catching-up": "Catching up",
  current: "Up to date",
  retrying: "Trying to reach the server",
  stalled: "Reading from the server",
};

/** Where this browser's copy of the board stands. */
export function Status({ status, offline, inspect }: { status: SyncStatus; offline: boolean; inspect(): void }) {
  const waiting = status.waiting === 1 ? "1 change waits here" : `${status.waiting} changes wait here`;
  return (
    <p className="status" role="status" data-testid="status" data-status={JSON.stringify(status)}>
      <span className={`dot ${offline ? "offline" : status.phase}`} aria-hidden="true" />
      {offline || PHASES[status.phase] ? (
        <strong>{offline ? "Offline" : PHASES[status.phase]}</strong>
      ) : (
        <button type="button" onClick={() => location.reload()}>
          Reload for the demo&apos;s new version
        </button>
      )}
      <span>
        {offline ? (status.waiting ? `${waiting} until you are back.` : "Everything still works, on the copy in this browser.") : status.waiting ? `${waiting} for the server.` : "Everything is saved on the server."}{" "}
        <small>{status.holding ? "This tab keeps the copy for all your tabs." : "Another tab of yours keeps the copy."}</small>
        {status.saved ? "" : " This browser can't save it, so it goes when you close the tab."}
      </span>
      <button type="button" onClick={inspect}>
        Look inside
      </button>
    </p>
  );
}
