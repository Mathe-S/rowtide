// #region quickstart-worker
import { SyncObject, type ObjectEnv } from "../shared/sync-object";
import { route } from "../shared/worker";
import { notesDefinition, type schema } from "./definition";
// #endregion quickstart-worker

/** The notes example's Worker: the routes in ../shared/worker.ts and one Durable Object class per board. */

// #region quickstart-worker
type Env = ObjectEnv & { NOTES: DurableObjectNamespace };

export class NotesObject extends SyncObject<typeof schema, Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, notesDefinition);
  }
}

export default {
  fetch: (request, env) => route(request, env, { notes: (bindings) => bindings.NOTES }),
} satisfies ExportedHandler<Env>;
// #endregion quickstart-worker
