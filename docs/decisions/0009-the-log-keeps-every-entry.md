# 0009 · The change log keeps every entry for a week

Recorded for 0.3; so since the first release. Measured on Cloudflare in
December 2026 ([the numbers](../../test/live/README.md#what-it-measured)).

**Choice.** A row written many times has an entry for each commit until the
log is pruned, after seven days (`CATCH_UP_WINDOW_MS`). Nothing brings the
entries of one row together before that.

**Instead of**

- *One entry a row, moved to the newest version.* The entries between two
  versions also say which parents a row was under in between
  (`scope`, `old_scope`). A device that held one of those needs that entry to
  drop the row, or a list of IDs in its place
  ([0004](0004-lists-among-parents.md)).
- *Compacting from the alarm.* It writes rows to save space, and both the rows
  written and the space are billed.

**Why it is right.** An entry takes 43 bytes. A row written every second, day
and night, has 26 MB of them after a week, of the 10 GB an object may hold. A
catch-up counts such a row once, so it is still sent as one row.

**Costs.** A catch-up reads every entry since the device's version, so one
from a week ago reads about 600,000 rows of such a log. An object that is
written more than that lowers the window it gives `pruneChanges`; a device
that was away longer gets lists of IDs.
