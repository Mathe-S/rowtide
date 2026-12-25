# Changelog

Rowtide follows semantic versioning. While the version is 0.x, a minor
version may change the API, the wire protocol or a storage format; each
such change is listed here with what to do about it.

## Unreleased

- **A person could be told that a write was refused though it had run,** when they lost
  access. The write went out while the tab that held the replicas didn't answer, so
  nothing on the device said that it had, and the browser closed before the server's answer.
  The device now asks the server which of its waiting writes ran before it says how they ended.
- **A write could still run after a tab heard that it was refused,** when the person lost
  access, the browser closed before the replica was deleted, and they got access again.
  An open tab now hears once the replica is gone, as a later visit already did, and hears
  `unknown` when no tab could delete it in five seconds.
  It could also run when a deploy came just as the server refused it, and the page then
  closed. That tab now hears `kept`, and the next replica to open says that it was refused.
- **A write that had run could be taken back, or called refused,** when it went out just as
  another tab took over the replicas and the browser closed before the server's answer. It
  now goes out once the replica has saved that it does, or after five seconds.
- **A refused write could go out again, and run,** when its tab had closed and no replica was
  open to record the refusal before the link closed too.
- **Writes could go out ahead of an older one** that they may build on, when taking that one
  back with `cancelWrite` failed. They now wait until it is known.
- **An object could stay on `waiting` for good** in a tab of another schema version than the
  tabs before it, when a write of theirs had ended and no one had heard how. Such a tab also
  no longer waits ten seconds for the link that they left.

## 0.3.0-beta.2

Easier to start with, for people and for coding agents, and safer with tabs of two builds
open at once. Under the npm tag `next`. The names, the protocol and the replica format are
those of 0.3.0-beta.1, whose replicas and waiting writes are kept. Look at two things as
you update: an `allow` that answers false when it can't tell, and a `TOKEN_SECRET` that
came from an example. Both are below.

- **`npx @rowtide/sync init <folder>` makes an application** that runs on your machine:
  the [notes example](examples/notes/notes.ts), a secret of its own in a file that git
  ignores, and a test of two people ([quickstart](docs/quickstart.md)).
- **The guides are in the package,** for the version you installed, with the examples and
  a [short one for coding agents](skills/rowtide/SKILL.md). New ones:
  [an application you have](docs/existing-app.md) and [testing yours](docs/testing.md).
- **`@rowtide/sync/testing`** has `connectionTo(server)`: a connection that a browser test
  can really cut, and all that arrived over it. Playwright's `setOffline` leaves the
  shared worker's open socket as it was, so a test that relies on it alone passes
  without ever having been offline.
- **Someone whom `allow` refused kept the rows of an earlier visit on their device.** The
  socket was refused with a 403, which a browser can't tell from a lost connection. So a
  person who was taken out of a team while their page was closed still saw its old rows
  for some seconds at each visit, and for up to a week without a network. They now get `forbidden`
  and their replica is deleted, as with a `roleOf` that answers null. **If your `allow`
  answers false when it can't tell, make it throw.**
