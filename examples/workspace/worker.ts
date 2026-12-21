import { SyncObject, type ObjectEnv } from "../shared/sync-object";
import { route } from "../shared/worker";
import { workspaceDefinition, type schema } from "./definition";

/** The workspace example's Worker: the routes in ../shared/worker.ts and one Durable Object class per workspace. */

type Env = ObjectEnv & { WORKSPACE: DurableObjectNamespace };

export class WorkspaceObject extends SyncObject<typeof schema, Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, workspaceDefinition);
  }
}

export default {
  fetch: (request, env) => route(request, env, { workspace: (bindings) => bindings.WORKSPACE }),
} satisfies ExportedHandler<Env>;
