// Makes the site's pages of words from the guides, so each is written once:
//
//   node site/pages.mjs
//
// site/check.mjs fails when a page isn't what its guide says now.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(repository + file, "utf8");

export const PAGES = [
  { file: "benchmarks.html", guide: "docs/benchmarks.md", title: "Rowtide benchmarks", description: "What Rowtide costs in a real browser, how to measure it yourself, and what happens to writes when the connection is cut hundreds of times." },
  { file: "comparison.html", guide: "docs/comparison.md", title: "Rowtide compared with Zero, Electric, PowerSync and LiveStore", description: "What each sync engine needs, keeps and allows, from its own documentation, and when to take another one than Rowtide." },
];

const escaped = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Where a guide's link leads from the site: to the site's own page of that guide, or to GitHub. */
function address(link, guide) {
  if (/^https?:/.test(link)) return link;
  if (link.startsWith("#")) return link;
  const file = new URL(link, "file:///" + guide).pathname.slice(1);
  const page = PAGES.find((one) => one.guide === file);
  return page ? "/" + page.file.replace(".html", "") : "https://github.com/Mathe-S/rowtide/blob/main/" + file;
}

const inline = (text, guide) =>
  text.split(/(`[^`]+`)/).map((part) => (part.startsWith("`") ? `<code>${escaped(part.slice(1, -1))}</code>` : escaped(part))).join("")
    .replace(/\[((?:[^[\]]|<code>.*?<\/code>)+)\]\(([^)\s]+)\)/g, (_all, words, link) => `<a href="${address(link, guide)}">${words}</a>`)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

/** What these guides use of Markdown, and nothing more: anything else fails. */
export function render(guide) {
  const html = [];
  for (const block of read(guide).trim().split(/\n\n+(?![^`]*```\n)/)) {
    const lines = block.split("\n");
    const joined = lines.join(" ");
    if (/^#{1,2} /.test(block)) html.push(block.startsWith("## ") ? `<h2>${inline(block.slice(3), guide)}</h2>` : `<h1>${inline(block.slice(2), guide)}</h1>`);
    else if (block.startsWith("```")) html.push(`<pre tabindex="0" role="region" aria-label="Command"><code>${escaped(lines.slice(1, -1).join("\n"))}</code></pre>`);
    else if (block.startsWith("|")) {
      const rows = lines.map((line) => line.slice(1, -1).split(" | ").map((cell) => inline(cell.trim().replace(/^\| ?/, ""), guide)));
      const [head, , ...body] = rows;
      const named = head.some(Boolean);
      const row = (cells) => `<tr>${cells.map((cell, at) => (at ? `<td>${cell}</td>` : `<th scope="row">${cell.replace(/<\/?strong>/g, "")}</th>`)).join("")}</tr>`;
      html.push(`<div class="scroll${head.length > 4 ? " wide" : ""}" tabindex="0" role="region" aria-label="Table"><table>${named ? `<thead><tr>${head.map((cell) => (cell ? `<th scope="col">${cell}</th>` : "<td></td>")).join("")}</tr></thead>` : ""}<tbody>${body.map(row).join("")}</tbody></table></div>`);
    } else if (block.startsWith("- ")) html.push(`<ul>${block.slice(2).split("\n- ").map((item) => `<li>${inline(item.replace(/\n\s*/g, " "), guide)}</li>`).join("")}</ul>`);
    else if (/^[A-Za-z*"`[]/.test(block)) html.push(`<p>${inline(joined, guide)}</p>`);
    else throw new Error(`${guide}: this isn't Markdown that the site knows: ${block.slice(0, 80)}`);
  }
  return html.join("\n");
}

export function page({ file, guide, title, description }) {
  const home = read("site/public/index.html");
  const part = (tag) => new RegExp(`<${tag}>.*?</${tag}>`, "s").exec(home)[0];
  const url = "https://rowtide.dev/" + file.replace(".html", "");
  return `<!doctype html>
<!-- Made from ${guide} by site/pages.mjs. Change the guide. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${url}">
<meta name="theme-color" content="#121413">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Rowtide">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="https://rowtide.dev/share.jpg">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/style.css">
</head>
<body class="guide">
<a class="skip" href="#main">Skip to content</a>
${part("header")}
<main id="main" tabindex="-1">
<article class="wrap">
${render(guide)}
</article>
</main>
${part("footer")}
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) for (const one of PAGES) writeFileSync(`${repository}site/public/${one.file}`, page(one));
