# 0002 · A snapshot in pages is repaired by the catch-up after it

0.3.

**Choice.** The object reads a snapshot page by page, by key, and goes on
with other work between two pages. The snapshot's version is taken before
the first page. The device then catches up from that version, which brings
every row written while the pages were read, and shows nothing until it has
reached the version of the last one.

**Instead of**

- *Reading everything in one turn.* The version is exact, and the object
  holds the whole replica as text while everyone else waits. Kept for
  devices that don't ask for pages.
- *A transaction or a copy of the tables held across pages.* A Durable
  Object has no read transaction that outlives a turn.

**Why it is right.** A row that isn't written while the pages are read is
read once, since a page starts after the last key of the one before. A row
that is written has a log entry after the snapshot's version, so the
catch-up sends it, or its removal, whatever the pages said of it. If the log
is pruned meanwhile, the lists of IDs do the same.

**Form.** One JSON array under `application/json`, an element to a line.
Cloudflare compresses that type and not `application/x-ndjson`.

**Costs.** The replica is empty while a snapshot comes, so reads go to the
server until it is whole. A broken download starts again from nothing.
