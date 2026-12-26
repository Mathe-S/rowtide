import { env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import worker, { idOf, nameFor, roleOfId, team } from "../../examples/excerpts/worker/existing-app";
import { SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../../src/drizzle/index.ts";
import { label, objectOf, TestSocket, tokenFor, versionOf } from "./support.mjs";

/** What docs/existing-app.md tells an application to do with the rows and the roles it has. */

let made = 0;
const run = (sql, ...values) => env.DB.prepare(sql).bind(...values).run();
const join = (name, userId, role) => run("INSERT INTO memberships (user_id, team_id, role) VALUES (?, ?, ?)", userId, name, role);
const reach = (name, action, init) => worker.fetch(new Request(`https://app.test/live/team/${name}${action}`, init), env);
/** A call as anyone with a token can make it. */
const ask = async (name, user, method, args) => {
  const response = await reach(name, "/call", { method: "POST", headers: { authorization: `Bearer ${await tokenFor(user)}` }, body: JSON.stringify({ method, args, mutationId: crypto.randomUUID() }) });
  return response.ok ? (await response.json()).value : response.status;
};
const titles = async (name, user) => (await ask(name, user, "list")).map(({ title }) => title);
const open = async (name, user, version) => {
  const socket = new TestSocket((await reach(name, "", { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${await tokenFor(user)}` } })).webSocket);
  socket.send({ t: "sync", protocol: 1, schema: label("member", team), version });
  return socket;
};
async function teamWith(...tasks) {
  const name = `team-${++made}`;
  for (const [id, title, note = null] of tasks) await run("INSERT INTO tasks (id, team_id, title, done, lead_note, created_at) VALUES (?, ?, ?, 0, ?, 1)", `${name}-${id}`, name, title, note);
  return name;
}

beforeAll(async () => {
  await env.DB.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, team_id TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL, lead_note TEXT, created_at INTEGER NOT NULL)");
  await env.DB.exec("CREATE TABLE memberships (user_id TEXT NOT NULL, team_id TEXT NOT NULL, role TEXT NOT NULL)");
});

it("moves the rows of a team once, whoever comes first and however many at once", async () => {
  const [name, other] = [await teamWith(["a", "Paint", "secret"], ["b", "Mow"]), await teamWith(["c", "Not yours"])];
  for (const who of ["ann", "bob", "cyd"]) await join(name, who, "member");
  await join(other, "dee", "member");
  expect(await Promise.all(["ann", "bob", "cyd"].map((who) => titles(name, who)))).toEqual(Array(3).fill(["Paint", "Mow"]));
  // What changes in D1 later isn't taken, and nothing comes twice.
  await run("UPDATE tasks SET title = 'Old' WHERE team_id = ?", name);
  expect(await titles(name, "ann")).toEqual(["Paint", "Mow"]);
  expect(await titles(other, "dee")).toEqual(["Not yours"]);
});

it("keeps the note from a member", async () => {
  const name = await teamWith(["a", "Paint", "secret"]);
  await join(name, "ann", "lead");
  await join(name, "bob", "member");
  expect((await ask(name, "ann", "list"))[0].leadNote).toBe("secret");
  expect(JSON.stringify(await ask(name, "bob", "list"))).not.toContain("secret");
  expect(await ask(name, "bob", "note", { id: `${name}-a`, text: "mine" })).toBe(403);
  expect(await ask(name, "ann", "note", { id: `${name}-a` })).toBeNull();
  expect((await ask(name, "ann", "list"))[0].leadNote).toBeNull();
});

it("lets in only who the application says, as it says it now", async () => {
  const name = await teamWith(["a", "Paint", "secret"]);
  expect(await ask(name, "eve", "list")).toBe(403);
  expect(await objectOf(name, "team").hasMoved()).toBe(false);
  await join(name, "bob", "member");
  await ask(name, "bob", "list");

  const socket = await open(name, "bob", await versionOf(name, "team"));
  await socket.next("delta");
  await objectOf(name, "team").setRole("bob", "lead");
  expect(await socket.next("snapshot")).toMatchObject({ schema: label("lead", team) });
  socket.send({ t: "sync", protocol: 1, schema: label("lead", team), version: await versionOf(name, "team") });
  await socket.next("delta");
  await objectOf(name, "team").setRole("bob", null);
  expect(await socket.next("error")).toMatchObject({ error: { code: "forbidden" } });
  socket.close();

  // Removed while the page was closed: the device hears of it when it comes back, and deletes its rows.
  await run("DELETE FROM memberships WHERE user_id = 'bob'");
  const later = await open(name, "bob", 1);
  expect(await later.next("error")).toMatchObject({ error: { code: "forbidden" } });
  later.close();
  expect(await ask(name, "bob", "list")).toBe(403);
});

it("tells people of one name apart by their team and role", async () => {
  const [lead, member, other] = [
    { userId: "mo", team: "red", role: "lead" },
    { userId: "mo", team: "red", role: "member" },
    { userId: 'mo","lead', team: "blue", role: "member" },
  ].map(idOf);
  expect([lead, member, other].map((id) => roleOfId(id, "red"))).toEqual(["lead", "member", null]);
  expect(roleOfId(other, "blue")).toBe("member");
  // Such an ID goes through a token, and each has a role of its own in the object.
  const name = await teamWith(["a", "Paint", "secret"]);
  for (const [id, role] of [[lead, "lead"], [member, "member"]]) await join(name, id, role);
  expect((await ask(name, lead, "list"))[0].leadNote).toBe("secret");
  expect(JSON.stringify(await ask(name, member, "list"))).not.toContain("secret");
});

it("names an object for any text", async () => {
  const [red, blue] = [await nameFor("Red Crew / 1"), await nameFor("Blå hold")];
  expect(red).toMatch(/^[0-9a-f]{64}$/);
  expect(blue).not.toBe(red);
  expect(await nameFor("Red Crew / 1")).toBe(red);
});
