import { syncObject, syncWorker } from "@rowtide/sync/drizzle/cloudflare";
import { login, verify, type SignInEnv } from "../sign-in/server";
import { workspace } from "./workspace";

type Env = SignInEnv & { WORKSPACE: DurableObjectNamespace };

export const WorkspaceObject = syncObject(workspace, { verify });

export default syncWorker<Env>({ workspace: "WORKSPACE" }, { verify, fetch: login });
