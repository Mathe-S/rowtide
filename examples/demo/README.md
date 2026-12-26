# The demo

A project board anyone can start, share by link and use offline. It is the
kit ([docs/kit.md](../../docs/kit.md)) with the limits a page open to
everyone needs. It runs at [demo.rowtide.dev](https://demo.rowtide.dev).

- [board.ts](./board.ts): the tables, rules and methods. Everyone with a
  board's link is a member. A card moves "before that card", and the server
  finds its place when the write gets there, so two people who move cards at
  once end with the same order.
- [worker.ts](./worker.ts): the Durable Objects, the limits, and visitors
  known by a cookie.
- [filter.ts](./filter.ts): what a title may not say. Only the server has
  it, so a refused card shows for a moment and is then undone.
- [network.ts](./network.ts): the "Go offline" button. It cuts the hub's
  connection, for all tabs of the browser.
- [project.tsx](./project.tsx): the board's page, with its keys, undo and
  what each write came to. [drag.ts](./drag.ts) carries cards,
  [menu.tsx](./menu.tsx) is the menu, both without a library. "Look inside", or
  the key `I`, loads [the inspector](../../docs/inspector.md).
- [client.ts](./client.ts), [page.tsx](./page.tsx), [sync.ts](./sync.ts),
  [visit.ts](./visit.ts), and [parts.ts](./parts.ts), which the page and the
  server share.

Press `?` on a board for its keys. The typeface is Geist, under the
[Open Font License](./public/fonts/OFL.txt).

## Run it

With Rowtide's tarball in `examples/`, as [the examples](../README.md)
need it:

```sh
pnpm install
pnpm dev:demo
```

## What it can cost

| Limit                                    | Value  | Where                          |
| ---------------------------------------- | ------ | ------------------------------ |
| Boards a day, for the whole demo         | 300    | `BOARDS_PER_DAY`, `Ledger`     |
| Boards a minute from one address         | 5      | `NEW_BOARDS`                   |
| Requests a minute from one address       | 120    | `REQUESTS`                     |
| A board's life                           | 1 day  | its name, and the object's alarm |
| Changes to a board                       | 500    | `MAX_WRITES`                   |
| Requests and messages to a board         | 2,000  | `MAX_ASKED`                    |
| Cards and connections of a board         | 40, 20 | `MAX_CARDS`, `MAX_CONNECTIONS` |

A change writes at most 8 rows, and a refused one at most 2 ([the
test](../../test/workers/demo.workers.mjs)). Counting a request or a message
writes one more, each time: a board forgets what it only remembers when it
sleeps, after ten quiet seconds. A board that uses all of it, 500 changes and
1,500 refused ones, writes about 9,000 rows, so 300 of them write 2.7 million
a day and 81 million a month. At Cloudflare's $1 for a million rows written
(December 2026; the first 50 million a month are in the paid plan) that is $81
if every limit is reached every day and nothing of the plan is left. One
address can take all of a day's boards in an hour. Then nobody else can start
one until midnight, UTC, and the cost stays the same.

## What it keeps

Cards, and for each the visitor's random number, until the board ends. A
cookie holds that number for 30 days. The demo asks for no name or address.
Anyone with a board's link can read it and change it. The filter turns down
links, e-mail addresses, long numbers, some words and any script but Latin;
it is a list, so it misses things.

## Deploy it

```sh
pnpm deploy:demo
openssl rand -hex 32 | pnpm wrangler secret put TOKEN_SECRET --config demo/wrangler.jsonc
```

The first puts it at `demo.rowtide.dev`; for your own, give another `--domain`.
Without the secret it answers no one. Another secret ends every board.
`no-transform` in [_headers](./public/_headers) keeps Cloudflare from adding its
analytics script to the pages, which the content policy refuses anyway. To
close it, set `BOARDS_PER_DAY` to 0 and deploy again: the last board ends within
a day.
