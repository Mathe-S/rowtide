# Decisions

Why the [protocol and the files](../protocol.md) are as they are. One record
per choice: what it is, what else there was, and what it costs. A record
isn't edited when the choice changes; a new one replaces it and says so.

| | |
| --- | --- |
| [0001](0001-a-log-and-lists-of-ids.md) | Changes come from a log, and a list of IDs is the fallback |
| [0002](0002-snapshots-in-pages.md) | A snapshot in pages is repaired by the catch-up after it |
| [0003](0003-the-objects-life.md) | An object has a life, and a replica and a write name it |
| [0004](0004-lists-among-parents.md) | A narrow list names only parents the person was told of |
| [0005](0005-a-catch-up-moves-the-version-once.md) | A catch-up moves the version once, at its end |
| [0006](0006-one-release-back.md) | Each end speaks the release before, and files go forward only |
| [0007](0007-waiting-writes-cross-a-schema.md) | A waiting write is brought over on the device, and waits for the schema |
| [0008](0008-parts-of-an-object.md) | A replica's rows are those of its scopes, at one version |
| [0009](0009-the-log-keeps-every-entry.md) | The change log keeps every entry for a week |
| [0010](0010-no-answer-from-a-refused-storage.md) | An object whose storage refuses gives no answer |
| [0011](0011-a-replica-makes-way.md) | A replica makes way when the browser gives no more files |
