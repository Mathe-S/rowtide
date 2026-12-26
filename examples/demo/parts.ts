/** What the page and the model both need, without Drizzle, which the page loads later. */

export const COLUMNS = ["todo", "doing", "done"] as const;
export type Column = (typeof COLUMNS)[number];
export const MAX_CARDS = 40;
export const MAX_TITLE = 60;
/** 0 for none, then 1 for the most urgent. */
export const PRIORITIES = ["No priority", "Urgent", "High", "Medium", "Low"] as const;

/**
 * A place between two others, as text that sorts there: letters, never
 * ending in "a", so there is always room before one. Moving a card then
 * writes that card alone. `""` is before the first, `null` after the last.
 */
export function between(before: string, after: string | null): string {
  let place = "";
  for (let at = 0; ; at++) {
    const low = at < before.length ? before.charCodeAt(at) - 97 : 0;
    const high = after === null ? 26 : at < after.length ? after.charCodeAt(at) - 97 : 26;
    const middle = Math.floor((low + high) / 2);
    if (middle > low) return place + String.fromCharCode(97 + middle);
    place += String.fromCharCode(97 + low);
    // Below `after` from here on: only `before` still counts.
    if (low < high) after = null;
  }
}
