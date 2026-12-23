import { npmVersion } from "drizzle-orm/version";
import type { Db, Schema, SyncRules } from "../index.js";
import { ruleTexts } from "../index.js";

type Kept = { by: string; schema: string; revision: string | null; texts: Record<string, string> };

const KEY = "rule_texts";
/** What wrote the texts: another Drizzle, or another way to write them, words the same rules differently. */
const BY = `drizzle ${npmVersion}, 1`;

/**
 * Notices a rule that changed while `rulesRevision` didn't: devices would
 * keep the rows they may no longer hold until those rows are next written.
 * It compares the rules' SQL with what the object last ran under this schema
 * and revision, and answers what to tell the developer, or null when all is
 * well. A change it found stays found at every start until there is another
 * revision, or the rule is back as it was.
 *
 * Call it after `reconcileTriggers`, which makes the table it keeps them in.
 */
export function rulesProblem<S extends Schema>(storage: DurableObjectStorage, db: Db<S>, rules: Pick<SyncRules<S>, "tables" | "revision">, schema: string): string | null {
  const { sql } = storage;
  if (!rules.tables.size) return null;
  const now: Kept = { by: BY, schema, revision: rules.revision ?? null, texts: ruleTexts(db, rules) };
  sql.exec("CREATE TABLE IF NOT EXISTS _sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
  const row = sql.exec<{ value: string }>("SELECT value FROM _sync_meta WHERE key = ?", KEY).toArray()[0];
  const text = JSON.stringify(now);
  if (row?.value === text) return null;
  const last = row ? (JSON.parse(row.value) as Kept) : null;
  // Another schema version replaces every replica, and another revision has each reconcile.
  if (last && last.by === now.by && last.schema === now.schema && last.revision === now.revision) {
    const changed = [...new Set([...Object.keys(last.texts), ...Object.keys(now.texts)])].filter((name) => last.texts[name] !== now.texts[name]);
    if (changed.length)
      return `The rule of ${changed.join(", ")} changed, but rulesRevision is still ${now.revision === null ? "not set" : JSON.stringify(now.revision)}. Devices would keep rows they may no longer see: give the object another rulesRevision (any text).`;
  }
  sql.exec("INSERT INTO _sync_meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value", KEY, text);
  return null;
}
