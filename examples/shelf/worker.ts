import { Refusal } from "@rowtide/sync/drizzle";
import { syncObject, syncWorker } from "@rowtide/sync/drizzle/cloudflare";
import { eq } from "drizzle-orm";
import { login, verify, type SignInEnv } from "../sign-in/server";
import { items, shelf } from "./shelf";

type Env = SignInEnv & { SHELF: DurableObjectNamespace };

export const ShelfObject = syncObject(shelf, {
  verify,
  // Only the server has this rule: the page shows the amount at once, and the refusal undoes it.
  guard({ db }, { method, args }) {
    if (method !== "addAmount") return;
    const { id, by } = args as { id: string; by: number };
    if (by > 0 && (db.select().from(items).where(eq(items.id, id)).get()?.amount ?? 0) >= 5) throw new Refusal("invalid_args", "There is room for 5 of a thing.");
  },
});

export default syncWorker<Env>({ shelf: "SHELF" }, { verify, fetch: login });
