import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * One digest for the code a tarball or a directory ships: every file under
 * `dist/`, by path and content. The tarball's own digest changes with the
 * version in its manifest; this one changes only when the built code does,
 * so a release can be matched to the tarball that was reviewed.
 *
 * `node scripts/dist-digest.mjs <tarball | directory holding dist/> [expected]`
 */

function files(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full, base) : [path.relative(base, full).split(path.sep).join("/")];
  });
}

/** The digest of `dir/dist`, and how many files it covers. */
export function distDigest(dir) {
  const dist = path.join(dir, "dist");
  const names = files(dist).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(
      `${name}\0${createHash("sha256")
        .update(readFileSync(path.join(dist, name)))
        .digest("hex")}\n`,
    );
  }
  return { digest: hash.digest("hex"), count: names.length };
}

/** The same for a packed tarball, whose files sit under `package/`. */
export function tarballDistDigest(tarball) {
  const out = mkdtempSync(path.join(tmpdir(), "rowtide-digest-"));
  try {
    execFileSync("tar", ["-xzf", tarball, "-C", out]);
    return distDigest(path.join(out, "package"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, expected] = process.argv.slice(2);
  if (!target) throw new Error("Give a tarball or a directory that holds dist/");
  const { digest, count } = statSync(target).isDirectory() ? distDigest(target) : tarballDistDigest(target);
  console.log(`dist sha256 ${digest}  (${count} files)  ${path.basename(target)}`);
  if (expected && expected !== digest) {
    console.error(`Expected ${expected}`);
    process.exit(1);
  }
}
