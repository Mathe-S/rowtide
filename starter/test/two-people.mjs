import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectionTo } from "@rowtide/sync/testing";
import { chromium } from "playwright";

// Two people in a real browser, against `wrangler dev` on storage of its own.

// Before the server, which would go on running if there were no browser to start.
const browser = await chromium.launch();

const port = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const server = `http://localhost:${port}`;
const storage = mkdtempSync(path.join(tmpdir(), "two-people-"));
const wrangler = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", String(port), "--persist-to", storage], { stdio: ["ignore", "pipe", "pipe"] });
let log = "";
for (const stream of [wrangler.stdout, wrangler.stderr]) stream.on("data", (chunk) => (log += chunk));

async function until(check, what, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) if (await check()) return;
  throw new Error(`${what}\n${log.slice(-2000)}`);
}

const connections = [];

// #region person
/** A person with a browser of their own, over a connection that can be cut. */
async function person(name) {
  const connection = await connectionTo(server);
  connections.push(connection);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(connection.origin);
  await page.getByTestId("user").fill(name);
  await page.getByTestId("sign-in").click();
  const status = async () => JSON.parse(await page.getByTestId("status").getAttribute("data-status"));
  await until(async () => (await status()).phase === "current", `${name} never became current`);
  return { page, status, connection, context };
}
// #endregion person

const add = async ({ page }, body) => {
  await page.getByLabel("New note").fill(body);
  await page.getByRole("button", { name: "Add" }).click();
};
const note = ({ page }, body) => page.locator(`[data-note="${body}"]`);

try {
  await until(() => fetch(server).then((response) => response.ok, () => false), "wrangler dev didn't start");
  const [ada, bo] = [await person("ada"), await person("bo")];

  await add(ada, "milk");
  await note(bo, "milk").waitFor();
  await add(bo, "tea");
  await note(ada, "tea").waitFor();
  await ada.page.evaluate(() => navigator.serviceWorker.ready); // The page's files are on her device.
  console.log("✓ each sees the other's note without a reload");

  // #region offline
  // Both: the switch alone leaves the shared worker's open socket as it was, and sync goes on.
  await ada.context.setOffline(true);
  ada.connection.cut();
  await add(ada, "written offline");
  await note(ada, "written offline").waitFor();
  assert.equal((await ada.status()).waiting, 1); // That she was offline at all.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(await note(bo, "written offline").count(), 0);

  // The page itself, and what she wrote, are there after a reload too.
  await ada.page.reload();
  await note(ada, "written offline").waitFor();

  ada.connection.restore();
  await ada.context.setOffline(false);
  await note(bo, "written offline").waitFor();
  await until(async () => (await ada.status()).waiting === 0, "the write never settled");
  // #endregion offline
  console.log("✓ a note written offline shows at once, stays after a reload, and is sent on coming back");

  // #region refused
  // What the server refuses, asked of the server: a page that hides a button proves nothing.
  const token = await (await fetch(`${server}/api/login`, { method: "POST", body: "bo" })).text();
  const remove = (id) =>
    fetch(`${server}/live/notes/board/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: "remove", args: { id }, mutationId: crypto.randomUUID() }),
    });
  const list = await (
    await fetch(`${server}/live/notes/board/call`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ method: "list" }) })
  ).json();
  const idOf = (body) => list.value.find((row) => row.body === body).id;
  assert.equal((await remove(idOf("milk"))).status, 403); // Ada's.
  assert.equal((await remove(idOf("tea"))).status, 200); // Bo's own.
  // #endregion refused
  await note(ada, "tea").waitFor({ state: "detached" });
  console.log("✓ the server lets only its author remove a note");

  // #region received
  // All that the server sent Bo: his socket is in a shared worker, where the page's network events don't reach.
  // Once your roles see different rows, look here for a word that this person must never get.
  assert.ok(bo.connection.received().includes("milk"));
  // #endregion received
  console.log("✓ what Bo received can be searched");
} finally {
  await browser.close();
  for (const connection of connections) await connection.close();
  wrangler.kill();
  await new Promise((resolve) => (wrangler.exitCode === null ? wrangler.once("exit", resolve) : resolve()));
  rmSync(storage, { recursive: true, force: true });
}
