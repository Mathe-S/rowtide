# Roadmap

Rowtide is in beta, and 0.3 is meant to become 1.0. What it can do is in
[the guides](README.md#guides), and what it can't in [the limitations](docs/limitations.md).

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

- **Another backend.** Rowtide is for Cloudflare Durable Objects, until people who use it
  ask for more.
- **Merge semantics.** Writes replay in server order; the last one wins.
- **Transactions across objects.** Each object is one database with one
  order of writes.
- **Filters written by the client.** The server names what a device may ask
  for.
- **A query engine of its own.** Queries are SQLite's.
- **Native SDKs, a hosted service.**
