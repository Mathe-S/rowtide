import * as oldBrowser from "rowtide-0.2/browser";
import * as oldCloudflare from "rowtide-0.2/cloudflare";
import * as oldCore from "rowtide-0.2/core";
import table from "../../docs/migrating-to-0.3.md?raw";

/**
 * The release before this one (0.2.0-beta.2) as it was published, under
 * today's names, so that one test can run both builds. The names come from
 * the table in docs/migrating-to-0.3.md.
 */
const renamed = [...table.matchAll(/^\| `([\w.]+)` \| `([\w.]+)` \| [\w, ]+ \|$/gm)].map(([, before, after]) => [before.split("."), after.split(".")]);

function underNewNames(entry) {
  const names = { ...entry };
  for (const [[before, member], [after, newMember]] of renamed) {
    if (!(before in entry)) continue;
    if (member === undefined) names[after] = entry[before];
    else if (member in (entry[before].prototype ?? {})) entry[before].prototype[newMember] = entry[before].prototype[member];
  }
  return names;
}

export const browser = underNewNames(oldBrowser);
export const cloudflare = underNewNames(oldCloudflare);
export const core = underNewNames(oldCore);
