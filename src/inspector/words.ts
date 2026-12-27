import type { ReplicaPhase } from "../browser/index.js";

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
