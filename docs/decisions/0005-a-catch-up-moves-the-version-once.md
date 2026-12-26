# 0005 · A catch-up moves the version once, at its end

0.2.0-beta.3. Found by the simulation.

**Choice.** A catch-up in several deltas keeps the device at its own version
until the last of them, which moves it all the way. The lists after it are
about the whole catch-up.

**Instead of** each delta moving the version by its own range, as releases before did.
A device takes a delta's arrival to mean that everything about the versions
before it has come. For a catch-up that was false: the lists come after the
last delta and are also about the first. A device that lost them, by a
closed browser say, resumed after the first range. If nothing later touched
the same table, it never got the list, and kept or missed rows for good
while it said it was current.

**Costs.** A catch-up that breaks off starts again from its beginning. It is
at most 5,000 rows.
