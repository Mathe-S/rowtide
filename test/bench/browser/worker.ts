import { syncObject, syncWorker } from "@rowtide/sync/drizzle/cloudflare";
import { login, verify, type SignInEnv } from "../sign-in/server";
import { bench } from "./items";

type Env = SignInEnv & { BENCH: DurableObjectNamespace };

export const BenchObject = syncObject(bench, { verify });

export default syncWorker<Env>({ bench: "BENCH" }, { verify, fetch: login });
