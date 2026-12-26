import { describe, expect, it } from "vitest";
import { hubFixture } from "../support/transport/fixture.mjs";
import { PERSON, until } from "../support/transport/test-hub.mjs";

// A replica saved by an earlier visit catches up over HTTP while its socket
// opens: the hub's `fetch` asks the object's `/catch-up` with the replica's
// `sync`, and the socket's own sync goes from where that got to.

const f = hubFixture();
const stepsOf = (on) => on.messages.filter((message) => message.t === "step").map((message) => message.step);

/** Keeps the rows of a delta's first table but `id`. */
function leaveOut(delta, id) {
  const table = delta.tables[0];
  const keep = table.upsert.ids.map((each, index) => [each, index]).filter(([each]) => each !== id);
  table.upsert = { columns: table.upsert.columns, ids: keep.map(([each]) => each), rows: keep.map(([, index]) => table.upsert.rows[index]) };
}

/**
 * A replica saved by an earlier visit, two commits since, then a new hub (a
 * new page load) whose sockets wait for `openSockets()`: the catch-up
 * request runs while they do.
 */
async function returning(fetch = f.server.fetch, app) {
  const before = await f.ready();
  f.hub.close();
  f.disk.files.release();
  f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
  f.board.commit({ upsert: [["d", PERSON, "cow", 0]] });
  let openSockets = () => {};
  const gate = new Promise((resolve) => {
    openSockets = resolve;
  });
  f.restart({
    openSocket: async (url, protocols, handlers) => {
      await gate;
      return f.server.openSocket(url, protocols, handlers);
    },
    fetch,
    app,
  });
  const on = f.tab();
  f.hold(on);
  on.open();
  return { before, on, openSockets };
}

