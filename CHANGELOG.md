# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## 0.3.0-beta.6

Under the npm tag `next`, with the fix of 0.3.0-beta.5, which wasn't published there. Faults
that cost a person what they wrote or what was saved. The replica's format is that of
0.3.0-beta.4.

- **An instant write could be lost while the object couldn't use its storage,** as past a
  spending limit at Cloudflare. The object now closes the socket with the code 4003 in place of
  an answer, and the device sends the write again once the object works. Until then the replica
  goes on as if offline ([more](docs/recovery.md#an-object-that-cant-use-its-storage)).
  **An object that you write yourself has to do the same**, with `storageRefuses`,
  `SocketSyncHost.closeTryLater` and `LinkWire.close.tryLater`
  ([how](docs/writes.md#when-the-storage-refuses-everything)).
- **Safari on a Mac stopped saving replicas at about 250,** and then opened none of them. It now
  keeps about 230, of which 115 can be open at once. For one more, the one used longest ago
  goes, but never one with a write that waits ([more](docs/limitations.md#local-retention)).
- **A device could miss a change without knowing,** when the object couldn't read, just after
  the commit, which devices it concerns. It now hears that something failed, and asks again.
- **Two edits could reach the object in the wrong order,** made offline in two tabs as the
  browser restarted the shared worker: one made in a tab that closed at once went ahead of an
  older one that waited in the replica.
- **A store with many saved replicas starts faster.** With 230 of them it takes about 55% less
  time in Chromium, and 30% less in Firefox.

## 0.3.0-beta.5

Under the npm tag `next`. One fix to what a person is told of a write. The protocol and the
replica's format are those of 0.3.0-beta.4.

- **A person could hear that a write of an earlier visit may have run,** though the object
  could have said, when the connection went silent as the device asked. It now asks the next
  connection.

## 0.3.0-beta.4

Under the npm tag `next`. An application says who sees what once, for replicas and for
the queries that the server answers. The protocol and the replica's format are those of
0.3.0-beta.3.

- **A query that the server answers follows `visibility`.** It reads the rows and columns the
  caller's role may see, as in their replica, so a query needs no filter by role. One with
  `server: true` reads every row, and only the server answers it. A query that reads a
  `notSent` table or a view has to be one ([what else](docs/kit.md#who-sees-what)).
- **`only: "owner"`** on a method refuses other roles, in the replica and on the server.
- **The tables that a rule's SQL reads are found,** and needn't be named in `dependsOn`.
- **A person could hear late that a write of an earlier visit didn't run,** when the object
  took more than ten seconds to say so and nothing else changed. The device now asks again.
- **A person could never hear that a write was refused,** when the browser restarted the
  shared worker twice before the tab had read so, with tabs of two versions open. A tab now
  hears `kept` only once a replica has the write.
- **The inspector lists the writes that didn't go through**: refused, too old, unknown or
  taken back, of this tab and of earlier visits, with why. `ReplicaHandle.noteWrite` adds
  those that a page sends with code of its own.
- **[Benchmarks](docs/benchmarks.md) and [a comparison](docs/comparison.md)** with Zero,
  Electric, PowerSync and LiveStore. `pnpm bench:browser` measures what a person waits.

## 0.3.0-beta.3

Under the npm tag `next`. Fixes rare faults in how a waiting write ends as a tab or the
browser closes, in what a watched query shows then, and with code of two schema versions.

- **A person who lost access could hear that a write was refused though it had run.** The
  device now asks the server which of its waiting writes ran before it says how they ended.
- **A write could still run after a tab heard that it was refused,** if the person got access
  again. An open tab now hears once the replica is gone, or `unknown` when no tab could
  delete it in five seconds. After a deploy that came with the refusal it hears `kept`, and
  the next page that the write was refused.
- **A write that had run could be taken back, or called refused,** when it went out just as
  another tab took over the replicas, or as its replica opened again. It now goes out once
  the replica has saved that it does, or after five seconds.
- **A refused write could go out again, and run,** when no replica recorded the refusal: none
  was open, or the tab with the replicas closed first.
- **Writes could go out ahead of an older one** that they may build on, when `cancelWrite`
  couldn't take that one back, or when their tab closed as the replica opened, also after the
  shared worker started again. They now wait for it.
- **A watched query could keep an old answer** when the tab with the replicas closed, or the
  shared worker started again, as a snapshot came.
- **A page could stay without an answer from the replica** when the shared worker started
  again while the replica waited for rows, and the device had no connection.
- **A part of the rows that a page opened could stay out** until the socket dropped, when the
  replica had failed at a message, say with a full disk, as a snapshot came.
- **A write could stay unsent until its object was opened again,** and its `settled` open, when
  its tab closed the object and the shared worker started again. It now goes out. The tab
  hears `kept`.
- **A write made offline could be lost** when the browser closed, if its replica had been open
  for more than `unusedMs` over an object that never changed. A write now counts as use.
- **A write could run twice** when the shared worker ended before it answered the tab, and the
  tab closed that object before the next worker came.
- **A write made before a deploy could stay on top of later changes** until the next reconnect,
  when it ran while its replica couldn't be opened.
- **An object could stay on `waiting` for good** in a tab of another schema version than the
  tabs before it.

Earlier versions are in [the changelog of 0.3.0-beta.2](https://github.com/Mathe-S/rowtide/blob/v0.3.0-beta.2/CHANGELOG.md).
