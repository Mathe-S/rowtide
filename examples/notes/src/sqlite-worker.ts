// #region quickstart-sqlite-worker
import { serveHolder } from "../../shared/browser/holder";
import { appNames } from "../../shared/browser/names";
import { loaders } from "./device";

serveHolder(self, appNames("rowtide-notes"), loaders);
// #endregion quickstart-sqlite-worker
