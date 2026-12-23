import type { ObjectDefinition } from "@rowtide/sync/drizzle";
import { syncObject } from "@rowtide/sync/drizzle/cloudflare";

/** The types of the kit's object. Compiled by `pnpm check`, never run. */

declare const definition: ObjectDefinition;
type Env = { LIMITS: { get(key: string): Promise<string | null> } };
const verify = () => null;

// What may be given: one that returns, one that throws, and none.
syncObject<{}, {}, Env>(definition, { verify, guard() {} });
syncObject<{}, {}, Env>(definition, { verify, guard: () => { throw new Error("no"); } });
// @ts-expect-error a transaction can't wait for a guard
syncObject<{}, {}, Env>(definition, { verify, async guard(_ctx, _write, env) { await env.LIMITS.get("a"); } });

export class Host extends syncObject<{}, {}, Env>(definition, { verify }) {
  counted(): number {
    return this.write(() => 1);
  }
  nothing() {
    this.write((db) => void db);
  }
  late() {
    // @ts-expect-error nor for a write of the server's own
    return this.write(async (db) => void (await this.env.LIMITS.get("a"), db));
  }
}
