# Test your application

What is worth proving is between people: that one sees what another did, that it
works without a network, and that no one gets what they may not see. That takes a real
browser, your Worker under `wrangler dev`, and two people. An application made with
`rowtide init` has such a test in `test/two-people.mjs`, and the code here is from it.

It uses [Playwright](https://playwright.dev), and `connectionTo` of
`@rowtide/sync/testing`, which runs in Node:

```sh
npm install --save-dev playwright && npx playwright install chromium
```

## Two people

Each has a browser context of their own, so storage of their own, and a connection to
the server that the test can cut:

<!-- excerpt: starter/test/two-people.mjs#person -->
```js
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
```

Wait until the replica is `current` before you test anything else. The example's page
puts `useStatus(replica)` in an attribute for that.

## Offline

**Playwright's `context.setOffline(true)` isn't enough.** The connection is in a shared
worker, and a socket that is open there stays open: the page says that it is offline,
and sync goes on. A test that adds a row "offline" and finds it on the other side later
passes without ever having been offline. So cut the connection as well, and check that the
write waits:

<!-- excerpt: starter/test/two-people.mjs#offline -->
```js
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
```

- `setOffline(false)` comes last: with it the page hears that the network is back, and
  sync tries at once. Without that it may wait half a minute.
- `cut("sync")` cuts only `/live/…`. The page itself still loads, so you can test a
  reload with sync out of reach. After `cut()` it opens only
  with [a service worker](./setup.md#open-the-page-without-a-network), once
  `navigator.serviceWorker.ready` has answered.

## What someone received

A page that doesn't show a secret may still have been sent it. `received()` has all that
the server sent this person: headers, answers and socket messages. The page's own network
events don't show those of its shared worker.

<!-- excerpt: starter/test/two-people.mjs#received -->
```js
// All that the server sent Bo: his socket is in a shared worker, where the page's network events don't reach.
// Once your roles see different rows, look here for a word that this person must never get.
assert.ok(bo.connection.received().includes("milk"));
```

Use a word that is nowhere else, such as `SECRET-7f3a`, and look for it in the traffic of
someone who may see it too. If it isn't there either, the test proves nothing.

## What the server refuses

A button that isn't there proves nothing about the server. Ask it, over
[the call route](./kit.md#a-call-of-your-own):

<!-- excerpt: starter/test/two-people.mjs#refused -->
```js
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
```

## What trips a test

- **A checkbox or an input that shows a row** changes when the replica does, some
  milliseconds after the click. Playwright's `check()` expects it at once and fails: use
  `click()`, then wait for the state.
- **Text you type in a field that shows a row** can be replaced when the row changes. Test
  with two people typing, not only one.
- **Start the server on storage of its own** (`wrangler dev --persist-to <new folder>`), or
  the last run's rows are in this one.
- **Rebuild the page first.** `wrangler dev` serves what `vite build` made.
- **Two people in Playwright's WebKit on macOS share one private file system,** also
  in contexts or profiles of their own, for pages of one origin. Two people there delete
  each other's replicas, and writes that waited seem lost. Give the second another engine.
- **A method alone** needs no browser: call it with a token as above.
