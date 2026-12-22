# 0003 · An object has a life, and a replica and a write name it

0.3.

**Choice.** An object's sync tables hold a random name, made with them. A
replica keeps the one its rows came from. A `sync` from another life gets a
snapshot, and a waiting write made in another life is refused with
`conflict`.

**Instead of** relying on versions alone. They start at the time in
milliseconds, so an object that was wiped is nearly always past what a
device holds, and its rows were put right. But a write that waited over the
wipe ran against rows it was never made for, and nothing could tell.

**A restored backup keeps its life.** Its rows are the ones the write was
made over, at an earlier time, and its receipts are as old as they are. A
write runs again if the backup is from before it, which is what a restore
means.

**A write isn't refused for want of a life.** One from an earlier release,
or made before the replica heard of any, has none and runs as before.

**Costs.** One more thing for a host to check, `writeOfAnotherLife`, after
its receipt check.
