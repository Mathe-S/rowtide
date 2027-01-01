import { env, runInDurableObject, SELF } from "cloudflare:test";
import { storageRefuses } from "@rowtide/sync/cloudflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOSE_TRY_LATER, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../../src/drizzle/index.ts";
import { kitDefinition } from "./kit-definition.mjs";
import { call, drain, inObject, label, lifeOf, objectOf, openSocket, TestSocket, tokenFor, value, versionOf } from "./support.mjs";

/**
 * An object whose storage refuses every statement, as Cloudflare's does past
 * the account's spending limit: messages on an open socket still arrive. The
 * failure says nothing of the write it met, so the write must not end by it.
 */

const OWNER = "owner1";
const REFUSED = "Exceeded the account's spending cap for Durable Objects.";
let made = 0;
let name;
let said;

beforeEach(() => {
  name = `refused-${++made}`;
  said = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => said.mockRestore());

/** Every statement fails for as long as `still(state, statement)`. */
const refuses = (still = () => true) =>
  inObject(name, (state) => {
    const { sql } = state.storage;
    const { exec } = sql;
    sql.exec = (statement, ...bindings) => {
      if (still(state, statement)) throw new Error(REFUSED);
      return exec.call(sql, statement, ...bindings);
    };
  }, "kit");
const works = () => inObject(name, (state) => void delete state.storage.sql.exec, "kit");
const ids = () => inObject(name, (state) => state.storage.sql.exec("SELECT id FROM items ORDER BY id").toArray().map(({ id }) => id), "kit");
const add = (id) => ({ t: "mut", id: `w-${id}`, method: "add", args: { id, title: "public" }, now: Date.now() });
const closing = (socket) => vi.waitFor(() => expect(socket.closed?.code).toBe(CLOSE_TRY_LATER));
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("a write on a socket", () => {
  it.each([
    ["everything is refused", () => () => true],
    ["only what writes is, as past a day's rows", () => (_state, statement) => /^\s*(insert|update|delete)/i.test(statement)],
    ["it works again in the same turn", () => ((left) => () => left-- > 0)(1)],
  ])("gets no answer when %s, and runs once when it comes again", async (_when, still) => {
    const socket = await openSocket(name, OWNER, "kit");
    await refuses(still());
    socket.send(add("a"));
    await closing(socket);
    expect(socket.messages).toEqual([]);
    expect(said.mock.calls.flat().join()).toContain(REFUSED);
    await works();
    expect(await ids()).toEqual([]);
    const next = await openSocket(name, OWNER, "kit");
    next.send(add("a"));
    next.send(add("a"));
    for (let answers = 0; answers < 2; answers++) expect(await next.next("mutResult", "w-a")).toMatchObject({ value: null });
    expect(await ids()).toEqual(["a"]);
    next.close();
  });

  it("isn't passed by those sent behind it, though the storage works again by then", async () => {
    const socket = await openSocket(name, OWNER, "kit");
    await refuses((state) => state.getWebSockets()[0].readyState === 1);
    for (const id of ["a", "b", "c"]) socket.send(add(id));
    await closing(socket);
    await pause();
    expect(socket.messages).toEqual([]);
    expect(await ids()).toEqual([]);
  });

  it("ends by what its method does, as before", async () => {
    const socket = await openSocket(name, OWNER, "kit");
    socket.send({ t: "mut", id: "w-broken", method: "broken", args: null, now: Date.now() });
    expect((await socket.next("error", "w-broken")).error).toEqual({ code: "internal" });
    // A full object: it reads, deletes and overwrites, so a write that needs room is refused.
    await inObject(name, ({ storage: { sql } }) => {
      const { exec } = sql;
      sql.exec = (statement, ...bindings) => {
        if (/insert into "items"/i.test(statement)) throw new Error("database or disk is full: SQLITE_FULL");
        return exec.call(sql, statement, ...bindings);
      };
    }, "kit");
    socket.send(add("a"));
    expect((await socket.next("error", "w-a")).error).toEqual({ code: "internal" });
    await works();
    expect(socket.closed).toBeNull();
    socket.close();
  });
});

describe("what else a device asks", () => {
  it("closes its socket too: an answer would say that the object can be asked", async () => {
    const socket = await openSocket(name, OWNER, "kit");
    await refuses();
    socket.send({ t: "sync", protocol: 2, schema: label("owner", kitDefinition), version: 1, n: 1, life: null });
    await closing(socket);
    expect(socket.messages).toEqual([]);
    await works();
  });

  it("closes the sockets that a commit can't be read for", async () => {
    const other = await openSocket(name, OWNER, "kit");
    other.send({ t: "sync", protocol: 2, schema: label("owner", kitDefinition), version: await versionOf(name, "kit"), n: 1, life: await lifeOf(name, "kit") });
    await drain(other);
    const writer = await openSocket(name, OWNER, "kit");
    // From the commit on.
    await inObject(name, ({ storage }) => {
      storage.transactionSync = (run) => {
        delete storage.transactionSync;
        const done = storage.transactionSync(run);
        storage.sql.exec = () => {
          throw new Error(REFUSED);
        };
        return done;
      };
    }, "kit");
    writer.send(add("a"));
    expect(await writer.next("mutResult", "w-a")).toMatchObject({ value: null });
    await closing(other);
    await works();
    expect(await ids()).toEqual(["a"]);
    writer.close();
  });
});

describe("a request", () => {
  it("hears that the object can't be had, not that the write never ran", async () => {
    await refuses();
    expect(await call(name, OWNER, "add", { id: "a", title: "public" }, "m1", "kit")).toEqual({ ok: false, error: { code: "unavailable" } });
    expect(await call(name, OWNER, "list", null, undefined, "kit")).toEqual({ ok: false, error: { code: "unavailable" } });
    await works();
    value(await call(name, OWNER, "add", { id: "a", title: "public" }, "m1", "kit"));
    expect(await ids()).toEqual(["a"]);
  });
});

describe("the Worker, when no object answers", () => {
  const KIT = { idFromName: (id) => id, get: () => ({ fetch: () => Promise.reject(new Error(REFUSED)) }) };
  const at = async (path, headers) => {
    const { default: worker } = await import("./worker.mjs");
    return worker.fetch(new Request(`https://rowtide.test/live/kit/${name}${path}`, { headers }), { ...env, KIT }, {});
  };

  it("opens the socket and closes it: a browser can't see why one didn't open", async () => {
    const response = await at("", { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${SOCKET_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}${await tokenFor(OWNER)}` });
    expect([response.status, response.headers.get("Sec-WebSocket-Protocol")]).toEqual([101, SOCKET_PROTOCOL]);
    const socket = new TestSocket(response.webSocket);
    await closing(socket);
    expect(socket.messages).toEqual([]);
    expect(said.mock.calls.flat().join()).toContain(REFUSED);
  });

  it("leaves a request without an answer: it may have run", async () => {
    await expect(at("/snapshot", { authorization: `Bearer ${await tokenFor(OWNER)}` })).rejects.toThrow(REFUSED);
  });
});

it("is asked with a write that changes nothing", async () => {
  await SELF.fetch(`https://rowtide.test/live/kit/${name}/snapshot`, { headers: { authorization: `Bearer ${await tokenFor(OWNER)}` } });
  await runInDurableObject(objectOf(name, "kit"), (_instance, { storage: { sql } }) => {
    const before = sql.exec("SELECT * FROM _sync_version").one();
    expect(storageRefuses(sql)).toBe(false);
    expect(sql.exec("SELECT * FROM _sync_version").one()).toEqual(before);
    sql.exec = () => {
      throw new Error(REFUSED);
    };
    expect(storageRefuses(sql)).toBe(true);
    delete sql.exec;
  });
});
