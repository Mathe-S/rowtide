import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether the links between the repository's Markdown files lead somewhere:
 * `node scripts/links.mjs`, a part of `pnpm check`. A link to a heading needs
 * that heading. The guides are in the package too, where a reader has no
 * search to fall back on.
 */

const root = fileURLToPath(new URL("../", import.meta.url));

/** A heading's name in an address, as GitHub makes it. */
const slug = (heading) =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

/** The text without its code blocks, whose lines may look like headings or links. */
const prose = (text) => text.replace(/^( *)(```+)[\s\S]*?^\1\2$/gm, "");

export function headings(text) {
  const seen = new Map();
  return new Set(
    [...prose(text).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => {
      const name = slug(heading);
      const before = seen.get(name) ?? 0;
      seen.set(name, before + 1);
      return before ? `${name}-${before}` : name;
    }),
  );
}

/** The links of `text`, the file at `from`, that lead nowhere. */
export function brokenLinks(from, text, read) {
  return [...prose(text).replace(/`[^`\n]*`/g, "").matchAll(/\]\((?!https?:|mailto:)([^)\s]+)\)/g)].flatMap(([, link]) => {
    const [file, heading] = link.split("#");
    const to = file ? path.posix.join(path.posix.dirname(from), decodeURIComponent(file)) : from;
    const found = to === from ? text : read(to);
    if (found === null) return [`${from}: ${link} leads to no file`];
    return heading && to.endsWith(".md") && !headings(found).has(heading) ? [`${from}: ${link} leads to no heading`] : [];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (file) => {
    const full = path.join(root, file);
    if (!existsSync(full)) return null;
    return statSync(full).isDirectory() ? "" : readFileSync(full, "utf8");
  };
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.md"], { cwd: root, encoding: "utf8" }).split("\n").filter((file) => file && read(file) !== null);
  const broken = files.flatMap((file) => brokenLinks(file, read(file), read));
  for (const link of broken) console.error(link);
  if (broken.length) process.exit(1);
}
