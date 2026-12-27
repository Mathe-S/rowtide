import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./public/", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".txt": "text/plain" };

/** Serves public/ on a free port, with the content security policy Cloudflare will send. */
export async function serve() {
  const policy = /Content-Security-Policy: (.+)/.exec(await readFile(path.join(root, "_headers"), "utf8"))[1];
  const server = createServer(async (request, response) => {
    const name = new URL(request.url, "http://site").pathname;
    // As Cloudflare does, a page is at its name without `.html`.
    const file = path.join(root, name === "/" ? "index.html" : path.extname(name) ? path.normalize(name) : path.normalize(name) + ".html");
    const headers = { "content-security-policy": policy, "content-type": types[path.extname(file)] ?? "application/octet-stream" };
    const body = file.startsWith(root) ? await readFile(file).catch(() => null) : null;
    if (body) response.writeHead(200, headers).end(body);
    else {
      response.writeHead(404, { ...headers, "content-type": types[".html"] }).end(await readFile(path.join(root, "404.html")));
    }
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}
