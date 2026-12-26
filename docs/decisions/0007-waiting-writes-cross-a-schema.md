# 0007 · A waiting write is brought over on the device, and waits for the schema

0.3.

**Choice.** A write that waits while the schema changes is turned into its new
form by the host's `migrateWrite` in the new page, before it runs over the new
replica. It keeps its ID. No write goes out on a socket before the object has
answered `sync` with the schema version of the page's code.

**Instead of** migrating on the server. The object would have to accept every
old form for as long as a device may hold one, and be told which each is. A
receipt already answers a write that had run by its ID, whatever its
arguments are now, so only the device needs to know the old forms.

**Why it waits for the answer.** A socket opens before anyone knows what is at
the other end. Sent at once, a write of the old form could meet the new
methods, which may refuse it or, worse, take it for something else. The
simulation found both this and its mirror: a hub without a replica of its own
has writes to send and no `sync` to ask, so it asks as an empty replica would,
for the schema alone.

**An error isn't an answer.** An object that can't answer `sync` says nothing of
its schema, so the writes stay where they are.

**Costs.** One round trip more, after a reconnect, for writes that waited. And
an object whose `sync` keeps failing gets no writes from replicas, though its
methods might work.
