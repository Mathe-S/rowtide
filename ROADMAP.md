# Roadmap

Rowtide is in beta. This is what stands between it and 1.0, in order.

1. **Fixes** to replicas that miss rows or keep rows they shouldn't
   ([#14](https://github.com/Mathe-S/rowtide/issues/14)): 0.2.0-beta.2, and
   0.2.0-beta.3 to 0.2.0-beta.6 for writes and rows that could be lost.
2. **A simulation** that runs the engine under a clock and a network it
   controls, and checks after every step that replicas hold what the server
   says ([#15](https://github.com/Mathe-S/rowtide/issues/15)).
3. **Limits**: large rows and writes with stated sizes, checksums that find
   a replica that differs, and counters a host can read
   ([#16](https://github.com/Mathe-S/rowtide/issues/16)): 0.2.0-beta.2.
4. **Measurements** anyone can repeat on their own Cloudflare account
   ([#17](https://github.com/Mathe-S/rowtide/issues/17)).
5. **0.3, one breaking release** ([#18](https://github.com/Mathe-S/rowtide/issues/18)):
   - one word, "replica", in every public name;
   - waiting writes kept when the page reloads for a newer schema;
   - named scopes, so an object can hold more than a device takes: the
     server decides which rows each one holds;
   - row filters for live queries, and [an adapter for TanStack DB](docs/tanstack-db.md);
   - [a server and browser kit](docs/kit.md) for Drizzle, so a host writes its
     tables, rules and methods and little else: 0.3.0-alpha.1;
   - [an inspector](docs/inspector.md), and [a public demo](https://demo.rowtide.dev).

## What 1.0 needs

- 30 days of one 0.3 version in production with checksums on, and no
  difference left unexplained. A fix to the protocol, the replica format,
  permissions or writes starts the days again.
- The simulation green for those days.
- No open issue that loses data, leaks it or blocks a replica.
- A public call for a security review, open the whole time. If nobody
  independent has reviewed it by then, 1.0 says so.
- Every public name either promised or removed. From 1.0 on: semantic
  versions, and a sync protocol accepted for at least one major version
  after the one that replaces it.

## Not planned

- **Another backend.** Durable Objects are part of the design.
- **Merge semantics.** Writes replay in server order; the last one wins.
- **Transactions across objects.** Each object is one database with one
  order of writes.
- **Filters written by the client.** The server names what a device may ask
  for.
- **A query engine of its own.** Queries are SQLite's.
- **Native SDKs, a hosted service.**
