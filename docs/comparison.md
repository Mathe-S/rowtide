# Rowtide and other sync engines

Four others that people weigh against Rowtide, from their own documentation as it was on
**27 December 2026**. We haven't used them in production and didn't measure them. They
change quickly: follow the links, and
[tell us](https://github.com/Mathe-S/rowtide/issues) what is wrong here.

## In short

Take **Rowtide** when all of this is true:

- You are on Cloudflare, or fine with being there.
- What people share falls into pieces of its own: a board, a team, a class, a document. Each
  becomes one Durable Object.
- People in the same piece may see different rows or columns.
- What they write offline has to survive a closed browser.

Take something else when one of these is:

- **You have a Postgres database that stays the source of truth.** Zero, Electric and
  PowerSync read from it. Rowtide holds the rows itself.
- **You need native mobile applications.** PowerSync has SDKs for Swift, Kotlin, Flutter and
  .NET. Rowtide is for browsers.
- **You need something stable, with a company behind it.** Zero and PowerSync are past their
  betas. Rowtide is in beta, has one maintainer and one application in production.
- **You want a history of events rather than rows.** That is what LiveStore is.
- **Several people type in one text.** That needs a type that merges, such as
  [Yjs](https://github.com/yjs/yjs). In Rowtide the last write wins.
- **People ask questions over everything.** One Rowtide query reads one object.

## Side by side

| | Rowtide | [Zero](https://zero.rocicorp.dev) | [Electric](https://electric.ax) with [TanStack DB](https://tanstack.com/db) | [PowerSync](https://powersync.com) | [LiveStore](https://livestore.dev) |
| --- | --- | --- | --- | --- | --- |
| **Rows live in** | A Durable Object for each piece | Your Postgres | Your Postgres | Your Postgres, MongoDB, MySQL or SQL Server ([state of each](https://docs.powersync.com/resources/feature-status)) | A log of events |
| **You run** | One Worker | [zero-cache and an API server](https://zero.rocicorp.dev/docs/self-host), or their cloud | [The Electric service](https://electric.ax/docs/sync/guides/deployment), a proxy that checks access, and an API for writes | [The PowerSync Service with a database of its own](https://docs.powersync.com/architecture/powersync-service), or their cloud, and an API for writes | [A sync backend](https://docs.livestore.dev/llms.txt): Cloudflare, Electric, S2 or yours |
| **The browser keeps** | A SQLite file with the rows the person's role may see | [IndexedDB](https://zero.rocicorp.dev/docs/queries) with the results of queries in use | Memory, or [a SQLite file](https://tanstack.com/db/latest/docs/guides/sqlite-persistence) | [A SQLite database](https://docs.powersync.com/client-sdks/reference/javascript-web-storage) | [A SQLite file](https://docs.livestore.dev/platform-adapters/web-adapter) |
| **Which rows** | A rule for each role | [Your query's code on the server](https://zero.rocicorp.dev/docs/auth) | [A filter that your proxy sets](https://electric.ax/docs/sync/guides/auth) | [Queries in the service's configuration](https://docs.powersync.com/sync/streams/overview) | [Access to a whole store](https://docs.livestore.dev/patterns/auth), checked by your code |
| **Which columns** | In the same rule, which can also mask one | [Planned for 2026](https://zero.rocicorp.dev/docs/status) | [A list that your proxy sets](https://electric.ax/docs/sync/guides/shapes) | In the same queries | Not described |
| **Reading offline** | Yes | Yes, what was synced | Yes, with the SQLite file | Yes | Yes |
| **Writing offline** | Yes, for up to 7 days or your own limit, also through a closed browser | [Not supported](https://zero.rocicorp.dev/docs/when-to-use): writes queue while it reconnects, [a minute by default](https://zero.rocicorp.dev/docs/connection), and are then rejected | With [a package that keeps them](https://tanstack.com/db/latest/docs/guides/offline-transactions) | Yes, in an upload queue | [Yes](https://docs.livestore.dev/patterns/offline) |
| **The last word on a write** | The same method, run again in the Durable Object | [Your mutator on the server](https://zero.rocicorp.dev/docs/mutators) | [Your API](https://electric.ax/docs/sync/guides/writes) | [Your API](https://docs.powersync.com/handling-writes/write-path/overview) | [The order of events on the server](https://docs.livestore.dev/building-with-livestore/syncing) |
| **Looking inside** | [A panel](./inspector.md) in the page | [An API in the console](https://zero.rocicorp.dev/docs/debug/inspector) | We found none described | [A panel](https://docs.powersync.com/tools/devtools-overview), in development | [A panel](https://docs.livestore.dev/building-with-livestore/devtools) |
| **Pages in** | React. Vue, Svelte and Solid [with TanStack DB](./tanstack-db.md) | React, Solid, React Native | What TanStack DB supports | The common ones, and native applications | React, Solid, Svelte, Vue, Expo |
| **State** | Beta | [Generally available](https://zero.rocicorp.dev/docs/status) since March 2026 | Electric 1.x, TanStack DB in release candidates. Electric's own cloud [is winding down](https://electric.ax/blog/2026/08/11/electric-joining-databricks) | [Generally available](https://docs.powersync.com/resources/feature-status) on the web and in native SDKs | [Beta](https://docs.livestore.dev/misc/state-of-the-project) |
| **Licence** | Apache-2.0 | Apache-2.0 | Apache-2.0 | Apache-2.0, a [commercial licence](https://powersync.com/legal/licensing-terms) for its cloud | Apache-2.0 |

"Not described" and "none described" mean that we didn't find it in their guides, not that
it can't be done.

## What each does better

- **Zero** answers a query from the device first and then from the whole database, and keeps
  the answer current without running it again. You don't cut your data into pieces.
- **Electric** sends the same rows to very many people through a cache, since what it sends
  is plain HTTP.
- **PowerSync** runs in the most places, and leaves your database and your API as they are.
- **LiveStore** can say how everything came to be, as it keeps every event, and its
  developer tools show it.

All four have been used by more applications than Rowtide has.

## Others on Durable Objects

Rowtide isn't the only one there. [LiveStore](https://docs.livestore.dev/sync-providers/cloudflare/)
can keep its events in Durable Objects. [TinyBase](https://tinybase.org/guides/integrations/cloudflare-durable-objects)
syncs a store through one, [tldraw sync](https://tldraw.dev/docs/sync) a whiteboard, and
[y-partyserver](https://github.com/cloudflare/partykit/tree/main/packages/y-partyserver) a Yjs
document. Cloudflare's own [PartySync](https://github.com/cloudflare/partykit/tree/main/packages/partysync)
is an experiment.

What Rowtide adds is the combination: SQLite on both sides, rows and columns by role, and
your own methods run again on the server for what was written offline.

## Their numbers

Each measured itself, on its own data and machines, so the numbers can't be set side by
side: [Zero](https://zero.rocicorp.dev/docs/release-notes/1.13),
[Electric](https://electric.ax/docs/sync/reference/benchmarks),
[PowerSync](https://docs.powersync.com/resources/performance-and-limits),
[LiveStore](https://docs.livestore.dev/misc/performance), and
[Rowtide](./benchmarks.md).
