# 0006 · Each end speaks the release before, and files go forward only

0.3.

**Choice.** An object speaks protocols 1 and 2, and will until after 1.0. A
0.3 device that meets an object of 0.2 asks again in protocol 1. A replica
file of an earlier format is upgraded in place, in one transaction; one of a
later format is built again.

**Instead of** a deploy order. Server and pages don't switch at once, open
pages live for hours, and a deploy can be rolled back, so every pair meets.

**Why upgrade in place.** Building a replica again costs one snapshot, but
the writes that wait in the file exist nowhere else.

**Costs.** After a rollback to 0.2 the replica is built again and those
writes are lost. Carrying them back would need 0.2 to know a format that
came after it.