describe("a returning replica's catch-up over HTTP", () => {
  it("isn't asked for by a first visit, whose replica has no version to catch up from", async () => {
    // The socket opens after the replica, as over a network: that is when a returning replica asks.
    let openSockets = () => {};
    const gate = new Promise((resolve) => (openSockets = resolve));
    const openSocket = async (...args) => {
      await gate;
      return f.server.openSocket(...args);
    };
    f.restart({ fetch: f.server.fetch, openSocket });
    const on = f.tab();
    f.hold(on);
    on.open();
    await until(() => expect(stepsOf(on)).toContain("replica-opened"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.server.catchUpRequests).toEqual([]);
    openSockets();
    await f.current(on);
    expect(stepsOf(on)).not.toContain("catch-up-asked");
  });

  it("goes to the address the host names", async () => {
    const asked = [];
    const app = { catchUpUrl: (object, origin) => `${origin}/live/${object.kind}/${object.name}/catch-up?from=here` };
    const { on } = await returning(async (input, init) => {
      asked.push(String(input));
      return f.server.fetch(input, init);
    }, app);
    await f.current(on);
    expect(asked.filter((url) => url.includes("catch-up"))).toEqual([expect.stringMatching(/\/live\/board\/home\/catch-up\?from=here$/)]);
  });

  it("isn't sent when the host names no address", async () => {
    const { on, openSockets } = await returning(f.server.fetch, { catchUpUrl: () => null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.server.catchUpRequests).toEqual([]);
    openSockets();
    await f.current(on);
  });

  it("is current before its socket opens, the socket's sync goes from where it got to, and no snapshot step is shown", async () => {
    const { before: earlier, on, openSockets } = await returning();
    // A whole snapshot's download is a step a loading screen shows; a returning replica never takes it.
    expect(stepsOf(earlier)).toContain("snapshot");
    await f.current(on);
    expect(f.board.catchUps).toBe(1);
    expect(f.server.openSockets(f.board)).toHaveLength(0);
    expect((await on.inspect()).tables.cards).toBe(4);
    const before = f.syncs().length;
    openSockets();
    await until(() => expect(f.syncs()).toHaveLength(before + 1));
    // From the replica's saved version, which trails the shown one by a delta.
    expect(f.syncs().at(-1)).toMatchObject({ t: "sync", schema: f.board.label, version: 1 });
    // Still current: the socket brought nothing new.
    expect(on.status()).toEqual({ phase: "current", version: f.board.version });
    f.board.commit({ remove: ["a"] });
    await f.current(on, f.board.version);
    expect(f.board.snapshots).toBe(1);
    await until(() => expect(stepsOf(on)).toContain("answer"));
    expect(stepsOf(on)).not.toContain("snapshot");
  });

  it("leaves the catch-up to the socket when the request fails or names a snapshot", async () => {
    for (const answer of [
      new Response("down", { status: 503 }),
      Response.json([{ t: "snapshot", path: "/live/board/home/snapshot", schema: "x" }]),
      Response.json({ error: { code: "not_found" } }, { status: 404 }),
    ]) {
      f.server.catchUpAnswers.push(answer);
      const { on, openSockets } = await returning();
      await until(() => expect(f.server.catchUpAnswers).toHaveLength(0));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(on.status()?.phase).not.toBe("current");
      openSockets();
      await f.current(on);
      expect((await on.inspect()).tables.cards).toBe(4);
      f.hub.close();
      f.disk.files.release();
    }
  });

  it("asks for the rows a visible list over HTTP names only on the socket, after its sync", async () => {
    // The request's answer leaves row "c" out of its delta and lists it as visible, as after a dependency changed.
    const fetch = async (input, init) => {
      const answer = await f.server.fetch(input, init);
      if (!String(input).endsWith("/catch-up")) return answer;
      const messages = await answer.json();
      leaveOut(messages[0], "c");
      const to = messages[0].to;
      return Response.json([...messages, { t: "visible", version: to, table: "cards", rows: [...f.board.cards.keys()].map((id) => [id, to]) }]);
    };
    const { on, openSockets } = await returning(fetch);
    await f.current(on);
    expect((await on.inspect()).tables.cards).toBe(3);
    const mark = f.board.received.length;
    openSockets();
    await until(async () => expect((await on.inspect()).tables.cards).toBe(4));
    // On the socket, nothing before its sync, which the object would refuse as a bad message.
    const sent = f.board.received.slice(mark).map(({ message }) => message.t);
    expect(sent).toContain("sync");
    const rows = sent.indexOf("rows");
    expect(rows === -1 || rows > sent.indexOf("sync")).toBe(true);
    expect(on.status()?.phase).toBe("current");
  });

  it("sends nothing on a socket that opened during the request before its sync", async () => {
    let answered = () => {};
    const late = new Promise((resolve) => {
      answered = resolve;
    });
    let requested = false;
    const fetch = async (input, init) => {
      const answer = await f.server.fetch(input, init);
      if (!String(input).endsWith("/catch-up")) return answer;
      requested = true;
      await late;
      // A row the saved replica never had, which the delta leaves out (as after a dependency changed).
      f.board.cards.set("z", ["z", PERSON, "zebra", 0]);
      const messages = await answer.json();
      const to = messages[0].to;
      leaveOut(messages[0], "z");
      // A visible list naming a row the replica lacks, so the replica asks for rows.
      return Response.json([...messages, { t: "visible", version: to, table: "cards", rows: [...f.board.cards.keys()].map((id) => [id, to]) }]);
    };
    const { on, openSockets } = await returning(fetch);
    await until(() => expect(requested).toBe(true));
    const mark = f.board.received.length;
    openSockets();
    await until(() => expect(f.server.openSockets(f.board)).toHaveLength(1));
    await until(() => expect(f.board.received.slice(mark).some(({ message }) => message.t === "auth")).toBe(true));
    answered();
    await f.current(on);
    await until(async () => expect((await on.inspect()).tables.cards).toBe(5));
    const sent = f.board.received.slice(mark).map(({ message }) => message.t);
    const rows = sent.indexOf("rows");
    expect(rows === -1 || rows > sent.indexOf("sync")).toBe(true);
    expect(sent).toContain("sync");
  });
});
