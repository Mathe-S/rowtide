# The sync protocol and the files

What a device and an object say to each other, and what each keeps on disk.
A host doesn't need this page: `SocketSync` and the link speak the protocol,
and `ReplicaStore` keeps the files. It is for reading a trace, for writing
another end, and for changing either one. The types are in
[src/core/protocol.ts](../src/core/protocol.ts); the reasons are in
[decisions/](decisions/README.md).

This page describes protocol 2 and replica format 4, both new in 0.3.

## Which protocol

`SYNC_PROTOCOL` is the one a build speaks first. An object also speaks every
one from `MIN_SYNC_PROTOCOL` on, now 1.

| Device | Object | What happens |
| --- | --- | --- |
| 2 | speaks 1 and 2 | protocol 2 |
| 1 | speaks 1 and 2 | protocol 1: whole lists, whole snapshots, no life |
| 2 | speaks 1 alone | the object answers `unavailable`; the device asks once more on that socket in protocol 1, and in 2 again on the next socket |
| older than `MIN_SYNC_PROTOCOL` | any | `reload` |

What protocol 2 adds: `n` is required; `visible` may come in parts and be
about some parents alone; `sync`, `delta`, the snapshot and `mut` name the
object's life; snapshots come in pages; `outcome`; `follow`, `unfollow` and their answers.

A field either end doesn't know is ignored, so one may be added without a
new number. A message the other end would act on wrongly needs one.

## On the socket

