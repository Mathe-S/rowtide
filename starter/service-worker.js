// Opens the page without a network: Rowtide keeps the rows, and this keeps the page's own files.
// offline-page.ts puts the list of this build's files, FILES, above and writes it all as /sw.js.
const CACHE = `page ${FILES.join(" ")}`;

self.addEventListener("install", (event) => event.waitUntil(keep().then(() => self.skipWaiting())));

async function keep() {
  const [page, ...files] = await Promise.all(["/", ...FILES].map((path) => fetch(path, { cache: "no-cache" })));
  // In the middle of a deploy the server may still have another build. It answers with that build's page, also
  // for a file it doesn't have. Kept together they would never open, so keep nothing: the browser tries again.
  const named = (await page.clone().text()).match(/\/assets\/[^"']+/g) ?? [];
  const whole = page.ok && named.every((name) => FILES.includes(name)) && files.every((file) => file.ok && !file.headers.get("content-type")?.startsWith("text/html"));
  if (!whole) throw new Error("The server has another build");
  const cache = await caches.open(CACHE);
  await Promise.all([cache.put("/", page), ...files.map((file, index) => cache.put(FILES[index], file))]);
}

// The build before this one stays too: a page of it may still be open, and load a part of itself only now.
self.addEventListener("activate", (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((names) => names.filter((name) => name.startsWith("page ") && name !== CACHE))
      .then((others) => Promise.all(others.slice(0, -1).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  ),
);

self.addEventListener("fetch", (event) => {
  const { origin, pathname } = new URL(event.request.url);
  if (origin !== self.location.origin || event.request.method !== "GET") return;
  if (event.request.mode === "navigate") event.respondWith(open(event.request));
  // A built file has a hash of its contents in its name, so one that is kept is right.
  else if (pathname.startsWith("/assets/")) event.respondWith(caches.match(event.request, { ignoreVary: true }).then((kept) => kept ?? fetch(event.request)));
});

/** The server's page, so that a new build is there at once. The kept one when no server answers within four seconds. */
async function open(request) {
  const asked = fetch(request).catch(() => null);
  const answer = await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 4_000, null))]);
  if (answer && answer.status < 500) return answer;
  return (await (await caches.open(CACHE)).match("/")) ?? (await asked) ?? Response.error();
}
