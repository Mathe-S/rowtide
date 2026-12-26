# 0006 · Each end speaks the release before, and files go forward only

0.3.

**Choice.** An object speaks protocols 1 and 2, and will until after 1.0. A
0.3 device that meets an object of 0.2 asks again in protocol 1. A replica
file of an earlier format is upgraded in place, in one transaction; one of a
later format is built again, with the writes that wait in it.

**Instead of** a deploy order. Server and pages don't switch at once, open
pages live for hours, and a deploy can be rolled back, so every pair meets.

**Why upgrade in place.** Building a replica again costs one snapshot, but
the writes that wait in the file exist nowhere else.

**Costs.** After a rollback to 0.2.0-beta.6 or earlier the replica is built again
and those writes are lost, since it doesn't know where a later format keeps them.
The same happens when a tab of it stays open beside one of 0.3 and takes the
replicas after it. So 0.2.0-beta.7 goes out before 0.3. It and 0.3 read the writes of a later format, so the columns they are in must
stay ([the format](../protocol.md#in-the-browser)).