Text messages, each one JSON object with its kind in `t`. The socket is the
host's: its keepalive, its close codes and the token's way in are too
([auth and visibility](auth-and-visibility.md#paths-tokens-and-the-wire)).
An object handles one message at a time and a socket keeps the order, which
the rules below rely on.

### From the device

| Message | Fields | Meaning |
| --- | --- | --- |
| `sync` | `protocol`, `schema`, `version`, `n`, `life`, `scopes?` | Start, or resume from `version` (null: no replica). `schema` is the replica's label, `<schema version>:<role>`. `n` rises with every `sync` of a device. `life` is null when the replica never heard one. |
| `rows` | `table`, `ids` | The rows it lacks after a `visible`, 5,000 IDs at most, each as the object listed it: an ID has no limit of its own. |
| `check` | | It takes the offer of a `checks`. |
| `outcome` | `id` | Did my write with this ID, of 200 characters at most, run? Sent once the object has answered `sync` in protocol 2, or answered it with `forbidden`: it needs no role. |
| `follow` | `scope`, `args` | One more [part of the object](#parts-of-an-object). |
| `unfollow` | `scopes` | These parts no longer: a list of `{ scope, args }`. |

A socket gets 20 whole answers in a row, to a `sync` or to a `follow` of a part
it has, and then one every two seconds (`SyncLimits.wholeAnswers`). Past that the
object answers `unavailable` without reading a row, the socket is no longer
synced, and the device sends `sync` again later.

Two more are the host's to handle, in the shape the link sends them:
`auth` (`token`), answered with `authOk`, and `mut` (`id`, `method`, `args`,
`now`, `life?`), answered with `mutResult` or an `error` with its `id`. A
device sends no `mut` on a socket before the object has answered its `sync`
with the schema version of the device's code: the arguments may be of another
release.

Any answer with its `id` ends a write. So an object whose storage refuses every
statement answers nothing: it closes the socket with a code of the host's
(`LinkWire.close.tryLater`; the kit's is 4003), and drops what still comes on it. The
device sends its writes again on the next socket, in order. One that doesn't know the
code takes it for a dropped connection, and does the same. An object from before this
answers `internal`, which ends the write
([why](decisions/0010-no-answer-from-a-refused-storage.md)).

### From the object

Each carries the `n` of the socket's last `sync`.

| Message | Fields | Meaning |
| --- | --- | --- |
| `snapshot` | `path`, `schema` | Fetch a snapshot at `path`, then `sync` again. |
| `delta` | `from`, `to`, `tables`, `applied`, `changed?`, `life?` | Per table, rows to upsert as they are now and IDs to remove. `applied`: the person's own writes in the range. `changed`: what the commit wrote, for the host's own queries. |
| `visible` | `version`, `table`, `rows`, `part?`, `among?` | The IDs of the rows the person may hold, each with the version of its last write, or one past the list's own for a row to fetch again whatever the device holds. |
| `outcome` | `id`, `ran` | Whether there is a receipt for that write of the person's. |
| `followed` | `scope`, `args`, and `version`, `tables`, `part?` or `refused` | The answer to `follow`: the rows of the part, as a delta has them, or why not (`invalid_args`, `too_large`). |
| `unfollowed` | `scopes`, `version`, `tables`, `part?` | The answer to `unfollow`: under `remove`, the rows no other part of the device has. |
| `checks`, `check` | `version`, `tables` | An offer to compare, and the counts and checksums to compare with. |
| `error` | `error` (`code`, `data?`), `id?` | With an `id`, a write's refusal. Without, a `sync` that failed: `forbidden` deletes the replica, any other is tried again. |
| `reload` | | The page's code is too old. |

### What a `sync` gets

1. **`snapshot`** when the replica has no version, its label differs from
   the caller's now, its version is past the object's, it is of another
   life, or it names a scope the object doesn't have.
2. **A catch-up** otherwise. It ends at the object's version:
   - *From the log*: one `delta` or more, then a `visible` for each table
     whose dependencies were written. Only the last delta moves the version;
     the ones before it have `from` and `to` both at the device's. So a
     device that loses what comes after the deltas still asks from where it
     was ([why](decisions/0005-a-catch-up-moves-the-version-once.md)).
   - *Past the log* (pruned, or over 5,000 different rows): a `visible` for
     every table the role holds, then an empty `delta`.
3. Then the deltas of each later commit, each followed by its `visible`s,
   until the socket closes.

The same request over HTTP (`POST …/catch-up`, the `sync` as its body) gets
the messages of step 1 or 2 as a JSON array, and leaves nothing behind.

### The rules a device keeps

- **A delta applies when its `from` is the replica's version.** One with
  `from` equal to `to` carries more rows of a version and applies at any:
  the rest of a large change, or the answer to `rows`. Anything else is
  *out of step*: send `sync` again.
- **A message with an earlier `n` than the last `sync`'s is dropped.** It
  was sent for a state the replica has gone back from.
- **A `visible` drops the rows it doesn't list.** Rows it lacks, or holds
  from before the listed version, are asked for with `rows`. An ID asked for
  that isn't in the answer comes back under `remove`: the object doesn't say
  whether it exists.
- **`part: [at, of]`**: the parts of one list follow each other, all with
  the same table and version. Nothing is dropped before the last; anything
  in between puts the replica out of step.
- **`among: { column, ids }`**: the list is of the rows whose `column` is
  one of `ids` and says nothing of the others. It comes at the replica's
  version, and its rows have version 0, since the deltas before it brought
  what was written.
- **The version saved for the next `sync` trails.** It moves past a commit
  only once the next delta shows that all of the commit's messages came, and
  no row asked for is still out.

### Parts of an object

An object may send some of its tables in parts
([scopes](scopes.md)). Then "the rows the person may hold" means, for those
tables, the ones that one of the device's scopes has as well. Everything
above holds with that reading, and:

- **A snapshot has no rows of a table in parts**, and leaves the device with no
  scopes. It follows them after its next `sync`.
- **`sync` names every scope the replica holds**, 100 at most. The object keeps
  them for the socket. Later deltas and lists are of the rows within them. A
  row written that none of them has comes under `remove`.
- **`followed` and `unfollowed` come at the replica's version**: the object
  first sends what was committed before. At any other version the device is out
  of step.
- **`part: [at, of]`** as for a list. The rows and the change to the scopes are
  applied together with the last, in one transaction.
- `follow` and `unfollow` go out only on a socket whose `sync` was answered in
  protocol 2. A device that `sync`s again names what it holds by then, and asks
  again for what it still lacks.
- A scope is known by its key: `[name, args]` as JSON with the keys of objects in
  order and only ASCII characters. Name and arguments may take 100 bytes so.

([why](decisions/0008-parts-of-an-object.md))

## A snapshot

`GET <path>` with the token in `Authorization`. The answer is
`application/json` in one of two forms:

- **Whole**: `{ schema, version, life, tables: [{ table, columns, ids, rows }] }`,
  read in one turn of the object, so `version` is exact.
- **In pages**, for a request whose `Accept` names
  `application/json; pages=1`: a JSON array with each element on a line of
  its own, so that a device can read a line as it arrives, and anything else
  can read the whole as JSON.

```text
[{"t":"start","schema":"1.07f1…:member","version":41,"life":"9c0e…"}
,{"t":"rows","table":"tasks","columns":["id","title"],"ids":["a","b"],"rows":[["a","Tea"],["b","Salt"]]}
,{"t":"rows","table":"notes","columns":["id","body"],"ids":[],"rows":[]}
,{"t":"end","version":43}
]
```

The object reads each page by key in a turn of its own and answers others in
between. Its version is taken before the first page. The device empties the
replica at `start`, adds each page, and then catches up from `start`'s
version; the rows may be read once it has reached `end`'s
([why](decisions/0002-snapshots-in-pages.md)). An answer without its `end`
is thrown away and asked for again. `{"t":"error"}` ends it early: `forbidden`
when the person lost access, `conflict` when their role changed or the
object started over, `internal` when a page couldn't be read.

## In the object

`createSyncTables` makes these in the object's own SQLite. The names start
with `_`: no rule may name them.

| Table | Columns | What |
| --- | --- | --- |
| `_sync_version` | `id`, `v`, `at`, `pruned` | One row: the version, when it rose, and the version through which the log is pruned. It starts at the time in milliseconds. |
| `_changes` | `version`, `tbl`, `row_id`, `deleted`, `at`, `scope`, `old_scope` | The change log, written by triggers: one entry per row and version, with whose the row is and was. Half a millisecond on `at` is a note of the triggers' own. |
| `_mutations` | `caller`, `id`, `value`, `at`, `version` | Receipts of writes that ran. |
| `_sync_meta` | `key`, `value` | `life`: a random name made with the tables. Made at the next start of an object that has none. |

The object's life changes when its rows are wiped and it starts again. A
restored backup keeps the life it had, and `restartVersions` moves its
version past every one a device can hold.

A row's ID is its key as text; a composite key is a JSON array in key order.

## In the browser

One SQLite file per person and object. Its name is a digest of both. The
migrations make the object's tables; beside them:

| Table | What |
| --- | --- |
| `_replica` | One row: the person, the object, the schema version its tables were built for, the label, the saved version, the object's life, `whole_at` (a paged snapshot's last version, until it is reached), when it was made and last used, and `caller` and `caller_at`: who the last token named, and when. |
| `_pending` | The writes that wait, in order: ID, method, arguments, the time they were made, the caller, the clock's offset, the schema version and life of the replica they were made in, and `sent`: whether they may have gone out (null: not known). |
| `_pending_ended` | Writes that ended without being applied and that no tab has shown. |
| `_undo`, `_undo_state` | How to take the waiting writes back, filled by triggers. |
| `_scopes` | The [parts of the object](#parts-of-an-object) it holds, by key, and when each was last used. |

Past 112 files, one beside those of SQLite's pool says how many the browser has given at
once: `gave-<files>-<time>`, or `gave-only-<files>-<time>` where it gave no more, which
holds for 30 days ([why](decisions/0011-a-replica-makes-way.md)).

`PRAGMA user_version` holds the format, `REPLICA_FORMAT`:

| Format | How it is opened |
| --- | --- |
| 4 | as it is |
| 2 or 3 | upgraded in place, with the writes that wait in it |
| later | built again from a snapshot, with the writes that wait in it |
| any other | built again from a snapshot |

A page of an older build meets a later format after a rollback, or in a tab left open
across a deploy. Every later format keeps the columns that `_replica`, `_pending` and
`_pending_ended` have in format 4, by name and meaning, so that page can carry the
waiting writes over.

`SYNC_REPLICA_FORMAT` is another number: how rows are written into the
tables. It is part of the schema version, so raising it replaces every
replica by a snapshot.

## Changing any of this

- Each end works with the other's previous release, in both directions.
  `pnpm sim` runs both releases against each other, deployed and rolled back
  while they work, and `pnpm test:two-builds` does so in browsers.
- A new replica format upgrades the ones before it in place. Keep a file of
  each ([test/replica/](../test/replica/)).
- Add to this page in the same change, and a record under
  [decisions/](decisions/README.md) when there was a choice.
