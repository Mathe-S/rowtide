import { serveSync } from "@rowtide/sync/drizzle/browser";
import { networkSwitch } from "./network";

serveSync({ board: () => import("./board").then((module) => module.board) }, { network: networkSwitch() });
