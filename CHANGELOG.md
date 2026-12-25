# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## Unreleased

Fixes rare faults in how a waiting write ends as a tab or the browser closes, and one with
tabs of two schema versions.

- **A person who lost access could hear that a write was refused though it had run.** The
  device now asks the server which of its waiting writes ran before it says how they ended.
- **A write could still run after a tab heard that it was refused,** if the person got access
  again. An open tab now hears once the replica is gone, or `unknown` when no tab could
  delete it in five seconds. After a deploy that came with the refusal it hears `kept`, and
  the next page that the write was refused.
- **A write that had run could be taken back, or called refused,** when it went out just as
  another tab took over the replicas. It now goes out once the replica has saved that it
  does, or after five seconds.
- **A refused write could go out again, and run,** when its tab had closed and no replica was
  open to record the refusal.
- **Writes could go out ahead of an older one** that they may build on, when `cancelWrite`
  couldn't take that one back. They now wait until it is known.
- **An object could stay on `waiting` for good** in a tab of another schema version than the
  tabs before it.

Earlier versions are in [the changelog of 0.3.0-beta.2](https://github.com/Mathe-S/rowtide/blob/v0.3.0-beta.2/CHANGELOG.md).