- **An application made with `init` opens without a network,** by a service worker that you can
  [copy into yours](docs/setup.md#open-the-page-without-a-network).
- **The examples no longer have a `TOKEN_SECRET` in `wrangler.jsonc`.** If you copied
  one from there and deployed it, anyone can sign in as anyone: take it out of `vars` and
  [set your own](docs/setup.md#the-tokens-secret).
- **After a deploy that only added a migration, the new pages were told to reload
  too, and got no replica.** Such a deploy may leave the shared worker's file as it
  was, and its URL with it, so new pages joined the hub of the old ones. That hub kept
  one link per object, with the schema version of the first tab that opened it. It
  asked the server in the old version and had every tab reload, for as long as an old
  one was open. An object's link now has the version the server names: the tabs with
  that code have the replica, and only those with fewer migrations are told to reload.
  Their waiting writes end as `kept`, and the new code brings them over and sends them
  once ([how](docs/recovery.md#two-schema-versions-on-one-hub)). A host that put the
  schema version in its worker's name or URL to avoid this no longer needs it.
- **A write whose tab closed at once could be lost, or wait for good,** with no word to
  anyone: when the replica stopped for another schema version before it had the write,
  and when the network was down and no other tab had the object open. The next replica
  to open takes the first up, and the second goes out once the network is back.
- **A write the server had refused could be sent again** when the replica stopped for
  another schema version before it had recorded the refusal. The person now hears of it.
- **A write could run after its person was told that it was refused,** when they lost
  access to the object, the browser closed before the replica was deleted, and they got
  access again. A later visit now tells them once the replica is gone, and that the write
  may have been saved (`unknown`) when no tab could delete it. A tab that is still open
  hears at once, so there [it can still happen](docs/limitations.md).
- **A write that had run could be taken back in the list of waiting writes,** when it was
  sent while no replica was open and every tab then closed the object, or when the shared
  worker had restarted before it went out: the next replica took it for one that was never
  sent.
- **A write that a frozen tab ran late stayed in the replica** when the page that made it
  had closed the object meanwhile, though that page had sent it another way.
- **A write could go out ahead of an older one** that waited in the same replica, such as an
  edit ahead of the write that made its row, which the server then refused: when the shared
  worker restarted and the tabs sent their writes again out of order, or when the replicas
  were with a tab of another schema version. The replica's own order now holds.
- **The last write of a tab that closed could reach the server as an earlier version made
  it,** when a tab of a newer version had the object open and the shared worker heard that
  the first was gone before it read what that had open.
- **A write that was refused could run after all** when the shared worker restarted before
  its tab had heard, and the tab sent it again. The refusal that the replica recorded now
  stands, and the tab hears of it.
- **An object could stay on `waiting` in every tab** when an older tab was told to reload
  with writes that waited: as its replica was still opening, or of an object that had refused
  the newer version before it was deployed. The newer tabs now take them over.
- **A write sent again before its tab had a token wasn't shown** until the server confirmed
  it: the replica ran it as no one, and now as the person it was made by.
- **A write made just before its object was closed could wait until a page opened that
  object again,** when the connection dropped before the hub had taken the write up and no
  other tab had the object open. Tabs of another schema version that opened it meanwhile
  stayed on `waiting` for good. The hub now connects again for such a write, and sends it.

## 0.3.0-beta.1

Two fixes and a faster start, all also in 0.2.0-beta.7 and 0.2.0-beta.8. Under the npm
tag `next`. A host changes nothing: the names, the protocol and the replica format are
those of 0.3.0-beta.0.

- **A disk that failed as a waiting write was undone emptied the replica,** which was
  then fetched again. It is now left as it was, and tried again later.
- **A snapshot asked for by one person could speak to the next.** When it came after
  another person signed in, their tabs heard the version of the earlier person's replica.
- **An object starts faster.** 0.3.0-beta.0 gave every ruled table long change-log
  triggers, which an object reads as it starts: 3 ms for 80 tables on a laptop. Now
  only a table has them whose writes can set off another write of it, through a trigger
  or a foreign key that acts. `triggerStatements` takes `{ nested: false }` for the
  short ones.
- The guides say to ship 0.2.0-beta.7 before 0.3: its pages keep the writes that wait
  in a replica of 0.3 ([why](docs/migrating-to-0.3.md#order-of-the-deploy)).

## 0.3.0-beta.0

What becomes of a write, whatever happens while it waits, and a kit that writes
most of the host for you
([#18](https://github.com/Mathe-S/rowtide/issues/18)). Under the npm tag
`next`; 0.3.0-alpha.1 was never published. **Read [Moving from 0.2 to 0.3](docs/migrating-to-0.3.md)**, from
point 5 on.

- **The kit: four new entries for applications on Drizzle**
  ([the guide](docs/kit.md)). `@rowtide/sync/drizzle` describes an object once, for
  the server and the browser: its tables, roles, who sees what, and methods with checked
  arguments (`defineObject`). `/drizzle/cloudflare` has its Durable Object, a
  Worker and signed tokens (`syncObject`, `syncWorker`, `routeSync`,
  `signedTokens`), `/drizzle/browser` the two workers in one file (`serveSync`),
  and `/drizzle/react` typed hooks (`createClient`, `createSync`). Nothing changes
  for a host that has these parts of its own: the other four entries still import no
  schema library.
- **The kit's migrations refuse to lose rows by accident.** drizzle-kit changes a
  column by dropping the table and renaming a copy. In a Durable Object that also
  deletes the rows of every table that points at it with `ON DELETE CASCADE`. The
  kit stops such a migration and says what to do.
- **An adapter for TanStack DB**, `@rowtide/sync/tanstack-db`
  ([the guide](docs/tanstack-db.md)): a replica's tables as collections, for live
  queries that work on changes and for pages in Vue, Svelte or Solid. `rowsOf` in
  `/drizzle` describes a table for it. `@tanstack/db` is an optional peer. Under it,
  for a store of your own: `ReplicaHandle.feedRows`.
- **An inspector**, `@rowtide/sync/inspector` ([the guide](docs/inspector.md)): a panel
  that shows the connection, versions, queries with their reruns, waiting writes, tabs
  and sizes, and no contents until they are switched on. `DeviceSync.inspect()`
  has the same facts for a panel of your own.
- **"Why does this person see this row?"** `explainRow` answers it on the server, from
  the rules that rows are sent by
  ([how](docs/auth-and-visibility.md#why-does-this-person-see-this-row)).
- **Fewer public names, and a list of them** ([Public names](docs/api.md)): every
  entry now names what it exports. 47 that only Rowtide used are gone, and what
  `/browser` repeated from `/core` is in `/core` alone. The list says which names 1.0
  will keep and which are engine parts that may still change after it.
- **`drizzle-orm` is an optional peer dependency** (0.44 or later, before 1.0), for
  those four entries only.
- **The kit's object notices a rule that changed without a new `rulesRevision`**,
  which would leave rows on devices that may no longer hold them. On `localhost` it
  answers every request with a 500 that names the rule; elsewhere it reports it at
  every start ([how](docs/kit.md#when-you-change-a-rule)).
  It does the same for a column or table that the Drizzle schema has and no
  migration made.
- **A server that is down is like being offline**, for a host that gives the new
  `HubApp.reachable`; the kit does. A device that says it is online used to send
  its reads and new writes to the server five seconds after the connection went,
  so with the server down lists went empty and new writes failed. Now the replica
  keeps answering and taking writes until the server is back
  ([how](docs/recovery.md)).
- **`examples/shared/` is gone**, and the examples run on the kit. If your
  application began as a copy of that folder, see
  [what became of each file](docs/migrating-to-0.3.md#from-a-copy-of-examplesshared).
  The examples' calls moved from `/api/<kind>/<name>/call` to
  `/live/<kind>/<name>/call`, beside the object's other addresses.
- **`settled` has an `outcome`**: `confirmed`, `refused`, `expired`, `kept` or
  `unknown`, instead of `ok`
  ([what each says](docs/writes.md#how-a-write-ends)). A page asked to reload
  hears `kept`: its writes stay and go out later. It used to hear
  `unavailable`, and an open page's writes were dropped.
- **Writes that wait survive a deploy with a new schema.** `migrateWrite` in
  your device code turns a write of the old form into the new one, or says that
  it no longer fits, and the person hears so
  ([how](docs/schema-and-migrations.md#writes-that-wait-across-a-deploy)).
- **No write goes to a server of another schema.** They went out as soon as a
  socket opened, before the server had said which schema it has, so
  one of the old form could run against the new methods. They now wait for the
  answer to `sync`: one round trip more after a reconnect, for writes that
  waited. 0.2.0-beta.4 does this for a server older than the page alone.
- **A replica is built again for a new schema in one transaction.** The old
  file was deleted first, so a full disk or a crash in that moment lost the
  writes in it. Fixed in 0.2.0-beta.4 too.
- **A write goes out though its tab closed right after making it.** The hub left
  it to that tab when the replicas went with the tab. Another tab of the person
  has to be open ([limits](docs/limitations.md#waiting-writes)). Fixed in
  0.2.0-beta.6 too.
- **A call posted just before another person signed in is turned down.** It
  could run as that person. Fixed in 0.2.0-beta.6 too.
- **A write taken back is told of when the disk fails in that moment.** The
  replica could have removed it and still say that it hadn't, so the write
  neither ran nor was reported.
- **A write told as refused doesn't run on a later visit.** A refusal that came
  while no tab held the replica was told at once and saved nowhere. If the
  browser closed then, the next visit sent the write again, and it could run. The
  tab now hears once the replica has recorded it. 0.2 still has this.
- **A write that ran isn't told as `expired`** when it went out while no tab
  held the replica and the next one to open it found it too old to send again.
- **A waiting write shows once a token names the person**, when the replica
  opened before any token was to be had. It went to the server, but its page
  didn't show it until the answer came.
- **Offline goes on past the token**, for the same person and up to
  `HubApp.offlineMs` (seven days), in saved replicas
  ([the rules](docs/writes.md#offline-past-the-token)).
- **`outcome(id)`** on `ReplicaHandle` asks the server whether a write ran.
  Rowtide asks by itself before it tells of a write that can't be sent again.
  New in the protocol: the message `outcome`.
- **Scopes: an object too large to hold whole is sent in parts**
  ([the guide](docs/scopes.md)). The rules name the parts, a page uses one with
  `useScope` (or `ReplicaHandle.holdScope`), and a query or instant write says
  which it `needs`. Two more reasons for an answer that isn't local: `not-held`
  and `unscoped`. A part stays for seven days after its last use
  (`HubApp.scopeMs`). `follow` and `followed` are no longer refused, and
  `unfollow` and `unfollowed` are new: let both device messages through.
  Without `scopes` nothing changes, and no replica is replaced.
- **A watched query runs again only for a change that can matter to it.** Your
  runner may say which rows a query looked for (`rows`), and a change to other
  rows of the table is then skipped; a row written back as it was is no change
  for any query ([how](docs/architecture.md#which-changes-run-a-query-again)). A
  runner that says nothing keeps rerunning by table.
- **An equal local answer isn't delivered again** by `watch` and `watchReplica`.
  If you used a delivery as a sign that something changed, use `onChange`. It
  now also gets `changedRows`.
- **A watched query no longer stays behind after the replica changes tabs.** If
  the tab that held it closed between saving a change and telling of it, the
  others kept the old answer, or "not ready", until the next change. 0.2 still has
  this.
- **A watched query hears when the replica can be read again.** One that found it
  waiting for rows stayed "not ready" until the next change, if those rows
  turned out to be gone, or if a new connection dropped before it brought them.
  0.2 still has this.
- **A watched query runs again after a replica was emptied and filled again**, also
  when the table it read has no rows any more. It kept showing the old ones. 0.2
  still has this.
- **Faults found by a review of every boundary**, each with a test:
  - *Signing out and tokens.* A tab left open after its person signed out or was
    replaced no longer cuts off sync for the person signed in now when it closes.
  - A token asked for before another person signed in, or before a view started, no
    longer signs that session out or deletes its replicas and waiting writes.
  - Tokens good for more than 24 days no longer make the device ask for new ones
    without end.
  - `signOut()` while sync is still starting deletes the replicas and keeps its record
    until that is done. When `beforeWipe` fails, the replicas are still deleted, and
    `signOut()` then rejects with its error.
  - A sign-out while another worker holds the files is no longer reported as done: it
    stays owed until a holder can open them.
  - The guides now say that a person needs one `identity`, whichever way they signed in
    ([why](docs/auth-and-visibility.md#the-trust-model)).
  - *Rules.* **A rule written as raw SQL with an `OR` could send other people's rows**, or
    `history` rows, and a paged snapshot might never end. Conditions are now bracketed.
    Without this version, put brackets around such a condition yourself.
  - **A row given to someone else could stay on the first person's device** when a trigger
    of yours, such as one that sets `updated_at`, wrote the row again.
  - A mask that reads another table now reaches devices when that table is written, if
    `dependsOn` names it. The masked rows are fetched again, and `on()` limits which
    ([what it costs](docs/auth-and-visibility.md#masks-that-read-another-table)).
  - A removal is named when the scope column ignores case or trailing spaces (`NOCASE`,
    `RTRIM`).
  - `tablesReachingRules` follows your triggers, and foreign keys that spell a table in
    other letters.
  - *The protocol.* A row whose ID is over 1,000 characters or empty, or whose table has
    an unusual name, no longer keeps a device syncing for ever.
  - A device whose `sync` keeps failing waits longer each time, also when part of the
    answer applied.
  - Write IDs that are empty or over 200 characters are refused with `invalid_args`.
  - A request for impossible row IDs no longer reads a whole table whose key has several
    columns.
  - One socket gets 20 whole answers in a row, then one every two seconds
    (`SyncLimits.wholeAnswers`).
  - A commit no longer reads every receipt of the last minute.
  - Text cut in the middle of an emoji is stored the same by the object and the replica
    (the kit).
  - *The kit.* A write or query goes out only as the person who started it, also when
    someone else signs in meanwhile or in another tab. The next person never sees the
    last one's answer.
  - A confirmed write whose answer was lost is called refused only when the object knows
    that it hadn't run.
  - A request without an answer is given up after 30 seconds, and `useQuery` keeps
    asking while a replica is being filled.
  - An async `guard`, method or `write` callback fails and commits nothing. The types
    refuse an async guard and callback.
  - A `roleOf` that writes is refused.
  - A call may take 1 MB (`maxCallBytes`) and a catch-up 64 KB. What is larger gets a 413
    with `too_large`.
  - Queries the server answers are asked again after a cascade.
  - The kit keeps the object's name under `rowtide:name`, so a subclass may use `name`.
  - *Saved files.* **A disk that fails or is full no longer makes a device delete a replica
    with its waiting writes.**
  - A replica of an earlier release or schema keeps its waiting writes when its upgrade
    fails, and a view of a dropped table no longer stops the upgrade.
  - Your own triggers run on a device only with instant writes, no longer over the
    server's rows or when a write is undone
    ([how your schema works there](docs/schema-and-migrations.md#triggers-checks-and-generated-columns)).
  - A `CHECK` no longer refuses the server's rows on a device, such as for a column the
    role isn't sent.
  - Tables with generated columns can be sent; the device works the values out.
  - A snapshot for another role, after a paged one was cut off, no longer leaves rows of
    tables that role isn't sent.
  - Migrations with a virtual table or a table without a key no longer stop a replica when
    the role changes.
  - A replica that a later release made is built again with the writes that waited in it.
    A tab left open across a deploy, or a rollback, used to lose them. **0.2.0-beta.6 and
    earlier still do**: ship 0.2.0-beta.7 first ([what to know](docs/migrating-to-0.3.md#order-of-the-deploy)).
  - After the disk failed one read, a watched query or a feed of tables asks again by
    itself. It used to wait for the next change.
  - *Tabs and builds.* **A watched query in a tab left open across a deploy no longer
    freezes** when another build takes the replicas, or when its own replica stops. It says
    `local: false`, so your page can ask your server.
  - Signing out in one build signs the person out in tabs of another too, when both are of
    this version or later.
  - A tab of another person or another build no longer hears of the session's changes, and
    can't dismiss how its writes ended.
  - Tabs hear which tables changed while no tab holds the replica.
  - An instant write made offline after the holder tab closed shows at once in watched
    queries, `useReplicaQuery` and collections. So do rows saved just before a shared worker died,
    and a write that ran late because its tab closed.
  - Reloading after a schema change works while an older tab stays open.
  - A tab no longer counts the waiting writes of a shared worker that died.
  - A listener that throws is reported as an uncaught error. It no longer keeps other
    listeners, or itself, from later rows. A feed whose read failed tries again.
- **`pendingWrites()` and `cancelWrite(id)`** on `ReplicaHandle`.
- Replica format 4 has three more columns, added to a file of alpha.0 in place.
- The messages between tabs, hub and holder changed: raise your
  `transportVersion`.

## 0.3.0-alpha.0

The breaking release before 1.0, in the making, under the npm tag `next`
([#18](https://github.com/Mathe-S/rowtide/issues/18)). **Read
[Moving from 0.2 to 0.3](docs/migrating-to-0.3.md).** More breaking changes
may follow in the next alphas.

- The catch-up fix of 0.2.0-beta.3, below
  ([why](docs/decisions/0005-a-catch-up-moves-the-version-once.md)).
- **"Copy" is "replica" in every public name.** No aliases: the guide has a
  table of the old and the new.
- **Sync protocol 2.** The server speaks 1 and 2, and a device asks a server
  of 0.2 in 1, so the two may be deployed in any order
  ([the protocol](docs/protocol.md)).
- **Snapshots come in pages.** The server reads and sends 500 rows or 256 KB
  at a time and answers others in between, instead of holding a whole
  replica in memory. The host's snapshot route has to offer it:
  `acceptsPages`, `snapshotStream`. While one comes, the replica is empty and
  reads go to the server.
- **An object has a life.** One that was wiped and starts over gets another,
  so a replica of the old one takes a snapshot, and
  `writeOfAnotherLife` lets the host refuse a write made over rows that are
  gone. In a new table, `_sync_meta`.
- **`on()`** in `dependsOn`: a written row sends the list of the rows under
  it, not of the whole table
  ([how](docs/auth-and-visibility.md#dependencies-on-one-row)).
- **A long list of IDs comes in parts** of 256 KB.
- **Replica format 4.** Formats 2 and 3 are upgraded in place with their
  waiting writes. **0.2 can't use format 4**: after a rollback it builds the
  replica again, and up to 0.2.0-beta.6 the instant writes that waited in it are lost.
- The messages between tabs, hub and holder changed: raise your
  `transportVersion`.
- Reserved for parts of an object: the messages `follow` and `followed`, and
  `scopes` in `sync`. Every server refuses them for now.

## 0.2.0-beta.8

An object starts faster again. The sync protocol, the replica format, the API
and the devices' code are the same.

- **The change log's triggers are short again.** 0.2.0-beta.7 made them five times
  longer, so that they get a row's owner right when a trigger of yours writes the
  row it watches. An object reads every trigger as it starts: with 80 ruled tables
  that took 3 ms longer on a laptop. Now only a table has the longer ones whose
  writes can set off another write of it, through a trigger or a foreign key that
  acts. An object replaces its triggers as it starts, once.
- `triggerStatements` takes `{ nested: false }` for the short ones. Without it they
  are the longer ones, as before.

## 0.2.0-beta.7

Fixes that a review of 0.3 found and that 0.2 needs too, and what a page needs
to stand beside 0.3. The sync protocol, the replica format and the API are the
same; server and page may be deployed in any order.

**Three of them let a device show rows or values it shouldn't have** (the first
three under *On the server*). Read them if a rule of yours has a condition in
raw SQL, a `scope`, or a mask that reads another table. If one applies, give
your rules a new `revision` with this version: every device then compares its
rows once and lets go of what it shouldn't hold
([how](docs/schema-and-migrations.md#changing-a-rule)).

**Before you move to 0.3,** have this version live for as long as your people
keep tabs open: its pages keep the writes that wait in a replica of 0.3.

*On the server*

- **A condition written as raw SQL with an `OR` could show rows to people who
  may not see them.** It was joined to the rule's other conditions without
  brackets, so a `scoped` role was sent other people's rows, and rows of
  `history` left the server. Drizzle's own `or()` puts brackets around itself
  and wasn't affected.
- **A device kept a row given to someone else** when a trigger of yours wrote
  the row it watched and ran before Rowtide's, or when the scope column compares
  without case or trailing spaces (`NOCASE`, `RTRIM`). An object replaces its
  triggers as it starts.
- **A value that a mask should hide by now could stay on devices.** When a mask
  reads another table and that table was written, devices kept what they had.
  They now fetch those rows again ([what it
  costs](docs/auth-and-visibility.md#masks-that-read-another-table)).
- **A write that reached a ruled table only by a trigger was never sent.**
  `tablesReachingRules` now follows triggers, and foreign keys that spell their
  table in another case.
- **A device never became whole** when it lacked a row of a table whose name has
  other characters than letters, digits and `_`, or with an ID over 1,000
  characters.
- **Less reading.** A commit no longer reads every receipt of the last minute,
  and one ID that can't exist no longer has a table with a key of several
  columns read whole.

*Saved replicas*

- **A page of 0.2 deleted the replicas of 0.3, with the writes waiting in
  them,** after a rollback or in a tab left open across a deploy. The replica is
  now built again with its waiting writes and late outcomes. A late outcome that
  0.3 calls `unknown` reads `expired` or `too-large`.
- **A full or failing disk could delete a replica with its waiting writes.**
  SQLite's real error was hidden behind another, and three failures of any kind
  to open a file deleted it. Now only a damaged file, or one the disk failed to
  read three times in a row, is given up.
- **Your own triggers ran over the server's rows on a device,** and again as a
  write was undone, so a counter could count twice. A `CHECK` over a column the
  role isn't sent refused the whole snapshot. Both now apply only while an
  instant write runs
  ([how](docs/schema-and-migrations.md#triggers-checks-and-generated-columns)).
  So a table that only a trigger fills needs a rule to have the server's rows on
  a device.
- **A table with a generated column never synced** when its rule sent that
  column. The device now works the value out itself.
- **Rows could be missing** when a `UNIQUE` index is on an expression or a
  generated column made of a column the role isn't sent.
- **A role change got stuck** when the schema has a table without a primary key,
  or a virtual table.

*Tabs and builds*

- **A watched query no longer freezes in a tab left open across a deploy.** When
  the replica goes to another build or stops, `watch` and `useCopyQuery` say
  `local: false`, so the page can ask your server. While the replicas change
  hands, the last answer stands for a second first.
- **An instant write made offline after the replicas changed hands** shows at
  once in watched queries. They also run again after a hub or a holder died, for
  rows it saved and told no one of. A host that uses only `query()` and
  `onChange` still isn't told of those.
- **Tabs hear what changed while no tab holds the replica,** and of a closed
  tab's write that runs late.
- **A page loaded after a request to reload** syncs again while old tabs stay
  open.
- **After the disk failed a read,** watched queries ask again by themselves.
- **After a hub restart,** a tab no longer counts writes that are gone.
- **A listener that throws** no longer keeps the others from hearing. Its error
  is reported as an uncaught one.
- **An object that keeps refusing rows** is asked ever more rarely, not twice a
  second.

*Sign-out and tokens*

- **Signing out reaches the tabs of another build,** from this version on.
- **`signOut()` starts nothing any more once called,** also in a tab that was
  still starting. When `beforeWipe` rejects, the replicas are deleted all the
  same, and `signOut()` rejects with its error.
- **A sign-out while the replica files are busy** stays owed until they are
  deleted. It used to count as done.
- **What one session asked for no longer touches the next.** A snapshot refused
  to the person before deleted the next one's replica, and a token request of an
  earlier session could end the next.
- **Tabs of another person hear nothing of the session,** and can't dismiss its
  late outcomes.
- **Tokens good for a month or more** are no longer refreshed in a loop.
- A person needs one `identity`, whichever way they signed in
  ([why](docs/auth-and-visibility.md#the-trust-model)).

## 0.2.0-beta.6

The code of 0.2.0-beta.5, packed so that it loads. The entry points of
0.2.0-beta.5 name files that aren't in its package, so importing it fails:
don't install it. What changed since 0.2.0-beta.4 is in the next section.

## 0.2.0-beta.5

**Can't be loaded: use 0.2.0-beta.6.**


Fixes in the browser, for a write whose tab closes at once. The sync
protocol, the replica format and the API are the same; server and page may be
deployed in any order.

- **A write could be lost when its tab closed right after making it.** Mostly
  when that tab held the replicas for the others: the replica went before the
  write ran, and the hub left the write to the tab, which was gone. The hub now
  sends it itself, under its first ID and time. If the server refuses it, the
  other tabs hear so as a late outcome. With no other tab open there is no hub
  left to do so ([limits](docs/limitations.md#waiting-writes)).
- **A write or read posted just before another person signed in could run as
  that person.** It took a second tab, in the moment the session changed. The
  hub now turns it down.

## 0.2.0-beta.4

Two fixes in the browser, for writes that wait while you deploy another
schema. The sync protocol, the replica format and the API are the same; server
and page may be deployed in any order.

- **A disk that failed at the wrong moment could lose waiting writes.** A
  replica of another schema version was deleted before the new one was built,
  and its saved writes were in memory alone until then. A full disk, or a tab
  that closed in that moment, lost them without a word. With writes in it, the
  replica is now replaced in its own file and in one transaction: until that is
  done, the old one is there, and the next opening tries again.
- **A new page sent its waiting writes to a server the deploy hadn't reached.**
  They went out as soon as a socket opened. A server of the older release
  could refuse a method it didn't know, or run one that has since changed. They
  now wait for the server's answer to `sync`. One with fewer migrations than
  the page gets none, and a saved replica keeps them until the deploy is
  there ([how](docs/schema-and-migrations.md#deploying-while-old-pages-are-open)).
  The tab that made them still hears `unavailable`, which means "not known".

  An old page's writes still go to a new server at once, so its methods must
  go on accepting what the old page sends. After a reconnect, writes that
  waited go out one round trip later than before.

## 0.2.0-beta.3

One fix, in the server. The sync protocol, the replica format and the API
are the same; server and page may be deployed in any order.

- **A device could keep or miss rows for good while it said it was
  current.** It took a catch-up of over 500 rows, a table that needs a list of
  IDs after it (its rule has a `dependsOn`, or a condition for the role), and
  a connection or browser that closed between the changes and
  that list. The device had saved a version it hadn't fully received, and
  the list was never sent again. A catch-up now moves the version once, at
  its end, so a device that loses the end asks for all of it again.

  A replica that is already wrong stays so until the row is written again or
  its table is listed. To have every device compare its rows once, give your
  rules a new `revision`
  ([how](docs/schema-and-migrations.md#changing-a-rule)).

## 0.2.0-beta.2

Stated sizes for what is sent, and ways to see what a replica does
([#16](https://github.com/Mathe-S/rowtide/issues/16)). The sync protocol and
the replica format are the same; server and page may be deployed in any
order. Code that lists every value of `CopyPhase`, `WriteNotLocalReason`,
`LateOutcome.outcome`, `SyncErrorCode` or `SyncDiagnostic` has new ones to
handle.

- **A message the socket didn't take counted as sent**, so the device missed
  its rows and said it was current. The server now reports it, and the
  device asks again. When the same message fails twice, the replica stops in
  the new phase `too-large` and tries again ten minutes later
  ([how](docs/recovery.md#a-message-too-large-to-send)).
- **Deltas are split by size too**: at most 500 rows or about 256 KB, with a
  larger row alone in its own. `SocketSyncHost.limits` changes the limits.
- **An instant write over 512 KB answers `too-large`** before it runs. It
  used to run, and one over the socket's own limit never got through and
  held up every write behind it. One an earlier version saved ends as a
  late outcome. `HubApp.maxWriteBytes` changes the limit.
- **A few rows written very often no longer cost a full comparison.** A
  catch-up counts different rows, not log entries, against its 5,000.
- **Rows a whole role sees are read and written out once per commit**, not
  once per socket: tables whose rule for the role is `all`, with no mask,
  scope or `history`.
- **A changed row is found by its key.** The server used to read the whole
  table for it, once per commit and socket, which Cloudflare bills as rows
  read. This holds for `INTEGER` and `TEXT` keys and for composite ones.
- **The writes a delta confirms are read once per commit.** An hour of
  everyone's receipts used to be read for each socket.
- **New: checksums.** With `SocketSyncHost.checks`, a share of devices
  compare their replica with the server's rows and fetch it again when it
  differs; `DeviceSyncOptions.onChecked` hears the result
  ([how](docs/recovery.md#a-replica-that-differs-from-the-server)). Off
  unless you set it.
- **New: counters**, in `SocketSync.counters` on the server and in
  `inspect().link.counters` on the device.
- **A whole number of 2^63 or more was another number in a replica.**
  sqlite-wasm binds it as a 64-bit integer, which wraps around. It is bound
  as the double it is, as on the server.
- **A write could stay in a replica's list after its tab heard it was
  saved**, when the message that said so didn't follow on from the replica's
  version. It ran again over newer rows on every message until the browser
  sent it once more. It now ends when the replica reaches its version.
- **A write could be sent twice on one socket** when the one before it closed
  while the replica was busy. If the server refused the first and accepted
  the second, the write ran after its tab had heard of the refusal.
- **Restoring a backup made soon after another restore, twice**, could still
  reuse versions. `restartVersions` now jumps further the later it runs.
- **A stop tells a write's tab what is known**: one the server had answered
  settles as saved, not as `unavailable`. After the ten minutes, the writes
  of closed tabs are sent again.
- **A replica that failed to undo a refused or stalled write is tried
  again** until it works. Before, the write's rows could stay until the
  replica was next opened.

## 0.2.0-beta.1

Not published on its own: 0.2.0-beta.2 is the first version with these
changes.

Fixes to replicas that missed rows or kept rows they shouldn't
([#14](https://github.com/Mathe-S/rowtide/issues/14)). A host that calls
`createSyncTables` and `reconcileTriggers` on every start has one thing to
look at: triggers of its own that write the table they watch (the second
fix). The sync protocol and the replica format are the same. Deploy the
server and the page in any order: the first fix holds once the page is new,
with a server of either version.

- **A device could miss changes and say it was current.** It asked to catch
  up again on an open socket, which takes its replica back to its saved
  version, and then applied messages the server had sent before that. It
  took the tab holding the replicas to close while two commits arrived. The
  device now numbers each `sync` (`n`), the server puts the number on what
  it sends, and the device drops what answers an earlier one. With a server
  that doesn't number, it asks again on a new socket.
- **`INSERT OR REPLACE` left the replaced row on the device of whoever held
  it.** `reconcileTriggers` turns SQLite's `recursive_triggers` on, so the
  log sees the row go. This holds for triggers of your own too: one that
  writes the table it watches now runs itself, and needs a `WHEN` that ends
  it, or every such write fails
  ([example](docs/schema-and-migrations.md#on-the-server)).
- **An object wiped and used again left old rows on devices.** A new
  object's first version is the time in milliseconds instead of 0. Existing
  objects keep their versions. If you create `_sync_version` in your own
  migrations, start `v`, `at` and `pruned` as `SYNC_TABLES_SQL` does.
- **A row asked for could be forgotten.** After a catch-up past the change
  log, a commit that came before the asked rows could take one off the list;
  if the connection dropped then, the device kept its old row until it was
  next written.
- **A device could stay `catching-up` with nothing left to fetch**, until the
  next commit, when the change log no longer reached its version. It also
  listed every row again on each visit until then.
- **A replica that failed to apply a message could read as `current` without
  its rows**, when the next message fit the version it had reached before.
  What follows a failed message now waits for the catch-up.
- **A write that stalled could leave its row behind.** A replica that takes
  too long hands the write back to the tab and undoes it later; when that
  failed, the row stayed until the replica was next opened. It is undone
  again until it works.
- **Restoring the same backup twice could reuse versions**, so a device that
  synced in between missed what the second restore undid. `restartVersions`
  now goes on from the time in milliseconds.
- **A replica whose file failed to open stayed shut until its tab closed**,
  and one failed read of the disk deleted it, with the writes that waited in
  it. The file is closed and tried again; it is built anew at the third
  failure, or at once when SQLite says it isn't a database.
- **A refusal could go unheard** when it came while no tab held the replicas
  and the tab that made the write had closed. The replica records it, and the
  other tabs hear of it.
- **A refused write could run after all.** When the connection dropped before
  the replica had undone it, it was sent again with the others that waited,
  and could be accepted this time, after its tab had heard of the refusal.
- **A replica that kept failing was tried without a pause** when an answer
  to one of its writes waited. It now waits longer each time, as other
  retries do.
- **New: a `revision` for the rules.** Change it when you change a row
  condition, `scoped`, `scope`, `history` or a mask's expression, and every
  device drops the rows it may no longer hold and fetches the rest again
  ([how](docs/schema-and-migrations.md#changing-a-rule)). Setting one in
  this upgrade also mends replicas that missed rows before it.
- **A server that accepts sockets and closes them at once** is dialled ever
  more rarely instead of twice a second: the delay starts over only after a
  socket stayed open for five seconds. One that closes for an expired token
  gets one retry at once every ten seconds, then waits like any other.
- **A `rows` request that crosses a role change** is ignored instead of
  answered with `bad_message`.
- **The examples' alarm** reports a failed pruning run and schedules the
  next. Thrown, it was retried a few times and then never ran again.

## 0.2.0-beta.0

The first beta. The four things that stood between the alpha and this one
are done: waiting writes outlive the browser, the engine's tests are public
and run in three browsers, the guides' code compiles and their claims were
checked against the source, and a deploy no longer leaves the newer tab
without replicas. There is nothing to change in a host that runs
0.2.0-alpha.1; the sync protocol and the replica format are the same.

**What it supports.** SQLite replicas in the browser kept current from
Durable Objects, visibility rules per role, optimistic writes that outlive
the browser, and React 19 hooks. The API may still change in any 0.x minor
version.

**Browsers.** Every commit is tested in Chromium, WebKit and Firefox as
Playwright ships them: the workers, a deploy and a rollback with tabs of
two builds open, and both examples. Private windows in WebKit keep replicas
in memory only.

**Limits that remain.** Cloudflare only; the last write in server order
wins; no transaction spans two objects; one application in production; no
independent security review yet. All of them are in
[the limitations](docs/limitations.md).

Since 0.2.0-alpha.1:

- **A tab opened after a deploy had no replicas until every tab of the older
  build closed.** The build whose page was opened last now gets them, usually
  within a second: the other build's tabs let go once none of their instant
  writes waits, and use the server from then on
  ([how](docs/recovery.md#two-builds-open-at-once)). There is nothing to
  change in a host. Both builds must have this, so the first deploy that
  brings it still waits as before
  ([#4](https://github.com/Mathe-S/rowtide/issues/4)).
- A write the server answers while no tab holds the replicas now settles at
  once. Before, its `settled` waited for the next holder.
- Each time a replica opens, the hub takes up every write saved in it, not
  only the first time, since another build's hub may have used it meanwhile.
- **A dismissed notice could come back.** `clearLateOutcomes` took an outcome
  off the list before the replica had forgotten it, so closing or reloading
  the last tab at once showed it again. It now goes from the list once the
  replica has forgotten it.

## 0.2.0-alpha.1

Fixes for data left on the device and for saved writes that were lost, found
by checking the guides against the source. There is nothing to change in a
host: the tab and hub messages, the sync protocol and the replica format are
the same, and `HubApp.catchUpUrl` is optional.

- **Saved replicas stayed after a view.** When a session that began as the
  person's own turned into a view (`viewAs`), ending it deleted only the
  replicas in memory and forgot the sign-out. The saved ones now go too, and
  a sign-out already owed to a person is carried out during a view of them.
- **Offline writes in a saved replica were dropped** when every tab closed
  their object and two minutes passed. They now wait until they settle.
- **A shared worker restarted offline gave the connection up after two
  minutes** (`lost`) though its replica was saved.
- **A device clock days ahead expired new writes** the next time the replica
  opened. The write's age is now measured on the device's own clock. The
  correction is kept in a new column of `_pending`; the replica format is
  still 3, and 0.2.0-alpha.0 reads the file.
- `sameOriginUrl` checks its prefix after `..` is resolved as well.
- A write that changes or deletes a row holding a BLOB always goes to the
  server. Some BLOBs were taken for JSON and came back changed after an
  undo. A replica built before this keeps its old triggers until it is
  built again.
- A first visit no longer asks for a catch-up it can't use, and
  `HubApp.catchUpUrl` names the address, or none.
- The examples delete the person's replicas on sign-out, and ask first when
  writes are waiting.

In the repository:

- The tests that qualified the engine in its first application are here:
  the replica, the hub and its fault cases, the server in workerd, and the
  workers in Chromium, WebKit and Firefox, with a deploy and a rollback
  between two builds.
- The examples' catch-up route refuses a body that isn't JSON, or isn't a
  sync message, as `bad_message`, as the socket does. It answered 500.
- Every `ts` and `tsx` block in the README and the guides is now a region
  of a type-checked file (`examples/excerpts/`, or an example), and
  `pnpm check` fails when one differs. Each guide was read against the
  source; what changed is in the pull request. The quickstart was walked
  from an empty folder and now completes as written.

## 0.2.0-alpha.0

Waiting writes outlive the browser.

- A saved replica keeps its waiting instant writes in its own file
  (`_pending`), written in the transaction that runs each and deleted in
  the one that settles it. When every tab closes, the next visit runs them
  again and sends them under their first IDs.
- Writes that end without being applied while no tab waits (the server
  refused one, or one was too old to send) are kept as late outcomes:
  `useLateOutcomes`, or `lateOutcomes`, `onLateOutcomes` and
  `clearLateOutcomes` on a `DeviceCopyHandle`.
- `HubApp.savedWrites`: `maxAgeMs` (7 days) and `maxWaiting` (1,000). A
  saved replica no longer stops taking writes after two minutes offline.
- `@rowtide/sync/cloudflare`: `RECEIPT_KEEP_MS` and `writeTooOld`.
- A replica rebuilt for a new schema keeps its saved writes.

**Breaking, and what to do**

- **Replica format 3.** A format 2 replica is upgraded in place when it
  opens. A page still running 0.1 rebuilds a format 3 replica from a
  snapshot and drops the writes saved in it; expect that while pages of
  both versions are open after your deploy, and after a rollback.
- **Tab and hub messages changed.** Raise your `transportVersion`.
- **Keep receipts at least `savedWrites.maxAgeMs`**, and refuse a write
  with no receipt that is older than that (`writeTooOld`). Otherwise a
  write can run twice.
- **Check your instant methods for a replay days later**
  ([guide](docs/writes.md#days-later)).
- **Show late outcomes**, or people lose work without a word.
- **Your caller must survive `JSON.stringify`**: it is saved with each
  waiting write.
- `CopyWrites.replace` returns `{ tables, writes, ended }` and takes
  options; `DrainResult` has `ended`; `OpenedCopy` has `saved`, `writes`
  and `ended`; `LinkWrites.settle` and `drop` return which writes a tab
  heard of; `LinkHost.tell` returns whether the tab was there.

## 0.1.0-alpha.0

The first public version.

- `@rowtide/sync/core`: sync protocol v1, visibility rules, schema
  versions and the replica runner.
- `@rowtide/sync/cloudflare`: the change log, visible rows, snapshots,
  receipts and socket delivery for a Durable Object with SQLite storage.
- `@rowtide/sync/browser`: SQLite replicas on the origin private file
  system, optimistic writes with undo and replay, the holder worker, the
  hub, session tokens and the tab client.
- `@rowtide/sync/react`: hooks for reading a replica, writing and showing
  sync state.
- Two example applications, run from the packed tarball.

Known limits are in [docs/limitations.md](docs/limitations.md).
