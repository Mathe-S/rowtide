import { serveHolder } from "../../shared/browser/holder";
import { appNames } from "../../shared/browser/names";
import { loaders } from "./device";

serveHolder(self, appNames("rowtide-workspace"), loaders);
