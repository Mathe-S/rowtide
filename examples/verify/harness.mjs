import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What the two examples' checks share: a local Worker, a proxy that can cut one person off, and a list of results. */

export const root = fileURLToPath(new URL("../", import.meta.url));

/** A port no one listens on now, from the system. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Each person's browser: `newContext()` launches the engine with a new
 * profile directory, as a person's own browser is, rather than a private
 * window, where WebKit refuses the private file system. Its blank first tab
 * is closed, so a context's pages are the ones a check opened.
 */
export function profiles(type) {
  const open = [];
  return {
    async newContext() {
      const dir = mkdtempSync(path.join(tmpdir(), "rowtide-profile-"));
      const context = await type.launchPersistentContext(dir);
      open.push({ context, dir });
      // The profile's first, blank page stays: on Linux, closing a profile's last page ends WebKit and Firefox.
      return context;
    },
    async close() {
      for (const { context, dir } of open.splice(0)) {
        await context.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Starts `wrangler dev` for an example on fresh storage; resolves once it answers. */
export async function startWorker(example, port) {
  const storage = mkdtempSync(path.join(tmpdir(), `rowtide-${example}-`));
  const child = spawn("pnpm", ["exec", "wrangler", "dev", "--config", `${example}/wrangler.jsonc`, "--port", String(port), "--persist-to", storage], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) throw new Error(`wrangler dev stopped:\n${log}`);
    try {
      if ((await fetch(origin)).ok) break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (attempt === 119) throw new Error(`wrangler dev didn't start:\n${log}`);
  }
  return {
    origin,
    log: () => log,
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
      rmSync(storage, { recursive: true, force: true });
    },
  };
}

/**
 * A proxy in front of the Worker for one person. `cut()` drops their sync
 * traffic (`/live/…`: the socket, snapshots and catch-up) and keeps the
 * page's files loading, so a reload still works; `restore()` lets it back.
 */
export async function startProxy(targetPort, port) {
  let blocked = false;
  const sockets = new Set();
  const live = (url) => (url ?? "").startsWith("/live/");
  const server = http.createServer((request, response) => {
    if (blocked && live(request.url)) return void request.socket.destroy();
    const upstream = http.request({ host: "127.0.0.1", port: targetPort, path: request.url, method: request.method, headers: request.headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  server.on("upgrade", (request, socket, head) => {
    if (blocked) return void socket.destroy();
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      const headers = Object.entries(request.headers).map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    const pair = { socket, upstream };
    sockets.add(pair);
    const end = () => {
      sockets.delete(pair);
      socket.destroy();
      upstream.destroy();
    };
    socket.on("close", end).on("error", end);
    upstream.on("close", end).on("error", end);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${port}`,
    cut() {
      blocked = true;
      for (const { socket, upstream } of sockets) {
        socket.destroy();
        upstream.destroy();
      }
    },
    restore() {
      blocked = false;
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function results(name) {
  const lines = [];
  let failed = 0;
  return {
    async check(label, run) {
      try {
        await run();
        lines.push(`  ✓ ${label}`);
        console.log(`  ✓ ${label}`);
      } catch (error) {
        failed++;
        const message = error instanceof Error ? error.message.split("\n").slice(0, 6).join("\n      ") : String(error);
        console.log(`  ✗ ${label}\n      ${message}`);
      }
    },
    done() {
      console.log(`${name}: ${lines.length} passed, ${failed} failed`);
      return failed === 0;
    },
  };
}

export function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Waits until `read()` answers something truthy, or throws with what it last saw. */
export async function until(read, message, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await read();
      if (last) return last;
    } catch (error) {
      last = error instanceof Error ? error.message : error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message} (last: ${JSON.stringify(last)})`);
}

export async function signIn(page, origin, user) {
  await page.goto(origin);
  await page.getByTestId("user").fill(user);
  await page.getByTestId("sign-in").click();
  await page.getByTestId("person").waitFor();
}

export const status = (page) =>
  page.getByTestId("status").evaluate((node) => ({
    phase: node.dataset.phase,
    pending: Number(node.dataset.pending),
    holding: node.dataset.holding === "yes",
    saved: node.dataset.saved === "yes",
  }));

/** Has the pages of a context note the names they start shared workers under, for `workerNames`. Before they load. */
export const noteWorkerNames = (context) =>
  context.addInitScript(() => {
    const Native = window.SharedWorker;
    if (!Native) return;
    window.workerNames = [];
    window.SharedWorker = class extends Native {
      constructor(url, options) {
        super(url, options);
        window.workerNames.push(options?.name ?? null);
      }
    };
  });

/** Its shared worker has the schema version in its name: the next version's pages then have a hub of their own, though the file is the same. */
export async function namedAfterSchema(page, app) {
  const names = await page.evaluate(() => window.workerNames ?? null);
  // No `SharedWorker` in this browser.
  if (names === null) return;
  expect(names.length === 1 && new RegExp(`^${app}-sync-[0-9]+\\.[0-9a-f]{8,}$`).test(names[0]), `the shared worker is named ${JSON.stringify(names)}`);
}

export const current = (page) => until(async () => (await status(page)).phase === "current", "the replica never became current");

/** Tells the page the network is back, so it doesn't wait out its retry delay. */
export const wake = (page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
