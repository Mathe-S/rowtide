import type { Json, ScopeRef } from "./protocol.js";

/**
 * Scopes: named parts of an object's rows. A table that a scope names is
 * sent *in parts*: a device holds only those of its rows that one of the
 * device's scopes admits, and that its person's role may see. A table no
 * scope names is held whole, as before.
 */

/** A part of the object's rows, for a query's or an instant write's `needs` and for `useScope`. */
export const scope = (name: string, args: Json = null): ScopeRef => ({ scope: name, args });

/** One scope, as the application wrote it. */
export type ScopeInput<Part> = {
  /**
   * Whether these are arguments of this scope. They come from a device, so
   * check them as a method's. They may name something the person may not
   * see: the role's rule still decides which rows they get.
   */
  args(args: Json): boolean;
  /**
   * The condition for each table sent in this part, by the table's key in the
   * schema. It asks nothing but its arguments and the rows: never the clock,
   * nor who is asking.
   */
  tables: { readonly [table: string]: Part | undefined };
};

/** A compiled scope: its check, and the SQL names of its tables. */
export type CompiledScope = { readonly name: string; readonly args: (args: Json) => boolean; readonly tables: ReadonlySet<string> };

/** The scope a key names. */
export function scopeOf(key: string): ScopeRef {
  const [name, args] = JSON.parse(key) as [string, Json];
  return { scope: name, args };
}

/** Whether the object gives this part: it has the scope, and these are arguments of it. */
export function isScope(scopes: ReadonlyMap<string, Pick<CompiledScope, "args">> | undefined, { scope: name, args }: ScopeRef): boolean {
  try {
    return scopes?.get(name)?.args(args) === true;
  } catch {
    return false;
  }
}
