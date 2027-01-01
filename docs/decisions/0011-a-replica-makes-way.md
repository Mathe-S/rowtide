# 0011 · A replica makes way when the browser gives no more files

0.3. Measured on macOS 27.3 at the end of 2026, in Playwright's WebKit, Chromium and
Firefox, and in the WebKit of macOS itself.

SQLite's pool has a handle on every file it has, open or not, and takes all of them or
none. macOS lets a process have 256 files open, and WebKit opens them in the page's: 251
were left for handles in Playwright's, 253 in the system's. The file after that is made,
gets no handle, and the next visit can't take the pool.

**Choice.** The pool leaves the page 16 of the handles that the browser gives. For one
more replica the store closes one that no link uses, which gives back the file of its
WAL, and then deletes the one used longest ago. It never deletes one with a write that
waits, or whose end no one has seen. When none can go, one that holds such a write opens
all the same, with the page's 16: what a person wrote goes before a font.

**What counts.** A replica has one file, and a second while it is open. A browser that
closes leaves both, so to open it again takes none: what was open at once can be again.
Were it counted for more, a full store would never open another replica.

**A store of before** may have more files than the browser gives. When there are more
than it is known to give beside the page's own, those that hold nothing are deleted before
the pool starts. Not once it has failed: WebKit keeps a file locked on which it gave no
handle, until the worker ends. So a page that takes more than 16 itself before a full
store opens may have its replicas in memory for that visit.

**Instead of**

- *Handles on the open replicas alone.* SQLite opens a file in one turn, and a browser
  gives a handle in a later one, so the pool has them ready. Anything else is a file
  system of our own under SQLite, where a fault costs what a person wrote.
- *A number for WebKit.* The two above differ, Safari in the iOS simulator gave all of
  1,200 that were asked for, and a page may have such files of its own. So the pool asks
  for more than it needs, and learns from the refusal: from a second one, a tenth of a
  second later, since a file may fail for another reason. It keeps what it learned beside
  its files for 30 days, and learns in the same way when the browser gives fewer than it
  did.

**Why 16 are left.** In a page without one, WebKit can't open a font that the page
hasn't used yet, and shows other letters in it until the page is loaded again. That is
also why the pool doesn't look at every start: for a moment there is none left.

**Costs.** A replica that made way comes again as a snapshot. About 115 can be open at
once in WebKit, 8 fewer than before. The pool keeps files of 4 KB ready: after a start
at most one for each replica, and 16.
