import { readFileSync } from "node:fs";
import vm from "node:vm";
import { beforeEach, expect, it, vi } from "vitest";

/** What the starter's service worker keeps across deploys. That it opens a page offline is in the starter's own test. */

const code = readFileSync(new URL("../starter/service-worker.js", import.meta.url), "utf8");
const ORIGIN = "https://app.test";
const pageOf = (build) => new Response(`<script src="/assets/${build}.js"></script>`, { headers: { "content-type": "text/html" } });
const script = (build) => new Response(`run ${build}`, { headers: { "content-type": "text/javascript" } });

let stored; // The browser's caches: name → path → answer.
let served; // The build the server has now; null: no server.
beforeEach(() => {
  stored = new Map();
  served = "a";
});
const pathOf = (request) => new URL(typeof request === "string" ? request : request.url, ORIGIN).pathname;
const caches = {
  open: async (name) => {
    if (!stored.has(name)) stored.set(name, new Map());
    const files = stored.get(name);
    return { put: async (path, answer) => void files.set(path, answer), match: async (request) => files.get(pathOf(request))?.clone() };
  },
  keys: async () => [...stored.keys()],
  delete: async (name) => stored.delete(name),
  match: async (request) => [...stored.values()].map((files) => files.get(pathOf(request))?.clone()).find(Boolean),
};
/** Single-page routing: the page, also for a path that isn't there. */
const fetch = async (request) => {
  if (served === null) throw new TypeError("Failed to fetch");
  if (served instanceof Response) return served.clone();
  return pathOf(request) === `/assets/${served}.js` ? script(served) : pageOf(served);
};

/** The worker of a build, installed and started as a browser does. */
async function start(build, files = [`/assets/${build}.js`]) {
  const heard = {};
  const self = { location: { origin: ORIGIN }, addEventListener: (type, run) => (heard[type] = run), skipWaiting: async () => {}, clients: { claim: async () => {} } };
  vm.runInNewContext(`const FILES = ${JSON.stringify(files)};\n${code}`, { self, caches, fetch, URL, Response, setTimeout });
  const tell = (type) => new Promise((resolve, reject) => heard[type]({ waitUntil: (work) => work.then(resolve, reject) }));
  await tell("install");
  await tell("activate");
  return (path, { mode = "no-cors", method = "GET" } = {}) => {
    let answer = null;
    heard.fetch({ request: { url: new URL(path, ORIGIN).href, mode, method }, respondWith: (given) => (answer = given) });
    return answer;
  };
}
const open = async (ask, path = "/") => (await ask(path, { mode: "navigate" })).text();

it("shows the server's page while there is one, and the kept one without", async () => {
  const ask = await start("a");
  served = "b";
  expect(await open(ask, "/l/family")).toContain("b.js");
  for (served of [null, new Response("bad gateway", { status: 502 })]) {
    expect(await open(ask, "/l/family")).toContain("a.js");
    expect(await (await ask("/assets/a.js")).text()).toBe("run a");
  }
});

it("waits no longer than four seconds for a server that doesn't answer", async () => {
  const ask = await start("a");
  vi.useFakeTimers();
  try {
    served = new Response("late");
    served.clone = () => new Promise(() => {});
    const late = open(ask);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await late).toContain("a.js");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps nothing of a deploy that is only half there", async () => {
  await start("a");
  // The new worker file came, and the page and the files still from the old server: its page, status 200, for each.
  await expect(start("b")).rejects.toThrow("another build");
  // The page fits, and one of the files isn't there yet.
  served = "b";
  await expect(start("b", ["/assets/b.js", "/assets/sync-b.js"])).rejects.toThrow("another build");
  expect([...stored.keys()]).toEqual(["page /assets/a.js"]);
});

it("keeps the files of the build before, for a page that is still open", async () => {
  stored.set("someone else's", new Map());
  let ask;
  for (served of ["a", "b", "c"]) ask = await start(served);
  expect([...stored.keys()]).toEqual(["someone else's", "page /assets/b.js", "page /assets/c.js"]);
  expect(await (await ask("/assets/b.js")).text()).toBe("run b");
  // A build that comes back isn't thrown away with the older ones.
  served = "b";
  ask = await start("b");
  served = null;
  expect(await open(ask)).toContain("b.js");
});

it("leaves everything else to the network", async () => {
  const ask = await start("a");
  expect(ask("/live/notes/board/call", { method: "POST" })).toBeNull();
  expect(ask("/api/me")).toBeNull();
  expect(ask("https://elsewhere.test/assets/a.js")).toBeNull();
});
