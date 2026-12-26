import { Refusal } from "@rowtide/sync/drizzle";
import { syncObject, syncWorker } from "@rowtide/sync/drizzle/cloudflare";
import { login, verify, type SignInEnv } from "../sign-in/server";
import { notes } from "./notes";

type Env = SignInEnv & { NOTES: DurableObjectNamespace };

export const NotesObject = syncObject(notes, {
  verify,
  // Only the server has this rule: the replica shows the note at once, and the refusal undoes it.
  guard(_ctx, { args }) {
    if (/\bspam\b/i.test(JSON.stringify(args))) throw new Refusal("invalid_args", "The board doesn't take that word.");
  },
});

export default syncWorker<Env>({ notes: "NOTES" }, { verify, fetch: login });
