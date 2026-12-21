import { serveHub } from "../../shared/browser/hub";
import { appNames } from "../../shared/browser/names";

serveHub(self, appNames("rowtide-workspace"));
