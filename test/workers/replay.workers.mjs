import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { pruneChanges } from "@rowtide/sync/cloudflare";
import { afterEach, expect, inject, it, vi } from "vitest";
import { call, drain, lifeOf, objectOf, openSocket, tokenFor } from "./support.mjs";

/**
 * What the simulation's object was asked and what it answered (test/simulation),
 * put to the examples' object in workerd: real SQLite, real sockets that
 * hibernate, real sleep. Each message must be the same, but for the clock.
 */

const KIND = "simulated";
/** Each object names its life anew. */
const lifeless = (text) => text.replace(/"life":"\w+"/g, '"life":"its own"');
/** Versions count from the time an object was made: 13 digits, then from 0. */
const plainer = (text, base) => lifeless(text).replace(/\b\d{13}\b/g, (at) => `v${Number(at) - base}`);

function comparable(text, base, name) {
  const message = JSON.parse(plainer(text, base).replace(/v(-?\d+)(?=[,}\]])/g, '"v$1"').replaceAll(`/live/${KIND}/${name}/`, "/live/cards/home/"));
  if (message.t === "authOk") return { t: "authOk" };
  // SQLite's own refusals have no code of their own in the examples.
  if (message.t === "error" && message.id) return { t: "error", id: message.id };
  return message;
}

/** The first version of a trace or an object: its first commit's, less one. */
const versionOf = (stub) => runInDurableObject(stub, (_, state) => state.storage.sql.exec("SELECT v FROM _sync_version").one().v);

async function replay({ seed, steps }) {
  const name = `trace-${seed}`;
  const stub = objectOf(name, KIND);
  const sockets = new Map();
  // Before anything is asked of it.
  const base = (await runInDurableObject(stub, () => undefined), await versionOf(stub));
  const life = await lifeOf(name, KIND);
  const simulated = steps.find((step) => step.version)?.version;
  const theirs = (text) => comparable(text, simulated, "home");
  const ours = (text) => comparable(text, base, name);
  const expected = new Map();
  let asked = 0;
  for (const step of steps) {
    const where = `seed ${seed}, step ${asked++}: ${JSON.stringify({ ...step, sent: undefined, answer: undefined }).slice(0, 300)}`;
    for (const [socket, text] of step.sent) expected.get(socket).push(theirs(text));
    switch (step.do) {
      case "commit":
        await call(name, step.person, step.method, step.args, step.id, KIND);
        break;
      case "open": {
        const socket = await openSocket(name, step.person, KIND);
        sockets.set(step.socket, { socket, person: step.person });
        expected.set(step.socket, []);
        break;
      }
      case "receive": {
        const { socket, person } = sockets.get(step.socket);
        const message = JSON.parse(step.data);
        // One that had run out on the way there is no good here either.
        const refused = step.sent.some(([, text]) => JSON.parse(text).error?.code === "unauthenticated");
        if (message.t === "auth") message.token = refused ? "run out" : await tokenFor(person);
        if (message.t === "mut") message.now = Date.now();
        if (message.life) message.life = life;
        if (message.t === "sync" && message.version !== null) message.version += base - simulated;
        socket.send(message);
        break;
      }
      case "gone": {
        const { socket } = sockets.get(step.socket);
        expect(socket.messages.map((message) => ours(JSON.stringify(message))), where).toEqual(expected.get(step.socket));
        socket.close();
        sockets.delete(step.socket);
        break;
      }
      case "sleep":
        // One already asleep can't be put to sleep.
        await runInDurableObject(stub, () => undefined);
        await evictDurableObject(stub);
        break;
      case "prune":
        await runInDurableObject(stub, (_, state) => void pruneChanges(state.storage, Date.now() + 60_000, 0, 3));
        break;
      case "snapshot":
        expect(ours((await stub.snapshot(await tokenFor(step.person), name)).body), where).toEqual(theirs(step.answer));
        break;
      case "catch-up": {
        const body = JSON.parse(step.body);
        if (body.life) body.life = life;
        if (body.version !== null) body.version += base - simulated;
        expect(ours((await stub.catchUp(await tokenFor(step.person), name, JSON.stringify(body), `/live/${KIND}/${name}`)).body), where).toEqual(theirs(step.answer));
        break;
      }
    }
    // Until it has answered: the next step may go another way in.
    for (const socket of new Set(step.sent.map(([of]) => of).concat(step.do === "receive" ? step.socket : []))) {
      const { socket: open } = sockets.get(socket);
      const want = expected.get(socket).length;
      for (let turn = 0; open.messages.length < want && turn < 400; turn++) await new Promise((resolve) => setTimeout(resolve, turn < 20 ? 0 : 5));
      if (open.messages.length !== want || step.sent.length === 0) expect(open.messages.map((message) => ours(JSON.stringify(message))), where).toEqual(expected.get(socket));
    }
  }
  for (const [tag, { socket }] of sockets) {
    const before = socket.messages.length;
    const rest = await drain(socket);
    expect(rest.length, `seed ${seed}: ${tag} got more than was sent`).toBe(before);
    expect(rest.map((message) => ours(JSON.stringify(message))), `seed ${seed}: ${tag}`).toEqual(expected.get(tag));
    socket.close();
  }
  return asked;
}

afterEach(() => vi.restoreAllMocks());

it("answers as the simulated object does", async () => {
  // The devices' writes break foreign keys on purpose, and the object logs each.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const traces = JSON.parse(inject("traces"));
  let steps = 0;
  for (const trace of traces) steps += await replay(trace);
  expect(steps).toBeGreaterThan(traces.length * 20);
}, 600_000);
