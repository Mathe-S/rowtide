# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## 0.1.0-alpha.0

The first public version.

- `@rowtide/sync/core`: sync protocol v1, visibility rules, schema
  versions and the replica runner.
- `@rowtide/sync/cloudflare`: the change log, visible rows, snapshots,
  receipts and socket delivery for a Durable Object with SQLite storage.
- `@rowtide/sync/browser`: SQLite replicas on the origin private file
  system, optimistic writes with undo and replay, the holder worker, the
  hub, session tokens and the tab client.
- `@rowtide/sync/react`: hooks for reading a replica, writing and showing
  sync state.
- Two example applications, run from the packed tarball.

Known limits are in [docs/limitations.md](docs/limitations.md).
