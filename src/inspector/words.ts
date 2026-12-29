import type { ReplicaPhase, TabWrites, WriteEnding } from "../browser/index.js";

/** How the panel says things. */

export const PHASES: { [phase in ReplicaPhase]: { says: string; tone: "good" | "busy" | "bad" } } = {
  waiting: { says: "Waiting for a tab to hold it", tone: "busy" },
  connecting: { says: "Connecting", tone: "busy" },
  "catching-up": { says: "Catching up", tone: "busy" },
  current: { says: "Current", tone: "good" },
  retrying: { says: "Trying to reconnect", tone: "bad" },
  stalled: { says: "Stalled: the server answers", tone: "bad" },
  forbidden: { says: "Stopped: no access", tone: "bad" },
  "schema-mismatch": { says: "Stopped: another schema on the server", tone: "bad" },
  "too-large": { says: "Stopped: a message is too large", tone: "bad" },
  reload: { says: "Stopped: this page's code is too old", tone: "bad" },
  "signed-out": { says: "Stopped: signed out", tone: "bad" },
};

/** Why a query's answer came from the server. */
export const REASONS: { [reason: string]: string } = {
  "not-ready": "the replica isn't ready",
  "not-held": "a part isn't here yet",
  unavailable: "the replica isn't answering",
  unruled: "it reads a table this role isn't sent",
  unscoped: "it reads a part it didn't name",
  history: "it reads a table with history",
  "no-method": "the page's code has no such method, or only the server answers it",
};

/** How a write ended: `of` one write, and where they are `counted`. */
const ENDINGS: { [ending in WriteEnding]: { of: string; counted: string } } = {
  confirmed: { of: "went through", counted: "went through" },
  refused: { of: "refused by the server", counted: "refused" },
  "refused-here": { of: "refused on this device", counted: "refused" },
  expired: { of: "too old to send", counted: "too old to send" },
  unknown: { of: "unknown whether it ran", counted: "unknown" },
  cancelled: { of: "taken back by the person", counted: "taken back" },
};
/** Refusals with these codes come from the server, or from this device for a write that never left it. */
const NOT_RUN: { [code: string]: string } = {
  unauthenticated: "not run: no one was signed in",
  unavailable: "not run: the server wasn't available",
  too_old_schema: "not sent: made with older code",
  too_large: "not run: too large",
};
export const endedAs = (ending: WriteEnding, code?: string): string => (ending === "refused" && NOT_RUN[code ?? ""]) || ENDINGS[ending].of;

/** How many of a tab's writes ended each way. */
export function tally({ counts }: TabWrites): string {
  const says = new Map([["went through", 0], ["refused", 0]]);
  for (const [ending, { counted }] of Object.entries(ENDINGS)) {
    const more = counts[ending as WriteEnding] ?? 0;
    if (more) says.set(counted, (says.get(counted) ?? 0) + more);
  }
  return [...says].map(([counted, many]) => `${count(many)} ${counted}`).join(", ");
}

export const count = (value: number | null | undefined): string => (value === null || value === undefined ? "unknown" : value.toLocaleString("en"));
export const plural = (value: number, one: string, many = `${one}s`): string => `${count(value)} ${value === 1 ? one : many}`;

export function size(bytes: number | undefined): string {
  if (bytes === undefined) return "unknown";
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function took(ms: number): string {
  return ms < 10 ? `${ms.toFixed(1)} ms` : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  return seconds < 3600 ? `${Math.round(seconds / 60)} min ago` : `${Math.round(seconds / 3600)} h ago`;
}

const LONGEST = 120;
/** A value of a row or an argument, short enough for a cell. */
export function value(given: unknown): string {
  const text = typeof given === "string" ? given : given instanceof Uint8Array ? `${given.length} bytes` : typeof given === "bigint" ? String(given) : (JSON.stringify(given) ?? "undefined");
  return text.length > LONGEST ? `${text.slice(0, LONGEST)}…` : text;
}
