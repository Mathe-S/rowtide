import { describe, expect, it } from "vitest";
import { hubFixture } from "../support/transport/fixture.mjs";
import { PERSON, until } from "../support/transport/test-hub.mjs";

// The application's own traffic on a link's socket (`HubApp.channels`):
// the hub opens a channel for a tab that has the object open, routes what
// it sends and hears by tab and channel, and closes a tab's channels when
// the tab goes. The channels here are the test application's stand-in
// (test/support/transport/app.mjs), which prefixes each channel's IDs.

const f = hubFixture();

/** A tab's channel as a little client: `ask` sends a call, `heard` keeps what came back. */
async function channel(on) {
  const heard = [];
  const socket = await on.liveSocket({ message: (data) => heard.push(JSON.parse(data)), close: () => undefined });
  if (!socket) throw new Error("not carried");
  return {
    heard,
    subscribe: (id) => socket.send(JSON.stringify({ t: "sub", id, method: "cards.count", args: {} })),
    unsubscribe: (id) => socket.send(JSON.stringify({ t: "unsub", id })),
    send: (data) => socket.send(data),
  };
}
const serverSubscriptions = () => [...f.board.connections].flatMap((connection) => [...(connection.subscriptions ?? [])]);
const counts = (client) => client.heard.filter((message) => message.t === "result").map((message) => message.value);

describe("an application's channels on the hub's socket", () => {
  it("keeps two tabs' subscriptions apart though their clients chose the same IDs", async () => {
    const first = f.tab();
    const second = f.tab();
    f.hold(first);
    first.open();
    second.open();
    const one = await channel(first);
    const two = await channel(second);
    one.subscribe("s1");
    two.subscribe("s1");
    await until(() => expect([counts(one), counts(two)]).toEqual([[2], [2]]));
    expect(serverSubscriptions()).toHaveLength(2);
    two.unsubscribe("s1");
    await until(() => expect(serverSubscriptions()).toHaveLength(1));
    f.board.commit({ upsert: [["c", PERSON, "cat", 0]] });
    await until(() => expect(counts(one).at(-1)).toBe(3));
    expect(counts(two)).toEqual([2]);
    expect(f.board.sockets).toBe(1);
  });

  it("sends what a closed tab's channels still had open", async () => {
    const holding = f.tab();
    const leaving = f.tab();
    f.hold(holding);
    holding.open();
    leaving.open();
    const client = await channel(leaving);
    client.subscribe("s1");
    await until(() => expect(counts(client)).toEqual([2]));
    expect(serverSubscriptions()).toHaveLength(1);
    leaving.send({ t: "bye" });
    await until(() => expect(serverSubscriptions()).toEqual([]));
  });

  it("refuses a channel to an object the tab hasn't opened, or before it said hello as the session's person", async () => {
    await f.ready();
    const other = f.tab();
    expect(await other.liveSocket({ message: () => undefined, close: () => undefined })).toBeNull();
    expect(f.board.sockets).toBe(1);
  });

});
